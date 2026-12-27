import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test from 'node:test'
import { createMemoryHistory, createRouter } from 'vue-router'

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
    'export let createMediaSession, getLocalVideoInfo'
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
    getTimestamp: () => 59,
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
  watch.getTimestamp = () => 66
  await watch.onSabrReloadRequested()
  assert.equal(watch.reloads, 1)
})

test('manual restart at zero reloads in place, stale stream callbacks are ignored', async () => {
  const watch = await setup()
  watch.getTimestamp = () => 0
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
  watch.getTimestamp = () => 0
  for (let i = 0; i < 8; i++) await watch.onSabrReloadRequested()
  assert.equal(watch.reloads, 2)
  assert.equal(watch.$route.query.oneTimeTimestamp, '142')
  assert.equal(watch.errorMessage, 'Video.Playback interrupted')
  await watch.onManualReloadRequested()
  assert.equal(watch.reloads, 3)
  assert.equal(watch.$route.query.oneTimeTimestamp, '142')
  assert.equal(watch.$route.query.ddAudio, '1')
  assert.equal(watch.$route.query.playlistId, 'abc')
})

test('a reset to zero or a seek cannot grant more attempts, actual playback can', async () => {
  const watch = await setup()
  watch.$refs.player = { hasLoaded: true, isPaused: () => false }
  await watch.onSabrReloadRequested()
  watch.getTimestamp = () => 0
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
  active.getTimestamp = () => 79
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
  watch.getTimestamp = () => 0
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
  watch._saveWatchProgress()
  assert.deepEqual(writes, [])
  watch.$refs.player.getCurrentTime = () => 61.25
  watch._saveWatchProgress()
  assert.deepEqual(writes, [{ videoId: 'one', watchProgress: 61.25 }])
  await watch.$router.push('/watch/two')
  await watch.onSabrReloadRequested()
  assert.equal(watch.reloads, 2)
})
