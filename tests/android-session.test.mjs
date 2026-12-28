import test from 'node:test'
import assert from 'node:assert/strict'
import { attachMediaSession } from '../src/renderer/helpers/android/media-session.js'

test('audio request reports the exact item, millisecond clock, seek and actual speed until detached', () => {
  const player = Object.assign(new EventTarget(), { currentTime: 12.345, playbackRate: 1.5, readyState: 4 })
  const states = []
  let track
  let cancelled = false
  const bridge = {
    createMediaSession: (...args) => { track = args },
    updateMediaSessionState: (...args) => states.push(args),
    enableKeepScreenOn: () => assert.fail('audio should not wake the display'),
    disableKeepScreenOn: () => {},
    cancelMediaNotification: () => { cancelled = true }
  }
  const stop = attachMediaSession(player, {
    videoId: 'ab_cd-12345', title: 'Sample', channelName: 'Channel',
    durationSeconds: 60.5, thumbnail: 'unused', audioRequest: true
  }, bridge)
  assert.deepEqual(track, ['Sample', 'Channel', 60500, null, 'ab_cd-12345'])
  const fire = name => player.dispatchEvent(new Event(name))
  for (const name of ['play', 'playing', 'waiting', 'timeupdate', 'playing', 'seeking']) { fire(name) }
  player.currentTime = 30
  fire('seeked')
  player.paused = true
  fire('pause')
  stop()
  fire('timeupdate')
  assert.equal(cancelled, true)
  assert.deepEqual(states.map(row => row[0]), ['6', '3', '6', '6', '3', '6', '3', '2'])
  assert.deepEqual(states[1], ['3', '12345', '1.5'])
  assert.deepEqual(states[6], ['3', '30000', '1.5'])
  assert.deepEqual(states[7], ['2', '30000', '0'])
})

test('a stopped Shaka clock never extrapolates, even without waiting', () => {
  const video = Object.assign(new EventTarget(), { currentTime: 59.812, playbackRate: 1, readyState: 4 })
  const states = []
  const stop = attachMediaSession(video, {}, {
    createMediaSession () {},
    updateMediaSessionState: (...args) => states.push(args),
    disableKeepScreenOn () {},
    cancelMediaNotification () {}
  })
  for (const rate of [0, NaN, Infinity, -1, 1.25]) {
    video.playbackRate = rate
    video.dispatchEvent(new Event('ratechange'))
  }
  video.paused = true
  video.playbackRate = 0
  video.dispatchEvent(new Event('pause'))
  stop()
  assert.deepEqual(states, [
    ...Array(4).fill(['6', '59812', '0']), ['3', '59812', '1.25'], ['2', '59812', '0']
  ])
})
