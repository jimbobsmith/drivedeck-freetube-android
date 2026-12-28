import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test from 'node:test'
// Keep Vue and Vue Router real. Stub the renderer-only loaders and native
// imports so the component's own watcher and event handlers run offline.
async function loadWatch () {
  const stub = [
    'export default {}',
    'export const throttle = fn => fn, showToast = () => {}',
    'export let Utils, YTNodes, calculateColorLuminance, buildChaptersVttFile, buildVTTFileLocally',
    'export let copyToClipboard, extractNumberFromString, formatDurationAsTimestamp, formatNumber',
    'export let formatSubscriberCount, getLocalesWithFallback, mapLocalLegacyFormat, parseLocalSubscriberCount',
    'export let parseLocalTextRuns, parseLocalWatchNextVideo, convertInvidiousToLocalFormat',
    'export let generateInvidiousDashManifestLocally, getProxyUrl, invidiousGetVideoInformation',
    'export let mapInvidiousLegacyFormat, youtubeImageUrlToInvidious, sortCaptions, MANIFEST_TYPE_SABR, useI18n',
    'export let createMediaSession, getLocalVideoInfo, streamAvailability'
  ].join('\n')
  const hooks = registerHooks({
    resolve (specifier, context, next) {
      if (!context.parentURL || !context.parentURL.endsWith('/src/renderer/views/Watch/Watch.js') ||
          ['vue', 'vuex', 'vue-router'].includes(specifier)) return next(specifier, context)
      return { url: 'data:text/javascript,' + encodeURIComponent(stub), shortCircuit: true }
    }
  })
  try {
    return (await import('../src/renderer/views/Watch/Watch.js')).default
  } finally {
    hooks.deregister()
  }
}

test('same-item request only plays a healthy paused DD session', async () => {
  const watch = await loadWatch()
  const target = new EventTarget()
  let count = 0
  target.addEventListener('media-play', () => count++)
  const player = { hasLoaded: true, isPaused: () => true }
  const session = {
    videoId: 'one',
    $route: { params: { id: 'one' } },
    ddAudioOnly: true,
    $refs: { player },
    onManualReloadRequested: () => assert.fail('unexpected reload')
  }
  globalThis.window = target
  try {
    const request = detail => watch.methods.onAudioRequest.call(session, { detail })
    await request('two')
    session.ddAudioOnly = false
    await request('one')
    session.ddAudioOnly = true
    player.hasLoaded = false
    await request('one')
    player.hasLoaded = true
    await request('one')
    player.isPaused = () => false
    await request('one')
    assert.equal(count, 1)
  } finally {
    delete globalThis.window
  }
})

test('explicit requests coalesce and never restart a refusal or pending load', async () => {
  const watch = await loadWatch()
  let count = 0
  const session = {
    videoId: 'one',
    $route: { params: { id: 'one' } },
    ddAudioOnly: true,
    $refs: {},
    onManualReloadRequested: async () => { count++ }
  }
  const request = () => watch.methods.onAudioRequest.call(session, { detail: 'one' })
  await Promise.all([request(), request()])
  assert.equal(count, 1)
  session.errorMessage = 'failed'
  session.$refs.player = {}
  await request()
  session.isLoading = true
  await request()
  session.isLoading = false
  session.replayPending = true
  await request()
  assert.equal(count, 1)
})

test('a recoverable DD error offers one exact-item retry after teardown and preserves fractional seconds', async () => {
  const watch = await loadWatch()
  const calls = []
  const id = 'aqz-KE-bpKQ'
  const session = {
    ...watch.methods,
    videoId: id,
    ddAudioOnly: true,
    loadGeneration: 7,
    errorMessage: 'interrupted',
    backendPreference: 'local',
    videoLengthSeconds: 130,
    $route: { params: { id } },
    $refs: {},
    $nextTick: () => Promise.resolve(),
    replayAt: async time => calls.push(['replay', time])
  }
  globalThis.window = {
    Android: {
      offerAudioRetry (...args) { calls.push(args); return 42 },
      clearAudioRetry (key) { calls.push(['clear', key]) }
    }
  }
  try {
    await session.offerAudioRetry(69.690777)
    assert.deepEqual(calls[0], [id, 69691, 'FreeTube', '', 130000])
    session.onAudioRetry({ requestId: 41 })
    session.$route.params.id = 'another'
    session.onAudioRetry({ requestId: 42 })
    session.$route.params.id = id
    assert.equal(calls.length, 1)
    await Promise.all([session.onAudioRetry({ requestId: 42 }), session.onAudioRetry({ requestId: 42 })])
    assert.deepEqual(calls.slice(1), [['clear', 42], ['replay', 69.690777]])
    assert.equal(session.audioRetry, null)
    const pending = session.offerAudioRetry(59.838)
    session.loadGeneration++
    await pending
    assert.equal(calls.length, 3)
    session.ddAudioOnly = false
    await session.offerAudioRetry(1)
    assert.equal(calls.length, 3)
  } finally {
    delete globalThis.window
  }
})
