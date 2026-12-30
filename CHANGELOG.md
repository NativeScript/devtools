# Changelog

## 1.0.3 (2026-12-30)

### Fixes

- **native-debug:** With native debugging on, the app no longer freezes while a CPU profile records: LLDB lets go of the app for the recording and attaches again after it, keeping its breakpoints.

### Frontend

- Shows the source-mapped position in a profile call's Source row, and keeps Sources' line timings when source maps load after a recording. (`release-8078.5`)
- Adds Rotate left and Rotate right buttons to the device screencast, and stack traces show V8's function name instead of (anonymous) for frames the source map can't name. (`release-8078.6`)

## 1.0.2 (2026-12-23)

### Fixes

- **Native debugging:** with native debugging on, the Elements panel (and Network and the other page panels) no longer empties a few seconds after DevTools opens, when the native debugger attaches. The native target now sits under the app's target, so the panels stay on the app.

## 1.0.1 (2026-12-22)

### Features

- **Console:** native logs can be turned off with the *Show native logs* setting in the Console's settings, or for a whole run with `--no-native-logs` (or `NS_DEVTOOLS_NATIVE_LOGS=0`), which also works with `--electron`.

### Fixes

- **Console:** the iOS simulator's native log streams at info level by default, so debug lines no longer crowd out the rest under load. `NS_DEVTOOLS_NATIVE_LOG_LEVEL=debug|info|default` picks the level. The "native log lines dropped" notice is an info entry instead of a warning.

## 1.0.0 (2026-12-22)

First release of NativeScript DevTools: Chrome DevTools for NativeScript apps on iOS simulators and Android devices.

### Features

- **Launcher:** lists the debuggable apps on booted iOS simulators and adb-connected Android devices, and connects to one by URL.
- **Browser mode:** `npx @nativescript/devtools` opens DevTools in an installed Chromium-based browser, with nothing else to install. `--electron` runs it as an Electron app instead.
- **App restarts:** the DevTools window stays open when the app restarts, reconnects by itself and re-applies breakpoints.
- **Elements:** live screencast of iOS simulators next to the panels, highlighting and inspecting views (needs `@nativescript/core` 9.2), and *Store as global variable* for views.
- **Console:** the app's native log (logcat, or the simulator's unified log) next to its JavaScript output.
- **Sources:** the native stack under paused JavaScript frames, and opt-in debugging of Java (Android) and Objective-C/Swift (iOS simulator) code.
- **Performance:** JavaScript CPU recordings as a flame chart.
- **Memory:** native objects in heap snapshots, and a Native Leaks panel, with runtimes that support them.
- **Application:** view and edit `ApplicationSettings` as local storage.
- **Angular:** the official Angular DevTools, with no changes to the app (needs `@nativescript/core` 9.2).
