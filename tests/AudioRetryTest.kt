package io.freetubeapp.freetube.helpers

fun main() {
  val retry = AudioRetry()
  check(retry.valid("aqz-KE-bpKQ", 69691, 120000))
  check(retry.valid("R6MlUcmOul8", 59838, 0))
  check(!retry.valid("not-an-id", 1, 0))
  check(!retry.valid("aqz-KE-bpKQ", -1, 0))
  check(!retry.valid("aqz-KE-bpKQ", 120000, 120000))
  check(!retry.active && retry.consume("media-play") == null)
  val first = retry.open()
  for (event in listOf("media-pause", "media-next", "media-previous", "media-seek")) {
    check(retry.consume(event) == null)
  }
  check(retry.consume("media-play") == first)
  check(retry.consume("media-play") == null)
  val second = retry.open()
  check(!retry.owns(first) && retry.owns(second))
  retry.close()
  check(!retry.active && retry.consume("media-play") == null)
  println("Android audio retry gate passed")
}
