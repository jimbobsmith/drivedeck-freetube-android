import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test from 'node:test'
import { CompositeBuffer, UmpWriter } from 'googlevideo/ump'
import { MediaHeader, NextRequestPolicy, SabrError, StreamProtectionStatus, UMPPartId } from 'googlevideo/protos'

// Exercise the production request loop without a network, player or credentials.
async function loadRequest () {
  const hooks = registerHooks({
    resolve (specifier, context, next) {
      if (!context.parentURL?.endsWith('/SabrSchemePlugin.js')) return next(specifier, context)
      const stubs = {
        'shaka-player': `class FakeError extends Error {
          static Code = { HTTP_ERROR: 1, OPERATION_ABORTED: 2, TIMEOUT: 3 }
          static Severity = { RECOVERABLE: 0 }
          static Category = { NETWORK: 0 }
          constructor (_, __, code) { super('network'); this.code = code }
        }
        export default { util: { Error: FakeError } }`,
        '../utils': 'export const deepCopy = structuredClone'
      }
      if (!stubs[specifier]) return next(specifier, context)
      return { url: 'data:text/javascript,' + encodeURIComponent(stubs[specifier]), shortCircuit: true }
    },
    load (url, context, next) {
      if (!url.endsWith('/SabrSchemePlugin.js')) return next(url, context)
      const module = next(url, { ...context, format: 'module' })
      return { ...module, source: module.source + '\nexport { doRequest, requestReload, policyRetryDelay, createBufferedRange, readCompleteParts }' }
    }
  })
  try {
    return await import('../../src/renderer/helpers/player/SabrSchemePlugin.js')
  } finally {
    hooks.deregister()
  }
}

const { doRequest: request, requestReload, policyRetryDelay, createBufferedRange, readCompleteParts } = await loadRequest()

function scenario (t, delay = 1000) {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const events = []
  const state = {
    sabrStreamState: {
      nextRequestPolicy: { backoffTimeMs: delay },
      sabrUrl: 'https://example.invalid/media',
      requestNumber: 0
    },
    abortController: new AbortController(),
    abortStatus: {},
    abrRequest: { clientAbrState: { playerTimeMs: '60001' } },
    eventEmitter: { emit: name => events.push(name) },
    cumulativeBackOffTimeMs: 0,
    cumulativeBackOffRequested: 0,
    cumulativeRetryDueToNextRequestPolicy: 0
  }
  const op = { request: { retryParameters: { timeout: 60000 } }, sequenceNumber: 7 }
  const fetch = t.mock.method(globalThis, 'fetch', async () => { throw new Error('offline') })
  return { state, op, fetch, events }
}

test('an overlapping response cannot change the time already spent waiting', async t => {
  const { state, op, fetch, events } = scenario(t)
  const pending = request(op, state)
  state.sabrStreamState.nextRequestPolicy = { backoffTimeMs: 59500 }
  t.mock.timers.tick(1000)
  await assert.rejects(pending)
  assert.equal(state.cumulativeBackOffTimeMs, 1000)
  assert.deepEqual(events, ['backoff-requested'])
  assert.equal(fetch.mock.callCount(), 1)
})

test('a second track going away during a wait never starts a stale request', async t => {
  const { state, op, fetch, events } = scenario(t)
  const pending = request(op, state)
  state.sabrStreamState.playerReloadRequested = true
  t.mock.timers.tick(1000)
  await assert.rejects(pending)
  assert.deepEqual(events, ['backoff-requested'])
  assert.equal(fetch.mock.callCount(), 0)
})

test('a bounded local retry ends before fetch and emits once', async t => {
  const { state, op, fetch, events } = scenario(t)
  state.cumulativeBackOffRequested = 2
  const pending = request(op, state)
  t.mock.timers.tick(1000)
  await assert.rejects(pending)
  await assert.rejects(request(op, state))
  assert.deepEqual(events, ['backoff-requested', 'reload'])
  assert.equal(fetch.mock.callCount(), 0)
})

test('cancelling a delay retires its timer without requesting a replacement', async t => {
  const { state, op, fetch, events } = scenario(t)
  const pending = request(op, state)
  state.abortStatus.cancelled = true
  state.abortController.abort()
  t.mock.timers.tick(1000)
  await assert.rejects(pending, { code: 2 })
  assert.deepEqual(events, ['backoff-requested'])
  assert.equal(fetch.mock.callCount(), 0)
})

