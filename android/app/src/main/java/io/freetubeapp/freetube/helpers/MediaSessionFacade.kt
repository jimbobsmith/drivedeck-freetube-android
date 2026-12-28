package io.freetubeapp.freetube.helpers

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.BitmapFactory
import android.media.MediaMetadata
import android.media.session.PlaybackState
import android.media.session.PlaybackState.STATE_BUFFERING
import android.media.session.PlaybackState.STATE_PAUSED
import android.os.Build
import androidx.core.app.NotificationManagerCompat
import io.freetubeapp.freetube.MediaControlsReceiver
import java.net.URL

// 🤫 pay no attention to the one behind the curtain
class MediaSessionFacade(
  private val context: Context,
  private val channelId: String,
  dispatchMediaEvent: (String) -> Unit = {},
  dispatchPositionEvent: (Long) -> Unit = {},
  private var state: Int = STATE_PAUSED,
  private val notificationId: Int = (2..1000).random(),
  private val notificationTag: String = "media_controls"
) {
  init {
    context.createNotificationChannel(channelId)
    MediaControlsReceiver.notifyMediaSessionListeners = { action ->
      dispatchMediaEvent("media-$action")
    }
  }

  private val notificationManager = NotificationManagerCompat.from(context)
  private val session = context.createMediaSession(
    channelId,
    { event ->
      dispatchMediaEvent(event)
    },
    { position ->
      setState(STATE_BUFFERING, position)
      dispatchPositionEvent(position)
    }
  )
  private var notification = context.createNotification(session, channelId, state)
  private var playbackPosition: Long? = null

  @SuppressLint("MissingPermission")
  fun push() {
    // AFAIK you don't need permission to push a media session notification
    session.isActive = true
    notificationManager.notify(notificationTag, notificationId, notification)
  }

  /**
   * sets the state of the active media session
   * @param givenState the state; should be an Int (as a string because the java bridge)
   * @param givenPosition the position; should be a Long (as a string because the java bridge)
   */
  fun setState(givenState: Int?, givenPosition: Long? = null, rate: Float = 1f): MediaSessionFacade {
    val previous = state
    if (givenState != null) {
      state = if (givenState == PlaybackState.STATE_PLAYING && (!rate.isFinite() || rate <= 0f)) {
        STATE_BUFFERING
      } else givenState
    }

    val statePosition: Long? = givenPosition ?: playbackPosition
    playbackPosition = statePosition
    val speed = if (state == PlaybackState.STATE_PLAYING) rate else 0f
    session.setPlaybackState(
      PlaybackState.Builder()
        .setState(state, statePosition ?: 0, speed)
        .setActions(
          PlaybackState.ACTION_PLAY_PAUSE or
          PlaybackState.ACTION_PAUSE or
          PlaybackState.ACTION_SKIP_TO_NEXT or
          PlaybackState.ACTION_SKIP_TO_PREVIOUS or
          PlaybackState.ACTION_PLAY or
          PlaybackState.ACTION_SEEK_TO
        ).build()
    )
    // Reactivating the session must expose the new item's clock first.
    if (state != previous && Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
      // recreate media notification
      notification = context.createNotification(session, channelId, state)
      push()
    }
    return this
  }

  /**
   * sets the metadata of the active media session
   * @param trackName the video title
   * @param artist the channel name
   * @param duration the length of the video in milliseconds
   * @param art the URL to the video thumbnail
   */
  fun setMetadata(
    trackName: String,
    artist: String,
    duration: Long,
    art: String?,
    videoId: String? = null
  ): MediaSessionFacade {
    val metadataBuilder = MediaMetadata.Builder()
    if (videoId != null && videoId.matches(Regex("[A-Za-z0-9_-]{11}"))) {
      val publicUrl = "https://www.youtube.com/watch?v=$videoId"
      metadataBuilder
        .putString(MediaMetadata.METADATA_KEY_MEDIA_ID, publicUrl)
        .putString(MediaMetadata.METADATA_KEY_MEDIA_URI, publicUrl)
    }

    if (art != null) {
      try {
        val connection = URL(art).openConnection()
        connection.connectTimeout = 1500
        connection.readTimeout = 1500
        val bitmapArt = connection.getInputStream().use { BitmapFactory.decodeStream(it) }

        metadataBuilder
          .putBitmap(MediaMetadata.METADATA_KEY_ART, bitmapArt)
          .putBitmap(MediaMetadata.METADATA_KEY_ALBUM_ART, bitmapArt)
      } catch (ex: Throwable) {
        ex.printStackTrace()
      }
    }

    session.setMetadata(
      metadataBuilder
        .putString(MediaMetadata.METADATA_KEY_TITLE, trackName)
        .putString(MediaMetadata.METADATA_KEY_ARTIST, artist)
        .putLong(MediaMetadata.METADATA_KEY_DURATION, duration)
        .build()
    )

    return this
  }

  /**
   * cancels the active media notification
   */
  fun cancel() {
    session.isActive = false
    session.setMetadata(null)
    notificationManager.cancel(notificationTag, notificationId)
  }

  fun release() {
    cancel()
    session.release()
  }
}
