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

On the previous comparison APK, opening Tears of Steel from History returned
to about 60 seconds and stalled with a SABR reload notice. A cold retry also
showed a VM timeout. The test demonstrates the duplicate loads in code.
Neither the cause of the timeout nor uninterrupted playback past this point
has been established. Repeat cold, warm and History playback across the
one-minute boundary before closing #25. Check multiple clips, actual seek
and pause/resume, then verify the phone session clock on a linked display.
