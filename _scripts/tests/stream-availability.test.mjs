import assert from 'node:assert/strict'
import test from 'node:test'
import { streamAvailability } from '../../src/renderer/helpers/player/streamAvailability.js'

test('only declared, supported sources qualify and a combined stream cannot satisfy DD audio', () => {
  const playable = mime => mime === 'audio/webm' || mime === 'video/mp4'
  const combined = { has_audio: true, has_video: true, mime_type: 'video/mp4', freeTubeUrl: 'private' }
  const streams = {
    adaptive_formats: [{ ...combined, url: 'private' }],
    formats: [combined],
    hls_manifest_url: 'private'
  }
  assert.deepEqual(streamAvailability(streams, playable), {
    audio: true, video: true, audioOnly: false, progressive: true, dashManifest: false, hlsManifest: true
  })
  streams.adaptive_formats = [{ has_audio: true, has_video: false, url: 'private', mime_type: 'audio/webm' }]
  streams.formats = [{ ...combined, mime_type: 'unsupported' }]
  streams.dash_manifest_url = 'private'
  const flags = streamAvailability(streams, playable)
  assert.equal(flags.progressive, false)
  assert.equal(flags.audioOnly, true)
  assert.equal(flags.dashManifest, true)
  assert.ok(Object.values(flags).every(value => typeof value === 'boolean'))
  assert.ok(Object.values(streamAvailability(null, playable)).every(value => value === false))
})
