# Android History on playback exit

[Issue #25](https://github.com/jimbobsmith/drivedeck-freetube-android/issues/25)

Leaving Watch queues a History progress update. The former storage bridge
ran file operations on Android's main thread. A slow storage provider could
therefore delay Back and other input. This is a possible cause of the observed
unresponsive screen. Confirming it requires a timed device check.

The bridge now submits reads, rewrites and appends to one process-wide FIFO
worker. A replacement Activity reads after previously accepted writes.
Destroying an Activity disconnects its callbacks without waiting on storage.
This does not guarantee delivery after process death. Dialogs and replies
stay on the main thread. The app distinguishes missing first-run files from
failed reads and propagates write errors to the database adapter.

## Offline checks

Run from the repository root with Node 24 or later and Kotlin 1.9 or later.
Use a temporary output location for the JVM harness.

```powershell
node --test tests/android-storage.test.mjs tests/android-session.test.mjs
kotlinc android/app/src/main/java/io/freetubeapp/freetube/javascript/StorageQueue.kt tests/StorageQueueTest.kt -include-runtime -d D:/tmp/dd/storage-queue.jar
java -jar D:/tmp/dd/storage-queue.jar
```

The JVM harness holds a synthetic write open across Activity replacement
and checks order, failure recovery and callback delivery. The Node check
exercises the Android adapter with simulated successful and failed storage.

## Remaining device check

On an assigned synthetic emulator, resume playback from History, leave
while playing and again while paused, then reopen the item. Check the
saved position, UI responsiveness and absence of stale session actions.
If an ANR recurs, compare Android main-thread timing with the WebView
renderer and host load. Record timing and stack categories only.
