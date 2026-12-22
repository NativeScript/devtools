# NativeScript DevTools

Chrome DevTools for NativeScript apps running on iOS simulators and Android devices.

```sh
npx @nativescript/devtools
```

A launcher opens with the debuggable apps it finds. Pick one to open DevTools for it. The window
stays open and reconnects when the app restarts.

## Requirements

- Node 20.11 or later (except 21.0 and 21.1).
- A Chromium-based browser: Chrome, Chromium, Edge, Brave or Vivaldi. DevTools uses a separate
  profile, not yours.
- A debug build of your app, running on:
  - a booted iOS simulator (macOS with Xcode), or
  - an Android device or emulator connected through `adb`.

iOS physical devices aren't supported yet.

## What you get

| Panel | |
|---|---|
| Elements | The view tree, with a live view of the iOS simulator's screen. Highlight and inspect views¹ |
| Console | JavaScript output and the app's native log together |
| Sources | Breakpoints and stepping, with the native stack under paused JavaScript frames |
| Network | The app's requests |
| Performance | JavaScript CPU recordings as a flame chart |
| Memory, Native Leaks | Heap snapshots and native object leaks. Native details need a runtime that supports them |
| Application | View and edit `ApplicationSettings` |
| Angular | The official Angular DevTools, with no changes to your app¹ |

¹ Needs `@nativescript/core` 9.2 or higher.

Source maps on iOS need `@nativescript/ios` 9.1 or later. Java, Objective-C and Swift can be debugged
too: see [native debugging](https://github.com/NativeScript/devtools/blob/main/docs/native-debugging.md).

## Options

| Option | |
|---|---|
| `--inspect <id>` | Open DevTools for an app as soon as it is found, such as `org.nativescript.myapp` |
| `--port <n>` | Proxy and launcher port (default 9339, or a free one if busy) |
| `--browser <path>` | Browser executable to use |
| `--no-open` | Don't open the launcher window |
| `--no-native-logs` | Leave the app's native log out of the Console (same as `NS_DEVTOOLS_NATIVE_LOGS=0`) |
| `--electron` | Run as an Electron app instead of in your browser |

Electron isn't installed for you. To use it:

```sh
npx -p electron@45 -p @nativescript/devtools nativescript-devtools --electron
```

## Native logs

The Console shows the app's native log (logcat on Android, `os_log` on iOS) next to its
JavaScript output. To turn it off:

- in DevTools, untick **Show native logs** in the Console settings (the gear in the Console
  toolbar). DevTools remembers it;
- for a whole session, pass `--no-native-logs` or set `NS_DEVTOOLS_NATIVE_LOGS=0`. The Console
  setting then has no effect.

On iOS, `NS_DEVTOOLS_NATIVE_LOG_LEVEL` picks how much you get: `info` (the default), `debug` to
add debug lines (shown as Verbose), or `default` for Default, Error and Fault lines only.

## More

- [Changelog](https://github.com/NativeScript/devtools/blob/main/CHANGELOG.md)
- [How it works, known gaps and contributing](https://github.com/NativeScript/devtools/blob/main/docs/development.md)
- [Report an issue](https://github.com/NativeScript/devtools/issues)

MIT licensed.
