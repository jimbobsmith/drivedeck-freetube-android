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
does not establish playback. Each new session starts paused at that item's
validated Watch position in milliseconds. Initial zero readings during loading
keep the requested position until the player supplies its clock, finishes a
seek or begins playback. Seeking to the start still publishes zero.

A cold link waits until the app has loaded History and registered its
listeners. The most recent explicit link replaces a pending startup link.
Opening the same DD item plays a healthy paused player or requests one
manual Watch reload after failure. A loading session coalesces requests.
Simply returning to the activity leaves playback alone. Zero, negative and
nonfinite speeds report buffering while unpaused. An isolated build with
FT_LINK_DIAGNOSTICS=1 keeps a count of app handoffs in WebView memory only.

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

## Android 16 emulator comparison, 2026-12-26

The original comparison build at 802756127 rendered watch metadata but returned
HTTP 403 at zero on Big Buck Bunny for phone audio and tablet video. Tears of
Steel reproduced on the phone. PipePipe Test 1204 played the first clip on
the same tablet and paused at 32.65 seconds, 720p60.

The watch page provides metadata. Use a fresh player response for the current
session, or the combined watch response when the metadata is missing. This
adapts the upstream FreeTube fix also used by DD desktop #61. Do not reuse
embedded media URLs. The two offline cases in tests/watch-response.test.mjs
fail on the old source and pass on the corrected source. Run from repo root
with Node 24 alongside the Home and Android session tests.

The in-place debug comparison build at 95767eeba kept its version, certificate
and permissions. Without changing the network, the tablet rendered video,
paused at 32.20 seconds, and resumed past 56 seconds. DD's phone Play audio
action launched FreeTube, kept playing in the background, paused at 21.48
seconds and resumed past 24 seconds. A synthetic subscription survived the
replacement. A linked display also launched Tears of Steel on the phone.
The display needs a verified phone media clock to follow it.

These were fresh, muted emulator profiles. Real speakers, A/V alignment,
physical devices, long playback, and reliable recovery across network changes
still need field checks. The upstream Android update banner is unrelated to
this comparison package. Do not use it to update DD FreeTube Test.

## Retry from the linked display

With the Android Watch recovery changes in #27, the current DD audio item
can expose one active error session after a local load timeout or an exhausted
local retry budget. Android receives STATE_ERROR, zero speed, the saved
millisecond position and ACTION_PLAY only. Both media ID and URI use the
canonical public watch URL. A single explicit Play consumes this attempt
and reloads the same item at the original fractional position. Leaving,
changing clips or mounting a new player retires the offer. A denial creates
no retry session. Foregrounding the app never requests recovery.
