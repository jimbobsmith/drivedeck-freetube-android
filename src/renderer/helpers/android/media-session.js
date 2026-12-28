// Android PlaybackState values. Publish the media clock rather than polling
// buffered ranges. Paused or waiting sessions must not advance on the display.
const PLAYING = 3
const PAUSED = 2
const BUFFERING = 6

export function attachMediaSession(video, props, bridge) {
  const duration = Number.isFinite(props.durationSeconds) ? Math.round(props.durationSeconds * 1000) : 0
  // A new media element starts at zero, even when Watch has already resolved
  // a saved position. Use only this item's requested start until it takes over.
  const requested = Math.round(props.startTime * 1000)
  let anchor = Number.isSafeInteger(requested) && requested > 0 && requested < duration ? requested : 0
  bridge.createMediaSession(props.title, props.channelName, duration, props.audioRequest ? null : props.thumbnail, props.videoId, anchor)
  const controls = video.ownerDocument?.defaultView
  function onSeek({ position }) {
    if (position === 0) { anchor = 0 }
  }
  controls?.addEventListener('media-seek', onSeek)
  const events = ['play', 'playing', 'waiting', 'pause', 'seeking', 'seeked', 'ratechange', 'timeupdate', 'ended']
  let waiting = false

  function publish({ type }) {
    if (type === 'waiting' || type === 'seeking' || type === 'play') { waiting = true }
    if (type === 'playing' || type === 'seeked' || type === 'pause') { waiting = false }
    const paused = video.paused || video.ended
    const stalled = !Number.isFinite(video.playbackRate) || video.playbackRate <= 0
    const current = Number.isFinite(video.currentTime) ? Math.max(0, Math.round(video.currentTime * 1000)) : 0
    if (current > 0 || type === 'playing' || type === 'ended' || (type === 'seeked' && video.readyState > 0)) {
      anchor = 0
    }
    const buffering = anchor > 0 || stalled || waiting || video.seeking || video.readyState < 3
    const state = paused ? PAUSED : buffering ? BUFFERING : PLAYING
    const position = anchor || current
    bridge.updateMediaSessionState(String(state), String(position), String(state === PLAYING ? video.playbackRate : 0))
    if (type === 'play' && !props.audioRequest) { bridge.enableKeepScreenOn() }
    if (type === 'pause' || type === 'ended') { bridge.disableKeepScreenOn() }
  }

  for (const type of events) { video.addEventListener(type, publish) }
  return () => {
    controls?.removeEventListener('media-seek', onSeek)
    for (const type of events) { video.removeEventListener(type, publish) }
    bridge.disableKeepScreenOn()
    bridge.cancelMediaNotification()
  }
}
