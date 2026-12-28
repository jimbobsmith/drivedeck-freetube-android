package io.freetubeapp.freetube

import android.content.Intent
import android.content.res.Configuration
import android.os.Bundle
import android.view.WindowManager
import io.freetubeapp.freetube.activities.FreeTubeActivity
import io.freetubeapp.freetube.databinding.ActivityMainBinding
import io.freetubeapp.freetube.helpers.dispatchEvent
import io.freetubeapp.freetube.helpers.isDarkMode
import io.freetubeapp.freetube.helpers.toYtUrl
import io.freetubeapp.freetube.webviews.FreeTubeWebView

class MainActivity: FreeTubeActivity() {
  private val keepGoingService: Intent
    get() {
      return Intent(this, KeepAliveService::class.java)
    }
  private lateinit var webView: FreeTubeWebView

  // Only the explicit app-to-app handoff selects audio. Ordinary links keep user settings.
  private fun Intent?.requestedAudioId(): String? {
    if (this?.action != Intent.ACTION_VIEW ||
      !getBooleanExtra("com.drivedeck.freetube.extra.AUDIO_ONLY", false)) return null
    val watch = Regex("https://www[.]youtube[.]com/watch[?]v=([A-Za-z0-9_-]{11})")
    return watch.matchEntire(dataString ?: return null)?.groupValues?.get(1)
  }

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    webView = FreeTubeWebView(this)

    // Until Vue and History are ready the WebView retains just the latest
    // explicit link. Never replay the activity intent on a normal resume.
    val hasLink = queueLink(intent)
    val postfix = if (hasLink) "?launch=1" else ""
    webView.loadUrl("file:///android_asset/index.html$postfix")

    ActivityMainBinding.inflate(layoutInflater).apply {
      setContentView(root)
      root.viewTreeObserver.addOnPreDrawListener {
        // Check whether the initial data is ready.
        if (!state.showSplashScreen) {
          // The content is ready. Start drawing.
          true
        } else {
          // The content isn't ready. Suspend.
          false
        }
      }
      root.addView(webView)
    }

    // this keeps android from shutting off the app to conserve battery
    startService(keepGoingService)

    state.darkMode = resources.configuration.isDarkMode()

    // allow fullscreen shaka player to use whole window width
    window.attributes.layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES

  }

  override fun onConfigurationChanged(newConfig: Configuration) {
    super.onConfigurationChanged(newConfig)
    state.darkMode = newConfig.isDarkMode()
    val colorString = if (state.darkMode) { "dark" } else { "light" }
    webView.dispatchEvent("enabled-$colorString-mode")
  }

  /**
   * handles new intents which involve deep links (aka supported links)
   */
  override fun onNewIntent(intent: Intent?) {
    super.onNewIntent(intent)
    if (queueLink(intent)) setIntent(intent)
  }

  private fun queueLink(intent: Intent?): Boolean {
    val link = intent?.toYtUrl() ?: return false
    val audioId = intent.requestedAudioId()
    webView.queueLink {
      if (audioId != null) {
        webView.dispatchEvent("dd-audio", "videoId", audioId)
      } else {
        webView.dispatchEvent("youtube-link", "link", link)
      }
    }
    return true
  }

  override fun onPause() {
    super.onPause()
    state.paused = true
    webView.dispatchEvent("app-pause")
  }

  override fun onResume() {
    super.onResume()
    state.paused = false
    webView.dispatchEvent("app-resume")
  }

  override fun onBack() {
    // bind the back button to the web-view history
    if (state.isInAPrompt) {
      webView.dispatchEvent("exit-prompt")
      webView.jsInterface.exitPromptMode()
    } else {
      if (webView.canGoBack()) {
        webView.goBack()
      } else {
        moveTaskToBack(true)
      }
    }
  }

  override fun onDestroy() {
    // stop the keep alive service
    stopService(keepGoingService)
    // Stop callbacks to this WebView, leaving queued file writes to finish.
    webView.jsInterface.release()
    // clean up the web view
    webView.destroy()
    // call `super`
    super.onDestroy()
  }
}
