import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test from 'node:test'
import { createMemoryHistory, createRouter } from 'vue-router'
import { reloadAfterBuffer } from '../../src/renderer/helpers/player/sabrReload.js'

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
    return (await import('../../src/renderer/views/Watch/Watch.js')).default
  } finally {
    hooks.deregister()
  }
}

async function setup () {
  const watch = await loadWatch()
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/watch/:id', component: {} }]
  })
  await router.push('/watch/one?playlistId=abc&ddAudio=1')
  const instance = {
    ...watch.methods,
    videoId: 'one',
    t: key => key,
    $refs: {},
    videoChapters: [],
    async destroyPlayer () { this.destroyed = true },
    $router: router,
    get $route () { return router.currentRoute.value },
    getWatchedProgress: () => 59,
    reloads: 0,
    async reloadView () { this.reloads++ }
  }
  router.afterEach((to, from, failure) => {
    if (!failure) watch.watch.$route.call(instance)
  })
  return instance
}

test('one stream reload per changed or repeated timestamp retains DD audio and playlist', async () => {
  const watch = await setup()
  await watch.onSabrReloadRequested()
  assert.equal(watch.reloads, 1)
  assert.deepEqual(watch.$route.query, { playlistId: 'abc', ddAudio: '1', oneTimeTimestamp: '59' })
  await watch.onSabrReloadRequested()
  assert.equal(watch.reloads, 2)
})

test('concurrent requests coalesce and a cancelled route never reloads the old item', async () => {
  const watch = await setup()
  await Promise.all([watch.onSabrReloadRequested(), watch.onSabrReloadRequested()])
  assert.equal(watch.reloads, 1)
  watch.$router.beforeEach(() => false)
  watch.getWatchedProgress = () => 66
  await watch.onSabrReloadRequested()
  assert.equal(watch.reloads, 1)
})

test('manual restart at zero reloads in place, stale stream callbacks are ignored', async () => {
  const watch = await setup()
  watch.getWatchedProgress = () => 0
  await watch.onManualReloadRequested()
  assert.equal(watch.reloads, 1)
  watch.isLoading = true
  await watch.onSabrReloadRequested()
  watch.isLoading = false
  watch.errorMessage = 'failed'
  await watch.onSabrReloadRequested()
  assert.equal(watch.reloads, 1)
})

test('History reloads stop at the saved position and manual retry starts a new attempt', async () => {
  const watch = await setup()
  watch.startTimeSeconds = 142.805
  watch.getWatchedProgress = () => 0
  for (let i = 0; i < 8; i++) await watch.onSabrReloadRequested()
  assert.equal(watch.reloads, 2)
  assert.equal(watch.$route.query.oneTimeTimestamp, '142.805')
  assert.equal(watch.errorMessage, 'Video.Playback interrupted')
  await watch.onManualReloadRequested()
  assert.equal(watch.reloads, 3)
  assert.equal(watch.$route.query.oneTimeTimestamp, '142.805')
  assert.equal(watch.$route.query.ddAudio, '1')
  assert.equal(watch.$route.query.playlistId, 'abc')
})

test('a reset to zero or a seek cannot grant more attempts, actual playback can', async () => {
  const watch = await setup()
  watch.$refs.player = { hasLoaded: true, isPaused: () => false }
  await watch.onSabrReloadRequested()
  watch.getWatchedProgress = () => 0
  await watch.onSabrReloadRequested()
  assert.equal(watch.$route.query.oneTimeTimestamp, '59')
  for (const t of [0, 59, 142, 0, 142]) watch.onWatchTime(t)
  await watch.onSabrReloadRequested()
  assert.equal(watch.reloads, 2)
  assert.ok(watch.destroyed)
  const active = await setup()
  active.$refs.player = watch.$refs.player
  await active.onSabrReloadRequested()
  await active.onSabrReloadRequested()
  for (let i = 0; i <= 20; i++) active.onWatchTime(59 + i)
  active.getWatchedProgress = () => 79
  await active.onSabrReloadRequested()
  assert.equal(active.reloads, 3)
  assert.equal(active.$route.query.oneTimeTimestamp, '79')
})

