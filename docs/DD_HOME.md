# Android Home and DriveDeck handoff

Refs #23. Fresh settings open Home. General Settings still controls the landing
page. Existing subscriptions, history, playlists, playback format and other
explicit preferences are left alone. The topic strip uses FreeTube's existing
regional Gaming, Sports and Podcasts feeds or Invidious Popular according to
the selected backend. Hidden feeds stay hidden. All interleaves and deduplicates
the available videos. Use Refresh to fetch again. This is a public feed without
personalized YouTube recommendations.

Phone navigation puts Home, Subscriptions, Playlists, History and More along
the bottom. Search sits beside the profile. Larger screens have a navigation
rail, search field and multi-column grid. Wide Watch pages can use the sidebar
above 1050 CSS pixels unless theatre mode is selected.

## DriveDeck

The comparison package is com.drivedeck.freetube.test. Use the opt-in Gradle
init script and debug string resource in #22 for this build. A plain upstream
build has a different package. Keep PipePipe installed. No migration, sync,
private catalog access or new permission is involved.

Open an explicit ACTION_VIEW for the canonical public YouTube watch URL with an
11-character video ID and the boolean extra com.drivedeck.freetube.extra.AUDIO_ONLY.
The app treats this as a per-item playback request, on cold and warm launch.
It does not change the default format. Combined-only video cannot satisfy an
audio request. Normal links retain normal playback. DD's own display continues
to draw the muted picture in a paired session.

Android publishes the public watch URL, artist, duration, state, position and
real playback speed from the mounted player. Seeking or buffering suspends
clock advancement. Closing the player retires the session. An intent alone
does not establish playback.

## Validation

- Run node --test tests/home-feed.test.mjs tests/android-session.test.mjs.
- Build with the frozen lockfile, Node 24 and pnpm 10, then pnpm run pack:android
  and the Gradle 8.2 comparison debug task described in #22. Verify the package
  and signing certificate before installing. The native unit task has no sources.
- The offline packaged renderer was exercised with a simulated Android bridge,
  empty storage and synthetic cached items at 390×844, 844×390, 800×1280 and
  1280×800. It opened Home and handled a filter choice plus cold and warm audio
  requests. External requests were blocked. This does not test a real WebView,
  actual streams, Android background restrictions or physical media controls.
- Field check with the phone and display reserved together. Compare normal video,
  lock-screen audio, DD playback, pause, seek and resume, matching public ID,
  stale-session rejection, rotation, reconnect and dialogue timing. Verify the
  existing PipePipe installation and its library are unchanged.
