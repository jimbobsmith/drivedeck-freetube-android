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