test('diagnostics are opt-in, numeric except for reason, bounded and deduplicated', t => {
  const { state, events } = scenario(t)
  const oldEnv = process.env
  const oldWindow = globalThis.window
  try {
    process.env = { ...oldEnv, IS_ANDROID: true, FT_SABR_DIAGNOSTICS: false }
    globalThis.window = {}
    const trigger = reason => {
      const fresh = { ...state, sabrStreamState: { ...state.sabrStreamState }, abortController: new AbortController() }
      requestReload(fresh, reason)
      requestReload(fresh, reason)
    }
    trigger('provider')
    assert.equal(window.ftSabrReloads, undefined)
    process.env.FT_SABR_DIAGNOSTICS = true
    for (let i = 0; i < 18; i++) trigger('policy-limit')
    trigger('provider')
    assert.equal(events.length, 20)
    assert.equal(window.ftSabrReloads.length, 16)
    const { atMs, ...last } = window.ftSabrReloads.at(-1)
    assert.equal(typeof atMs, 'number')
    assert.deepEqual(last, { reason: 'provider', segmentMs: 60001, waits: 0, waitMs: 0, retries: 0 })
  } finally {
    process.env = oldEnv
    if (oldWindow === undefined) delete globalThis.window
    else globalThis.window = oldWindow
  }
})

test('the timeout budget and policy ceiling end without an additional fetch', async t => {
  const { state, op, fetch, events } = scenario(t, 30000)
  const pending = request(op, state)
  t.mock.timers.tick(30000)
  await assert.rejects(pending, { code: 2 })
  const next = {
    ...state,
    abortController: new AbortController(),
    sabrStreamState: { nextRequestPolicy: {} },
    cumulativeRetryDueToNextRequestPolicy: 100
  }
  await assert.rejects(request(op, next), { code: 2 })
  assert.deepEqual(events, ['backoff-requested', 'reload', 'reload'])
  assert.equal(fetch.mock.callCount(), 0)
})

test('pace repeated empty policy responses with a bounded Android budget', async t => {
  const { state, op, fetch, events } = scenario(t, 0)
  const env = process.env
  try {
    process.env = { ...env, IS_ANDROID: true, FT_SABR_DIAGNOSTICS: false }
    let waited = 0
    for (let i = 0; i <= 16; i++) {
      state.cumulativeRetryDueToNextRequestPolicy = i
      const pending = request(op, state)
      if (i >= 3 && i < 16) {
        const ms = policyRetryDelay(i)
        waited += ms
        t.mock.timers.tick(ms - 1)
        assert.equal(fetch.mock.callCount(), i)
        t.mock.timers.tick(1)
      }
      await assert.rejects(pending)
      assert.equal(fetch.mock.callCount(), Math.min(i + 1, 16))
    }
    assert.equal(waited, 16750)
    assert.deepEqual(events, ['reload'])
    assert.equal(state.cumulativeBackOffRequested, 0)
  } finally {
    process.env = env
  }
})

test('explicit provider delay takes precedence and cancelling local pacing stops fetch', async t => {
  const { state, op, fetch, events } = scenario(t, 2500)
  const env = process.env
  try {
    process.env = { ...env, IS_ANDROID: true, FT_SABR_DIAGNOSTICS: false }
    state.cumulativeRetryDueToNextRequestPolicy = 6
    const pending = request(op, state)
    t.mock.timers.tick(2499)
    assert.equal(fetch.mock.callCount(), 0)
    t.mock.timers.tick(1)
    await assert.rejects(pending)
    assert.equal(fetch.mock.callCount(), 1)
    assert.equal(state.cumulativeBackOffTimeMs, 2500)
    state.sabrStreamState.nextRequestPolicy = {}
    const next = request(op, state)
    state.abortStatus.cancelled = true
    state.abortController.abort()
    t.mock.timers.tick(1500)
    await assert.rejects(next, { code: 2 })
    assert.equal(fetch.mock.callCount(), 1)
    assert.deepEqual(events, ['backoff-requested'])
  } finally {
    process.env = env
  }
})

test('inclusive SABR sequences for exact, rounded, partial and evicted Shaka intervals', () => {
  // Three references at positions 2, 3, 4. Shaka find excludes the last end.
  const index = {
    find: t => t >= 50 ? null : Math.max(2, Math.floor(t / 10)),
    getNumEvicted: () => 2,
    getNumReferences: () => 3
  }
  for (const [start, end, first, last] of [
    [20, 30, 3, 3], [20, 30.0004, 3, 3], [29.9996, 40, 4, 4],
    [30, 39.9996, 4, 4], [25, 31, 3, 4], [25, 50, 3, 5], [30, 50.002, 4, 5]
  ]) {
    const range = createBufferedRange({}, { start, end }, index)
    assert.deepEqual([range.startSegmentIndex, range.endSegmentIndex], [first, last])
  }
  assert.equal(createBufferedRange({}, { start: 25, end: 25 }, index), null)
  assert.equal(createBufferedRange({}, { start: 50, end: 51 }, index), null)
})

