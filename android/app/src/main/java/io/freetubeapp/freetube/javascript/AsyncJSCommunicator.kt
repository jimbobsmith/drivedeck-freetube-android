package io.freetubeapp.freetube.javascript

import android.webkit.WebView
import io.freetubeapp.freetube.helpers.dispatchEvent
import java.util.concurrent.ConcurrentHashMap

class AsyncJSCommunicator(givenWebView: WebView) {
  private val webView = givenWebView
  private val syncMessages = ConcurrentHashMap<String, String>()

  /**
   * resolves a js promise given the id
   */
  fun resolve(id: String, message: String) {
    syncMessages[id] = message
    webView.dispatchEvent("$id-resolve")
  }

  /**
   * rejects a js promise given the id
   */
  fun reject(id: String, message: String) {
    syncMessages[id] = message
    webView.dispatchEvent("$id-reject")
  }

  fun getSyncMessage(promise: String): String? {
    return syncMessages.remove(promise)
  }
}
