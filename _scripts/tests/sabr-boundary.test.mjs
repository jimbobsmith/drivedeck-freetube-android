import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test from 'node:test'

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
      return { ...module, source: module.source + '\nexport { doRequest, requestReload, policyRetryDelay }' }
    }
  })
  try {
    return await import('../../src/renderer/helpers/player/SabrSchemePlugin.js')
  } finally {
    hooks.deregister()
  }
}

const { doRequest: request, requestReload, policyRetryDelay } = await loadRequest()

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
