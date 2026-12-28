package io.freetubeapp.freetube.helpers

/** One explicit Play per error, with stale teardown and repeat taps ignored. */
internal class AudioRetry {
  private var serial = 0L
  @Volatile private var current = 0L
  private var consumed = false
  val active: Boolean get() = current != 0L

  fun valid(id: String, position: Long, duration: Long): Boolean =
    id.matches(Regex("[A-Za-z0-9_-]{11}")) && duration >= 0 && position >= 0 &&
      (duration == 0L || position < duration)

  @Synchronized
  fun open(): Long {
    consumed = false
    current = ++serial
    return current
  }

  fun owns(request: Long) = request != 0L && request == current

  @Synchronized
  fun consume(event: String): Long? {
    if (!active || consumed || event != "media-play") return null
    consumed = true
    return current
  }

  @Synchronized
  fun close() {
    current = 0L
  }
}
