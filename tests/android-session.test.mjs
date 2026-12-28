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
    videoId: 'ab_cd-12345',
    title: 'Sample',
    channelName: 'Channel',
    durationSeconds: 60.5,
    thumbnail: 'unused',
    audioRequest: true
  }, bridge)
  assert.deepEqual(track, ['Sample', 'Channel', 60500, null, 'ab_cd-12345', 0])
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

function mountAt (startTime) {
  const controls = new EventTarget()
  const video = Object.assign(new EventTarget(), {
    currentTime: 0, playbackRate: 1, paused: true, readyState: 0, ownerDocument: { defaultView: controls }
  })
  const states = []
  let initial
  const stop = attachMediaSession(video, { startTime, durationSeconds: 120, audioRequest: true }, {
    createMediaSession: (...args) => { initial = args[5] },
    updateMediaSessionState: (...args) => states.push(args),
    disableKeepScreenOn () {},
    cancelMediaNotification () {}
  })
  const fire = name => video.dispatchEvent(new Event(name))
  return { video, controls, states, initial, fire, stop }
}

test('recovery publishes a paused millisecond anchor before the replacement element is ready', () => {
  const { video, states, initial, fire, stop } = mountAt(69.704832)
  assert.equal(initial, 69705)
  for (const reading of [0, -1, NaN, Infinity]) {
    video.currentTime = reading
    fire('timeupdate')
  }
  video.currentTime = 0
  video.paused = false
  video.readyState = 4
  fire('ratechange')
  fire('waiting')
  assert.deepEqual(states, [...Array(4).fill(['2', '69705', '0']), ...Array(2).fill(['6', '69705', '0'])])
  video.currentTime = 69.712
  fire('playing')
  assert.deepEqual(states.at(-1), ['3', '69712', '1'])
  video.currentTime = 0
  fire('seeking')
  fire('seeked')
  assert.deepEqual(states.at(-1), ['3', '0', '1'])
  stop()
})

test('a deliberate seek to zero or an actual start at zero wins during resume', () => {
  for (const event of ['media-seek', 'seeked', 'playing']) {
    const { video, controls, states, initial, fire, stop } = mountAt(59.837947)
    assert.equal(initial, 59838)
    if (event === 'media-seek') {
      controls.dispatchEvent(Object.assign(new Event(event), { position: 0 }))
    } else {
      video.readyState = 4
      fire(event)
    }
    fire('timeupdate')
    assert.deepEqual(states.at(-1), ['2', '0', '0'])
    stop()
  }
})

test('an unrelated item or invalid timestamp cannot inherit the old session clock', () => {
  for (const value of [undefined, null, 0, -1, NaN, Infinity, 120, 135]) {
    const { states, initial, fire, stop } = mountAt(value)
    assert.equal(initial, 0)
    fire('timeupdate')
    assert.deepEqual(states, [['2', '0', '0']])
    stop()
  }
})
