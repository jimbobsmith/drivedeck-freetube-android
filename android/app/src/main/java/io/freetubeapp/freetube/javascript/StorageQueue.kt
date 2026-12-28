package io.freetubeapp.freetube.javascript

import java.util.UUID
import java.util.concurrent.Executor
import java.util.concurrent.Executors

/** Files outlive the WebView. Keep reads and writes ordered even across Activity recreation. */
internal class StorageQueue(
  private val main: Executor,
  private var reply: ((String, Result<String>) -> Unit)?
) {
  companion object {
    private val files = Executors.newSingleThreadExecutor { task ->
      Thread(task, "FreeTube storage").apply { isDaemon = true }
    }
  }

  fun submit(operation: () -> String): String {
    val id = UUID.randomUUID().toString()
    files.execute {
      val result = try {
        Result.success(operation())
      } catch (failure: Exception) {
        Result.failure(failure)
      }
      main.execute { reply?.invoke(id, result) }
    }
    return id
  }

  /** Called on Main. Drain admitted writes without holding or calling the destroyed WebView. */
  fun detach() {
    reply = null
  }
}