test('a changed video has its own retry budget and no previous resume position', async () => {
  const watch = await setup()
  await watch.onSabrReloadRequested()
  await watch.onSabrReloadRequested()
  await watch.$router.push('/watch/two')
  watch.videoId = 'two'
  watch.getWatchedProgress = () => 0
  await watch.onSabrReloadRequested()
  assert.equal(watch.reloads, 4)
  assert.equal(watch.$route.query.oneTimeTimestamp, undefined)
  assert.equal(watch.errorMessage, undefined)
})

test('a buffering or teardown rate cannot replace the selected speed', async () => {
  const watch = await setup()
  watch.updatePlaybackRate(1.25)
  for (const rate of [0, NaN, Infinity]) watch.updatePlaybackRate(rate)
  assert.equal(watch.currentPlaybackRate, 1.25)
})

test('do not overwrite a saved point with the empty replacement, or retry the departed item', async () => {
  const watch = await setup()
  const writes = []
  watch.updateWatchProgress = payload => writes.push(payload)
  watch.canSaveWatchProgress = true
  watch.$refs.player = { hasLoaded: true, getCurrentTime: () => 0 }
  await watch.onSabrReloadRequested()
  watch.getWatchedProgress = (await loadWatch()).methods.getWatchedProgress
  watch._saveWatchProgress()
  assert.deepEqual(writes, [])
  watch.$refs.player.getCurrentTime = () => 61.25
  watch._saveWatchProgress()
  assert.deepEqual(writes, [{ videoId: 'one', watchProgress: 61.25 }])
  await watch.$router.push('/watch/two')
  await watch.onSabrReloadRequested()
  assert.equal(watch.reloads, 2)
})

function pendingReload (state = {}) {
  const video = Object.assign(new EventTarget(), {
    paused: false, ended: false, played: { length: 1 }, readyState: 4, playbackRate: 1
  }, state)
  const controller = new AbortController()
  let calls = 0
  reloadAfterBuffer(video, () => { calls++ }, controller.signal)
  return { video, count: () => calls, fire: name => video.dispatchEvent(new Event(name)), controller }
}

test('a paused buffer survives a reload request until explicit play and actual depletion', () => {
  const { video, count, fire } = pendingReload({ paused: true })
  video.readyState = 2
  fire('waiting')
  video.playbackRate = 0
  fire('ratechange')
  assert.equal(count(), 0)
  video.paused = false
  fire('play')
  fire('waiting')
  assert.equal(count(), 1)
})

test('a working stream drains before a single retry, including after a paused seek', () => {
  const { video, count, fire } = pendingReload()
  fire('timeupdate')
  video.paused = true
  video.readyState = 1
  fire('seeked')
  video.readyState = 3
  video.paused = false
  fire('play')
  assert.equal(count(), 0)
  video.readyState = 2
  fire('waiting')
  fire('timeupdate')
  assert.equal(count(), 1)
})

test('metadata-only startup and a stopped Shaka clock cannot wait for progress', () => {
  assert.equal(pendingReload({ readyState: 1, paused: true, played: { length: 0 } }).count(), 1)
  assert.equal(pendingReload({ playbackRate: 0 }).count(), 1)
})

test('natural completion and teardown cancel pending replacements', () => {
  for (const ended of [true, false]) {
    const { video, count, controller, fire } = pendingReload()
    if (ended) {
      video.ended = true
      fire('ended')
      video.ended = false
    } else {
      controller.abort()
    }
    video.readyState = 1
    fire('waiting')
    assert.equal(count(), 0)
  }
})

test('terminal response stops immediately and preserves position until an explicit retry', async () => {
  const watch = await setup()
  watch.$refs.player = { hasLoaded: true }
  await watch.onSabrReloadRequested(true)
  assert.equal(watch.errorMessage, 'Video.Playback unavailable')
  assert.equal(watch.destroyed, true)
  assert.equal(watch.reloads, 0)
  watch.getWatchedProgress = () => 0
  await watch.onSabrReloadRequested()
  assert.equal(watch.reloads, 0)
  await watch.onManualReloadRequested()
  assert.equal(watch.reloads, 1)
  assert.equal(watch.$route.query.oneTimeTimestamp, '59')
})

test('in-app replay keeps the fractional position at the minute boundary', async () => {
  const watch = await setup()
  watch.getWatchedProgress = () => 59.812
  await watch.onSabrReloadRequested()
  assert.equal(watch.$route.query.oneTimeTimestamp, '59.812')
  watch.checkIfTimestamp()
  assert.equal(watch.oneTimeTimestamp, 59.812)
})
