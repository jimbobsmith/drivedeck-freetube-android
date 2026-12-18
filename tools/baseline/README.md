# FreeTube Android comparison build

[Issue #1](https://github.com/jimbobsmith/drivedeck-freetube-android/issues/1) tracks the baseline. This is a standalone source fork of [FreeTube Android 0.26.0.1](https://github.com/MarmadileManteater/FreeTubeAndroid/releases/tag/0.26.0.1). The account already has the desktop repository in the FreeTube fork network, so this repository preserves the Android Git history independently. The starting commit is `2fa6045a1d3d67cd876c67303c9f284fdf3c9ddb`, tree `8464e8d7fad01ed806bf9255f83d2217c46d6439`. The fork uses `master`. The upstream license and attribution remain in place.

## Which APK to use

| Build | Package | Launcher label | Intended use |
| --- | --- | --- | --- |
| Upstream debug | `io.freetubeapp.freetube` | FreeTube Android | Local baseline only. Could collide with stock FreeTube. |
| Comparison debug | `com.drivedeck.freetube.test` | DD FreeTube Test | Separate test app alongside DD PipePipe and stock FreeTube. |

Both use local debug signing. The unmodified package.json reports 0.26.0, code 260000000. The fourth number in the upstream tag is supplied by the upstream publishing workflow. The opt-in Gradle init script changes the application ID and overlays one launcher string. It disables release variants for that invocation. The Kotlin namespace, player, extractor, web assets, icon and storage implementation are unchanged.

Keep DD PipePipe installed. Its package IDs `com.drivedeck.player` and `com.drivedeck.player.test` are independent. The new app starts with its own library. Do not clear data, share credentials, change default link handlers or treat the upstream update link as a source of DD Test updates. There is no DD enrollment, shared library sync, updater or embedded DD integration in this baseline.

## Reproduce

Use a fresh checkout with original line endings. Dependencies are pinned by pnpm-lock.yaml. Use JDK 17, Android platform 34 and Build Tools 34.0.0, Gradle 8.2, Node 24, pnpm 10 and Python 3.10+. Set JAVA_HOME and ANDROID_HOME. For a fresh machine, use the [official Gradle distribution and checksum](https://gradle.org/release-checksums/) for 8.2. The binary ZIP SHA-256 is `38f66cd6eef217b4c35855bb11ea4e9fbc53594ccccb5fb82dfd317ef8c2c5a3`. The checked-in wrapper JAR is from an older Gradle generation. Use the verified Gradle binary on PATH for this check.

Run from the repository root in PowerShell 7.4 or newer. Stop if any command fails. The output directory must be outside the checkout. Use a new empty location for each run.

```powershell
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$env:LEFTHOOK = '0'
$env:ELECTRON_SKIP_BINARY_DOWNLOAD = '1'
$out = (New-Item -ItemType Directory -Path (Join-Path (Split-Path $PWD -Parent) 'baseline-output')).FullName
pnpm.cmd install --frozen-lockfile --ignore-scripts
pnpm.cmd run pack:android
gradle.bat -p android :app:dependencies --configuration debugRuntimeClasspath
gradle.bat -p android :app:assembleDebug :app:testDebugUnitTest
$apk = 'android/app/build/outputs/apk/debug/app-debug.apk'
Copy-Item -LiteralPath $apk -Destination "$out/upstream.apk"
gradle.bat -p android -I "$PWD/tools/baseline/comparison.init.gradle" :app:assembleDebug
Copy-Item -LiteralPath $apk -Destination "$out/comparison.apk"
python tools/baseline/verify.py "$env:ANDROID_HOME/build-tools/34.0.0" "$out/upstream.apk" "$out/comparison.apk"
```

The verifier checks both signatures, debug flags, package names, launchers, versions, SDKs, expected permissions, archive integrity and web entry points. It compares every DEX file and bundled asset by SHA-256, excluding META-INF, the compiled manifest and the resource table. APK hashes can vary with the local debug key. Keep debug keys, APKs and raw logs out of Git.

## Build evidence

Both local debug builds passed on 2026-12-18 with JDK 17.0.21, Gradle 8.2, Node 24.18.0 and pnpm 10.34.9. The 193 web assets and 10 DEX files matched byte for byte. Outside META-INF, only AndroidManifest.xml and resources.arsc differed. The comparison package passed zipalign and uses its own AndroidX startup authority. The resolved debug runtime graph contained 73 unique group and module pairs and no Play Services, Firebase, Play Core or Crashlytics modules.

The upstream Android unit test task had no test sources. Webpack reported three bundle size warnings. The older Android plugin warned about the SDK XML version. Kotlin completed via its automatic compiler fallback after a daemon connection failure and reported a shadowed variable in ContentResolverExtensions.kt. These observations apply to this local build. See issue #1 for the exact APK digests.

## On-device comparison still required

Coordinate an explicit test slot before using any shared device. Use only the labelled Test build. Confirm separate launchers and that PipePipe still opens with its existing library. Using public content, check startup with no subscriptions, search, the same dialogue video at the same quality, pause, seek, background audio, screen lock and resume after reopening. Check portrait and landscape, then remote navigation on supported TV hardware. Keep observations free of personal data. These checks require a real WebView and a live provider. APK inspection cannot establish playback or A/V sync.
