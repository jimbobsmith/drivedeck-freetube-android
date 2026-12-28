package io.freetubeapp.freetube.javascript

import java.io.IOException
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executor
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit

// Run with the production StorageQueue on the JVM, without an emulator or Android SDK.
fun main() {
  val callbacks = LinkedBlockingQueue<Runnable>()
  val main = Executor { callbacks.add(it) }
  val caller = Thread.currentThread()
  val replies = mutableMapOf<String, Result<String>>()
  fun bridge() = StorageQueue(main) { id, result ->
    check(Thread.currentThread() == caller)
    check(replies.put(id, result) == null)
  }
  val first = bridge()
  val started = CountDownLatch(1)
  val resume = CountDownLatch(1)
  val history = StringBuilder()
  first.submit {
    check(Thread.currentThread() != caller)
    started.countDown()
    check(resume.await(5, TimeUnit.SECONDS))
    history.append("59.817")
    ""
  }
  check(started.await(5, TimeUnit.SECONDS))
  first.submit { history.append(",121.428"); "" }
  // A slow provider must not prevent Back, and the new Activity must see
  // the previous Activity's writes before reading History.
  first.detach()
  val second = bridge()
  val read = second.submit { history.toString() }
  val failed = second.submit { throw IOException("Synthetic failure") }
  val recovered = second.submit { "ok" }
  check(callbacks.isEmpty())
  resume.countDown()
  repeat(5) { checkNotNull(callbacks.poll(5, TimeUnit.SECONDS)).run() }
  check(replies.keys == setOf(read, failed, recovered))
  check(replies.getValue(read).getOrThrow() == "59.817,121.428")
  check(replies.getValue(failed).exceptionOrNull() is IOException)
  check(replies.getValue(recovered).getOrThrow() == "ok")
  println("Storage queue passed")
}
