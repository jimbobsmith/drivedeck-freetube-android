# Android Watch reload regression

Refs #25. Run the following with Node 24 from the repository root after
installing the frozen dependencies.

    node --test _scripts/tests/watch-reload.test.mjs

The test uses the Watch component's own methods and route watcher, a real
in-memory Vue Router and stubbed renderer imports. It counts reloads without
fetching a video. A new timestamp used to run the watcher and an extra explicit
reload. Two simultaneous requests could drive three loads. Let the watcher
handle changed routes, reload directly for duplicate timestamps or a zero
position, and ignore cancelled navigation. Keep per-item audio and playlist
parameters in the query.

## Interrupted playback

The first combined comparison advanced beyond 60 seconds, but returning to
Sintel from History repeatedly restored 142 seconds without sustained playback.
A new stream can issue another SABR reload even after the preceding operation
has completed. This is separate from overlapping route requests.

Watch now permits two automatic replacements for the current video. A third
request retires the failed player and points to the existing Reload Page
action. A different video, an explicit retry or 15 seconds of advancing media
time resets the allowance. Seeking, loading paused metadata and a transient
zero at the start of a replacement do not earn a new allowance. Keep the
previous resume point through that zero and ignore invalid playback rates.
No change to accounts, transport, routing or system permissions is needed.

Exercise normal playback and audio-only handoff with the comparison build
from #24. Check History after playing past one minute, including a retry after
a forced reload. Verify pause, seek, item identity and linked display progress.
Keep #25 open for actual hardware and intermittent provider failures.

A stream can request a replacement before all buffered frames have played.
Let the player finish those frames. Keep a paused player paused until Play
even if that request arrives while paused. Stop waiting when the media
runs out or Shaka stops its playback clock. Empty startup can retry right
away. End of media and teardown cancel the pending request. Test a linked
Pause for 30 seconds before sending Play and check both clocks.