function upstream (t, failure, complete = false) {
  const { state, op, fetch } = scenario(t, 0)
  const events = []
  state.eventEmitter.emit = (...args) => events.push(args)
  state.abrRequest.streamerContext = {}
  Object.assign(op, { headersReceived () {}, formatIdString: '140-123-' })

  const buffer = new CompositeBuffer()
  const writer = new UmpWriter(buffer)
  const add = (type, message, value) => writer.write(type, message.encode({ ...message.decode(new Uint8Array()), ...value }).finish())
  add(UMPPartId.NEXT_REQUEST_POLICY, NextRequestPolicy, { targetAudioReadaheadMs: 60000 })
  if (failure === 'denied') {
    add(UMPPartId.STREAM_PROTECTION_STATUS, StreamProtectionStatus, { status: 3 })
  } else {
    add(UMPPartId.SABR_ERROR, SabrError, { type: 'private test detail', code: 99 })
  }
  for (const sequenceNumber of [6, 7]) {
    add(UMPPartId.MEDIA_HEADER, MediaHeader, {
      headerId: sequenceNumber, sequenceNumber, formatId: { itag: 140, lastModified: '123', xtags: '' }
    })
    writer.write(UMPPartId.MEDIA, Uint8Array.of(sequenceNumber, 10, 11))
    if (complete || sequenceNumber === 6) writer.write(UMPPartId.MEDIA_END, Uint8Array.of(sequenceNumber))
  }
  fetch.mock.mockImplementation(async () => new Response(Buffer.concat(buffer.chunks)))
  return { events, fetch, op, state }
}

for (const reason of ['denied', 'upstream-error']) {
  test(reason + ' beats policy, different completed sequence and partial requested media', async t => {
    const { events, fetch, op, state } = upstream(t, reason)
    const env = process.env
    try {
      process.env = { ...env, IS_ANDROID: true, FT_SABR_DIAGNOSTICS: true }
      globalThis.window = {}
      await assert.rejects(request(op, state), { code: 2 })
      assert.deepEqual(events, [['reload', true]])
      assert.equal(fetch.mock.callCount(), 1)
      assert.equal(window.ftSabrReloads[0].reason, reason)
      const [part] = window.ftSabrParts
      assert.ok(part.policy && part.selected && part.data && !part.complete)
      assert.equal(part.matches, 2)
      assert.equal(part.lastSeq, 7)
      assert.equal(JSON.stringify(window).includes('private test detail'), false)
    } finally {
      delete globalThis.window
      process.env = env
    }
  })
}

test('complete requested media wins over an accompanying policy and error', async t => {
  const { events, fetch, op, state } = upstream(t, 'upstream-error', true)
  const { data } = await request(op, state)
  assert.deepEqual([...data], [10, 11])
  assert.equal(fetch.mock.callCount(), 1)
  assert.deepEqual(events, [])
})

test('HTTP refusal retires the stream without parsing the body or replaying it', async t => {
  const { events, fetch, op, state } = upstream(t, 'denied')
  fetch.mock.mockImplementation(async () => new Response('private detail', { status: 403 }))
  await assert.rejects(request(op, state), { code: 2 })
  assert.deepEqual(events, [['reload', true]])
  assert.equal(fetch.mock.callCount(), 1)
})

test('two UMP parts decode identically for all 128 network chunkings', () => {
  const bytes = [1, 1, 97, 2, 3, 98, 99, 100]
  for (let mask = 0; mask < 128; mask++) {
    let tail = new CompositeBuffer()
    const parts = []
    let start = 0
    for (let i = 0; i < bytes.length; i++) {
      if ((mask & (1 << i)) === 0 && i < bytes.length - 1) continue
      tail.append(Uint8Array.from(bytes.slice(start, i + 1)))
      tail = readCompleteParts(tail, ({ type, data }) => parts.push([type, ...Buffer.concat(data.chunks)]))
      start = i + 1
    }
    assert.equal(tail.getLength(), 0)
    assert.deepEqual(parts, [[1, 97], [2, 98, 99, 100]])
  }
})

test('split multi-byte headers, partial bodies and oversized lengths are bounded', () => {
  const buffer = new CompositeBuffer()
  new UmpWriter(buffer).write(345, new Uint8Array(450))
  let tail = new CompositeBuffer()
  const parts = []
  for (const byte of Buffer.concat(buffer.chunks)) {
    tail.append(Uint8Array.of(byte))
    tail = readCompleteParts(tail, part => parts.push([part.type, part.size]))
  }
  assert.deepEqual(parts, [[345, 450]])
  assert.throws(() => readCompleteParts(new CompositeBuffer([Uint8Array.of(1, 240, 255, 255, 255, 255)]), () => {}), RangeError)
})

test('truncated EOF cannot turn an earlier policy into a new request', async t => {
  const { events, fetch, op, state } = upstream(t, 'denied')
  const buffer = new CompositeBuffer()
  new UmpWriter(buffer).write(UMPPartId.NEXT_REQUEST_POLICY, Uint8Array.of(8, 1))
  buffer.append(Uint8Array.of(1, 4, 91))
  fetch.mock.mockImplementation(async () => new Response(Buffer.concat(buffer.chunks)))
  await assert.rejects(request(op, state), { code: 1 })
  assert.deepEqual(events, [])
  assert.equal(fetch.mock.callCount(), 1)
})
