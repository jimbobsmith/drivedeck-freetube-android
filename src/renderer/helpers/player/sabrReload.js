/**
 * A SABR reload ends future requests, but it need not discard buffered media
 * or turn a pause into autoplay. An empty player at startup cannot drain.
 * @param {HTMLMediaElement | null} media
 * @param {() => void} reload
 * @param {AbortSignal} signal
 */
export function reloadAfterBuffer(media, reload, signal) {
  if (signal.aborted || media?.ended) return
  if (!media || (!media.played.length && media.readyState < 3)) {
    reload()
    return
  }

  const events = ['play', 'waiting', 'timeupdate', 'seeked', 'ratechange', 'ended']
  function cancel() {
    signal.removeEventListener('abort', cancel)
    for (const name of events) media.removeEventListener(name, check)
  }
  function check() {
    if (signal.aborted || media.ended) {
      cancel()
      return
    }
    // HAVE_FUTURE_DATA means playback can still advance. Shaka may also
    // stop the clock (rate zero) while it waits for a segment.
    if (media.paused || (media.readyState >= 3 && media.playbackRate > 0)) return
    cancel()
    reload()
  }
  for (const name of events) media.addEventListener(name, check)
  signal.addEventListener('abort', cancel, { once: true })
  check()
}
