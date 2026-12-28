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

Shaka immediately schedules another segment when the scheme reports
`OPERATION_ABORTED`. After signaling Watch to replace or stop a stream,
keep the failed operation pending without a timer while the buffer drains
or the viewer stays paused. A seek, player teardown or scheme cleanup
ends that wait. The offline tests cover the triggering operation, a seek
while paused and immediate notification on an empty startup failure.

## One-minute boundary diagnostics

Refs #25. Run `node --test _scripts/tests/*.test.mjs` under Node 24. The
request-loop tests substitute an offline transport, fake timers and Shaka
errors. The audio and video requests share a deadline measured from each
valid policy's arrival. Both tracks check it after local and server waits.
A new instruction may extend a pending wait. Count only the remaining time
after waking, cancel timers on abort and serialize the current contexts
and policy together just before dispatch. A malformed policy leaves the
previous one in place and cannot by itself trigger a retry.

The simultaneous-response test holds both tracks until the later deadline,
then checks that both requests carry the latest context updates. These
offline checks cover a race in overlapping requests. The cause of the
one-minute stall on a single audio track still needs emulator evidence.

For a local Android comparison build only, set `FT_SABR_DIAGNOSTICS=1`
during `pnpm run pack:android`. The default build disables the trace.
Read `window.ftSabrReloads` in the test WebView. Each entry contains a
monotonic event time, segment time in ms, wait count and total ms, policy
retry count and one of the following reasons.

- `provider` indicates a decoded player reload response.
- `backoff-count` indicates the third wait for the same segment.
- `backoff-time` indicates the wait budget approaching its timeout.
- `policy-limit` indicates the per-segment local policy retry ceiling.
- `provider-limit` ends automatic playback retries after the smallest
  positive retry limit received for the segment. The decoder returns zero
  when the field is absent. Zero alone cannot establish an explicit limit.
- `denied` and `upstream-error` indicate terminal provider responses.

The last 16 events stay in page memory only. The trace does not include
content identifiers, URLs, request bodies or credentials. Compare the
event with the last buffer end and both media clocks. Separate standalone
and audio-only sessions and report any direct intent used in place of
the DD tile. Check sustained progress from before 60 s and a History
reopen. A seek beyond the boundary alone is insufficient.

## Android SABR pacing

The first paired diagnostic build hit 100 consecutive policy retries for
one segment, without a requested delay, while the phone still had over
50 s of media available. A separate cold start succeeded. A reload can
therefore be a local response to repeated policy messages. The reason
the requested segment was missing remains unknown.

Limit Android SABR prefetch to a 20 s goal. After two prompt policy retries,
wait 250 ms, 500 ms, 1 s and then at most 1.5 s between requests when
there is no provider delay. Sixteen consecutive policy-only responses end
the attempt. That is 16.75 s of pacing plus transport time. Explicit
provider delays still apply, local waits never reset the timeout and
teardown cancels a pending wait. Other formats retain the old buffer goal.
Measure startup, saved seeks on either side of a minute, and prolonged
playback separately. Never count buffered duration as playback.

## Response boundaries and replay

Use the first and last included one-based media sequence for each Shaka
buffer range, including rounded exclusive ends. Keep incomplete UMP headers
and bodies across reads and reject truncated responses and parts over 32 MiB.
A complete requested segment wins. Without one, explicit refusal or a SABR
error stops the stream after draining playable media. It takes precedence
over an accompanying policy and never schedules automatic replay. Internal
replay uses the fractional position, including after a failed replacement.
Shared YouTube timestamps keep their existing whole-second behavior.

The opt-in diagnostic build also keeps the most recent 32 response summaries
in memory. They contain numeric timing, HTTP and protection status, track,
sequence and matching header counts, completion and policy flags. They
include the current retry count and effective provider ceiling. When a
policy arrives, they also include its backoff, minimum and target read-ahead
for the requested track and maximum interval between requests in ms. The format summary reports direct adaptive audio and video availability,
native DASH and HLS manifest presence, and whether a declared audio-only
or combined progressive source has a URL and a type the WebView supports.
These booleans do not imply a successful fetch or trigger a format switch. No link, response content or
identity is recorded. Keep this build isolated and out of distribution.

## Android pause and rapid launches

A real media pause after playback saves a fractional History position when
automatic saving and History are enabled. Loading, seeking, natural completion,
teardown, nonpositive positions and stale items are excluded. No timer or
foreground event starts playback. Test by pausing from DD, allowing the
History write to finish and reopening the same item in a fresh process.

Each Watch request captures its route and a generation. Older metadata,
manifest results and failures cannot take over after a later launch, even
when switching A to B and back to A. Concurrent route changes share teardown.

Android Watch limits each local metadata and DASH manifest wait to 45 seconds.
The deadline retires that load, ignores late completion and shows a timeout
without automatically starting another request or switching services. Route
changes invalidate old replay ownership. When the Android comparison supports
it, a timeout or exhausted local retry budget can offer explicit audio recovery
at the saved position. Provider denials, errors and provider limits do not.
