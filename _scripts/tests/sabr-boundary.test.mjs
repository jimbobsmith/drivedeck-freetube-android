import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test from 'node:test'
import { reloadAfterBuffer } from '../../src/renderer/helpers/player/sabrReload.js'
import { CompositeBuffer, UmpWriter } from 'googlevideo/ump'
import { MediaHeader, NextRequestPolicy, SabrContextUpdate, SabrError, StreamProtectionStatus, UMPPartId, VideoPlaybackAbrRequest } from 'googlevideo/protos'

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
        class AbortableOperation {
          constructor (promise, abort) { this.promise = promise; this.abort = abort }
          finally (done) { this.promise.then(done, done); return this }
        }
        const NetworkingEngine = {
          registerScheme (_, plugin) { globalThis.testScheme = plugin },
          unregisterScheme () { delete globalThis.testScheme }
        }
        export default { util: { Error: FakeError, AbortableOperation }, net: { NetworkingEngine } }`,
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

const { doRequest: request, requestReload, policyRetryDelay, createBufferedRange, readCompleteParts, setupSabrScheme } = await loadRequest()

function playback (t, mediaState) {
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 403 }))
  const player = {
    getStats: () => ({ estimatedBandwidth: 100 }),
    getPlaybackRate: () => 1,
    isAudioOnly: () => true,
    getVariantTracks: () => []
  }
  const media = Object.assign(new EventTarget(), {
    paused: true, readyState: 4, playbackRate: 1, played: { length: 1 }
  }, mediaState)
  const stream = setupSabrScheme({
    url: 'https://example.invalid/media', poToken: '', ustreamerConfig: '', clientInfo: {}
  }, () => player, () => null, { value: 0 }, { value: 0 })
  const reloads = []
  const controller = new AbortController()
  stream.onReloadOnce(terminal => {
    reloadAfterBuffer(media, () => reloads.push(terminal), controller.signal)
  })
  const cleanup = () => {
    controller.abort()
    stream.cleanup()
  }
  t.after(cleanup)
  const uri = 'sabr:audio?formatId=140-123-&videoFormatId=137-123-&sq=7&startTimeMs=60001'
  const start = () => globalThis.testScheme(uri, { uris: [uri], retryParameters: { timeout: 500 } }, 1, null, () => {})
  return { media, start, cleanup, reloads, fetch }
}

test('a retired segment stays quiet while paused and remains abortable across a seek', async t => {
  const { media, start, cleanup, reloads, fetch } = playback(t)
  const first = start()
  const settled = []
  first.promise.then(() => settled.push('success'), error => settled.push(error.code))
  await new Promise(resolve => setImmediate(resolve))
  // Shaka immediately re-requests a segment rejected with OPERATION_ABORTED.
  assert.deepEqual(settled, [])
  assert.deepEqual(reloads, [])
  await first.abort()
  await assert.rejects(first.promise, { code: 2 })
  const second = start()
  second.promise.catch(error => settled.push(error.code))
  media.readyState = 1
  media.dispatchEvent(new Event('seeked'))
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(settled, [2])
  assert.deepEqual(reloads, [])
  media.paused = false
  media.dispatchEvent(new Event('play'))
  assert.deepEqual(reloads, [true])
  cleanup()
  await assert.rejects(second.promise, { code: 2 })
  assert.equal(fetch.mock.callCount(), 1)
})

test('a terminal startup failure signals Watch immediately and teardown resolves the operation', async t => {
  const { start, reloads } = playback(t, { readyState: 0, played: { length: 0 } })
  const operation = start()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(reloads, [true])
  await operation.abort()
  await assert.rejects(operation.promise, { code: 2 })
})

test('exhausting a retry allowance on an active player signals once without a local loop', async t => {
  const { start, reloads, fetch } = playback(t, { paused: false, readyState: 2 })
  const buffer = new CompositeBuffer()
  const writer = new UmpWriter(buffer)
  writer.write(UMPPartId.STREAM_PROTECTION_STATUS, StreamProtectionStatus.encode({ status: 2, maxRetries: 1 }).finish())
  writer.write(UMPPartId.NEXT_REQUEST_POLICY, NextRequestPolicy.encode({ targetAudioReadaheadMs: 1000 }).finish())
  fetch.mock.mockImplementation(async () => new Response(Buffer.concat(buffer.chunks)))
  const operation = start()
  const settled = []
  operation.promise.catch(error => settled.push(error.code))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(fetch.mock.callCount(), 2)
  assert.deepEqual(reloads, [true])
  assert.deepEqual(settled, [])
  await operation.abort()
  await assert.rejects(operation.promise, { code: 2 })
  assert.deepEqual(settled, [2])
})

function scenario (t, delay = 1000) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  t.mock.method(performance, 'now', () => Date.now())
  const events = []
  const state = {
    sabrStreamState: {
      nextRequestPolicy: { backoffTimeMs: delay },
      backoffUntil: delay,
      activeSabrContextTypes: new Set(),
      sabrContexts: new Map(),
      sabrUrl: 'https://example.invalid/media',
      requestNumber: 0
    },
    abortController: new AbortController(),
    abortStatus: {},
    abrRequest: {
      ...VideoPlaybackAbrRequest.decode(new Uint8Array()),
      clientAbrState: { playerTimeMs: '60001' },
      streamerContext: {}
    },
    retries: 0,
    eventEmitter: { emit: name => events.push(name) },
    cumulativeBackOffTimeMs: 0,
    cumulativeBackOffRequested: 0,
    cumulativeRetryDueToNextRequestPolicy: 0
  }
  const op = { request: { retryParameters: { timeout: 60000 } }, sequenceNumber: 7 }
  const fetch = t.mock.method(globalThis, 'fetch', async () => { throw new Error('offline') })
  return { state, op, fetch, events }
}

test('a longer overlapping policy charges only elapsed waits and prevents early dispatch', async t => {
  const { state, op, fetch, events } = scenario(t)
  const pending = request(op, state)
  t.mock.timers.tick(500)
  state.sabrStreamState.nextRequestPolicy = { backoffTimeMs: 59500 }
  state.sabrStreamState.backoffUntil = performance.now() + 59500
  t.mock.timers.tick(500)
  await Promise.resolve()
  assert.equal(state.cumulativeBackOffTimeMs, 1000)
  assert.equal(fetch.mock.callCount(), 0)
  t.mock.timers.tick(59000)
  await assert.rejects(pending, { code: 2 })
  assert.equal(state.cumulativeBackOffTimeMs, 60000)
  assert.deepEqual(events, ['backoff-requested', 'backoff-requested', 'reload'])
  assert.equal(fetch.mock.callCount(), 0)
})

test('a policy received while locally pacing defers dispatch and refreshes the request', async t => {
  const { state, op, fetch, events } = scenario(t, 0)
  const env = process.env
  try {
    process.env = { ...env, IS_ANDROID: true, FT_SABR_DIAGNOSTICS: false }
    state.cumulativeRetryDueToNextRequestPolicy = 3
    const pending = request(op, state)
    t.mock.timers.tick(150)
    state.sabrStreamState.nextRequestPolicy = { backoffTimeMs: 500 }
    state.sabrStreamState.backoffUntil = performance.now() + 500
    t.mock.timers.tick(100)
    await Promise.resolve()
    assert.equal(fetch.mock.callCount(), 0)
    t.mock.timers.tick(399)
    assert.equal(fetch.mock.callCount(), 0)
    state.sabrStreamState.sabrContexts.set(5, { type: 5 })
    t.mock.timers.tick(1)
    await assert.rejects(pending, { code: 1 })
    assert.equal(state.cumulativeBackOffTimeMs, 400)
    assert.deepEqual(events, ['backoff-requested'])
    assert.equal(fetch.mock.callCount(), 1)
    const sent = VideoPlaybackAbrRequest.decode(fetch.mock.calls[0].arguments[1].body)
    assert.deepEqual(sent.streamerContext.unsentSabrContexts, [5])
    assert.equal(sent.clientAbrState.playerTimeMs, '60001')
  } finally {
    process.env = env
  }
})

test('cancelling both tracks during an extended wait prevents either from fetching', async t => {
  const { state, op, fetch } = scenario(t, 100)
  const tracks = [state, { ...state, abortController: new AbortController(), abortStatus: {} }]
  const pending = tracks.map(track => request(op, track))
  state.sabrStreamState.nextRequestPolicy = { backoffTimeMs: 1000 }
  state.sabrStreamState.backoffUntil = 1000
  t.mock.timers.tick(100)
  await Promise.resolve()
  for (const track of tracks) {
    track.abortStatus.cancelled = true
    track.abortController.abort()
  }
  t.mock.timers.tick(1000)
  await Promise.all(pending.map(result => assert.rejects(result, { code: 2 })))
  assert.equal(fetch.mock.callCount(), 0)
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

test('two in-flight responses preserve the longest wait and use the latest contexts', async t => {
  const { state, op, fetch, events } = upstream(t, 'denied')
  const other = {
    ...state,
    abortController: new AbortController(),
    abortStatus: {},
    abrRequest: { ...state.abrRequest, streamerContext: {}, clientAbrState: { enabledTrackTypesBitfield: 1 } }
  }
  const responses = [Promise.withResolvers(), Promise.withResolvers()]
  fetch.mock.mockImplementation(() => {
    const reply = responses.shift()
    if (!reply) throw new Error('offline')
    return reply.promise
  })
  const [video, audio] = responses
  const reply = (delay, type) => {
    const buffer = new CompositeBuffer()
    const writer = new UmpWriter(buffer)
    writer.write(UMPPartId.NEXT_REQUEST_POLICY, NextRequestPolicy.encode({ backoffTimeMs: delay }).finish())
    writer.write(UMPPartId.SABR_CONTEXT_UPDATE, SabrContextUpdate.encode({
      type, value: Uint8Array.of(1), sendByDefault: false
    }).finish())
    return new Response(Buffer.concat(buffer.chunks))
  }
  const pending = [request(op, state), request(op, other)]
  video.resolve(reply(1000, 1))
  await new Promise(resolve => setImmediate(resolve))
  t.mock.timers.tick(500)
  audio.resolve(reply(1500, 2))
  await new Promise(resolve => setImmediate(resolve))
  t.mock.timers.tick(500)
  await Promise.resolve()
  assert.equal(fetch.mock.callCount(), 2)
  t.mock.timers.tick(999)
  assert.equal(fetch.mock.callCount(), 2)
  t.mock.timers.tick(1)
  await Promise.all(pending.map(result => assert.rejects(result, { code: 1 })))
  assert.equal(fetch.mock.callCount(), 4)
  for (const call of fetch.mock.calls.slice(2)) {
    const sent = VideoPlaybackAbrRequest.decode(call.arguments[1].body)
    assert.deepEqual(sent.streamerContext.unsentSabrContexts, [1, 2])
  }
  assert.deepEqual(events.map(([_, data]) => data.backoffMs), [1000, 1500, 1000])
})

test('malformed policy alone cannot erase a valid policy or schedule a retry', async t => {
  const { events, fetch, op, state } = upstream(t, 'denied')
  const previous = state.sabrStreamState.nextRequestPolicy
  const buffer = new CompositeBuffer()
  new UmpWriter(buffer).write(UMPPartId.NEXT_REQUEST_POLICY, Uint8Array.of(8, 128))
  fetch.mock.mockImplementation(async () => new Response(Buffer.concat(buffer.chunks)))
  await assert.rejects(request(op, state), { code: 1 })
  assert.equal(state.sabrStreamState.nextRequestPolicy, previous)
  assert.deepEqual(events, [])
  assert.equal(fetch.mock.callCount(), 1)
})

test('an explicit retry limit survives a subsequent higher limit and prevents replay', async t => {
  const { events, fetch, op, state } = upstream(t, 'denied')
  const env = process.env
  try {
    process.env = { ...env, IS_ANDROID: true, FT_SABR_DIAGNOSTICS: true }
    globalThis.window = {}
    fetch.mock.mockImplementation(async () => {
      if (fetch.mock.callCount() > 2) throw new Error('excessive retries')
      const buffer = new CompositeBuffer()
      const writer = new UmpWriter(buffer)
      writer.write(UMPPartId.STREAM_PROTECTION_STATUS, StreamProtectionStatus.encode({
        status: 2, maxRetries: fetch.mock.callCount() === 1 ? 1 : 99
      }).finish())
      writer.write(UMPPartId.NEXT_REQUEST_POLICY, NextRequestPolicy.encode({
        minVideoReadaheadMs: 1000, targetVideoReadaheadMs: 4000, maxTimeSinceLastRequestMs: 5000
      }).finish())
      return new Response(Buffer.concat(buffer.chunks))
    })
    await assert.rejects(request(op, state), { code: 2 })
    assert.equal(fetch.mock.callCount(), 2)
    assert.deepEqual(events, [['reload', true]])
    assert.equal(window.ftSabrReloads[0].reason, 'provider-limit')
    const last = window.ftSabrParts.at(-1)
    assert.equal(last.maxRetries, 1)
    assert.equal(last.minReadaheadMs, 1000)
    assert.equal(last.targetReadaheadMs, 4000)
    assert.equal(last.maxTimeSinceLastRequestMs, 5000)
    assert.equal(last.backoffMs, 0)
    assert.equal(last.retries, 1)
    assert.ok(Object.values(last).every(value => value === null || ['boolean', 'number'].includes(typeof value)))
  } finally {
    delete globalThis.window
    process.env = env
  }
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
