import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'

// Load the renderer's real watch parser and request path in isolation. Stand in
// for the webpack imports, Android bridge and HTTP so no network is needed.
const source = readFileSync('src/renderer/helpers/api/local.js', 'utf8')
const script = source.replace(/^import [^;]*? from '[^']+'$/gm, '').replace(/^export /gm, '')

for (const hasNext of [true, false]) {
  const endpoint = hasNext ? '/player' : '/get_watch'
  test('watch ignores stale embedded player data and requests ' + endpoint, async () => {
    const videoId = 'ab_cd-12345'
    const metadata = { title: 'test clip' }
    const html = [
      'ytcfg.set({"INNERTUBE_CONTEXT":{"client":{"clientName":"WEB"}}});',
      'window.ytAtN({});',
      'ytInitialPlayerResponse = {"stream":"stale"};',
      hasNext ? 'ytInitialData = ' + JSON.stringify(metadata) + ';' : ''
    ].join('\n')
    const requests = []
    const fresh = { stream: 'fresh' }
    const api = {
      async execute (path, body) {
        requests.push([path, (body.playerRequest || body).videoId])
        return path === '/player'
          ? { data: fresh }
          : {
              data: [
                { responseType: 'STREAMING_WATCH_RESPONSE_TYPE_PLAYER_RESPONSE', playerResponse: fresh },
                { responseType: 'STREAMING_WATCH_RESPONSE_TYPE_WATCH_NEXT_RESPONSE', watchNextResponse: metadata }
              ]
            }
      }
    }
    const getInfo = runInNewContext(script + '\ngetLocalVideoInfo', {
      process: { env: { IS_ANDROID: true } },
      sessionStorage: { getItem: () => null },
      fetch: async () => new Response(html),
      parseLooseJSON: JSON.parse,
      deepCopy: structuredClone,
      Constants: { URLS: {}, CLIENT_NAME_IDS: { WEB: 1 } },
      Session: class {
        constructor (context) {
          this.context = context
          this.actions = api
        }
      },
      UniversalCache: class {},
      Player: { create: async () => ({}) },
      generatePOToken: async () => 'test',
      Utils: { generateRandomString: () => 'test' },
      YT: {
        VideoInfo: class {
          constructor ([player, next]) {
            this.stream = player.data.stream
            this.title = next.data.title
            this.playability_status = { status: 'OK' }
          }

          getTrailerInfo () { return null }
        }
      }
    })
    const { info } = await getInfo(videoId)
    assert.deepEqual(requests, [[endpoint, videoId]])
    assert.equal(info.stream, 'fresh')
    assert.equal(info.title, metadata.title)
  })
}
