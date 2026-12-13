# Debugging Objective-C, Swift and Java through these DevTools

**It works: both platforms have a prototype that adds a native target next to the JS one in the same DevTools window.** On Android it is a Java target over JDWP. On the iOS simulator it is a native target over LLDB, using `lldb-dap`. Both are off by default, because attaching stops the app briefly and locks Xcode and Android Studio out. Turn them on in DevTools under Settings > Preferences > Sources > **Native debugging**, or with **Enable native debugging** in the Command Menu. The frontend sends the tab-level command `NativeScript.setNativeDebugging { enabled }` when it connects (if on) and on every change, and the proxy attaches or detaches the native target live (`scripts/smoke-native-toggle.mjs`). `NS_DEVTOOLS_NATIVE_DEBUG=1` turns them on from the start.

Separately, every JS pause already shows the native stack under the JS frames: Java frames on Android, native frames on iOS. That is always on.

## What exists

| | Java (Android) | ObjC / Swift (iOS simulator) |
| --- | --- | --- |
| Transport | JDWP, through `adb forward tcp:N jdwp:<pid>`. Any debuggable app has it. The client is `src/main/native-debug/jdwp.ts`. | `xcrun lldb-dap` over stdio, using the Debug Adapter Protocol (DAP), with attach by pid. The client is `src/main/native-debug/dap-client.ts`. |
| CDP adapter | `java-target.ts`, a `worker` target titled "Java (main)" | `lldb-target.ts`, a `worker` target titled "Native (LLDB)" |
| Checked on a device or simulator | Pause shows Java frames, with `this`, locals and fields. Step into, over and out work. Line breakpoints in app Java code hit. App sources are served from disk. After resume, the app and its JS keep working. (`scripts/smoke-java-debug.mjs`, S20 FE.) | Pause shows native frames. Locals come from source where it exists; otherwise the frame shows disassembly. Registers are shown. Symbolic breakpoints work, typed as `b <symbol>` in the native Console. The app's own sources are listed at attach, before any stop. Line breakpoints set from the UI in Swift, ObjC and pod sources resolve, hit, are named in the pause, and can be removed. They are restored in a new DevTools window. After resume, the app and its JS keep working. Stops of up to 60 s were tried. (`scripts/smoke-lldb.mjs [--user-sources]`, simulator.) |
| What pauses | Only the main thread. JDWP suspends single threads. | The whole process, because debugserver on Darwin has no non-stop mode. |
| JS while native is paused | Commands queue up and run after resume. JS shows nothing about it. | Same. |
| Exclusive | One JDWP client per process, so Android Studio's debugger can't attach at the same time. | One debugger per process, so Xcode can't attach at the same time. |

## Source for native frames

Native frames are mapped to source by debug info, which plays the role of source maps here:
- **The app's own code:** a Debug build has DWARF, so LLDB maps addresses to file and line with no setup. The NativeScript CLI adds `App_Resources/iOS/src`, `NativeSource` folders and plugins' `platforms/ios/src` to the Xcode project in place, so that DWARF points at the files the user edits. Pods built from source point into `platforms/ios/Pods`.
  - At attach, the adapter lists every source file that the app's own modules were compiled from, and announces each as a `file://` script. Those modules are the executable and the frameworks in the app bundle, minus `NativeScript.framework` and `TKLiveSync.framework`. It asks LLDB through the SB API (`script` in the REPL), because DAP has no request for compile units. On the test app this takes about 60 ms, after the process is resumed, while the attach itself takes 3–4 s. SDK paths, files generated into the build (`DerivedSources`, CocoaPods' `Target Support Files`) and files missing from disk are left out. Prebuilt frameworks without dSYMs contribute nothing.
  - The `ns_app` frontend has no Page navigator, so listed files are opened with Quick Open (Cmd+P), not from a tree.
  - NativeScript's Xcode project doesn't set `SWIFT_OPTIMIZATION_LEVEL`, so app Swift is built with `-O` even in Debug, and most locals read as optimized out. `SWIFT_OPTIMIZATION_LEVEL[config=Debug] = -Onone` in `App_Resources/iOS/build.xcconfig` fixes it. ObjC and pods are built with `-O0` already.
- **Apple's frameworks:** these ship without source, so their frames show disassembly.
- **The NativeScript runtime and other prebuilt frameworks:** the build output has their `.dSYM`s. Spotlight doesn't index the build folder, and the runtime's dSYM records paths on the CI machine. Two settings fix that:
  - `NS_DEVTOOLS_NATIVE_SYMBOLS=<dir>[:<dir>…]` loads every `.dSYM` under the given folders, for example `platforms/ios/build/Debug-iphonesimulator`. LLDB skips any whose UUID doesn't match.
  - `NS_DEVTOOLS_RUNTIME_SOURCES=<dir>` maps the CI checkout path (`/Users/runner/work/ios/ios`) onto a local copy of the runtime's sources. That copy must be at the commit the framework was built from, or lines will drift. The `@nativescript/ios` version names the CI run, and that run's head commit is the one to use.

  With both set, `tns::Interop::CallFunctionInternal`, `MetadataBuilder::CFunctionCallback`, `TimerState::RunIfEarliest` and the event-loop frames open as their `.mm`/`.cpp` source (checked with `scripts/smoke-lldb.mjs --js-to-native`).

Java frames get lines from each method's JDWP line table. Sources come from the app's `platforms/android` tree; Android framework classes need the SDK's `sources;android-<api>` package installed.

## Known gaps

**Both platforms**
- The JS target should show "paused in native". The plan:
  - send a synthetic `Debugger.paused` on the JS session;
  - answer JS commands locally while paused;
  - map a JS resume to a native resume.
- Re-attach after the app relaunches.
- One extra-target hook in `TabSession` instead of two.

**Java**
- Android freezes cached background apps (cgroup `freezer:/frozen`). A frozen app's JS inspector doesn't answer either, so DevTools waits until the app is back in the foreground; the shell should say so instead of just waiting.
- Real breakpoint `locations`, plus `breakpointResolved`.
- `CLASS_PREPARE`, so breakpoints bind on classes that load later.
- Evaluating expressions.
- Pausing on exceptions.
- Kotlin source maps (`SourceDebugExtension`).
- Framework sources from the SDK.
- Stepping from the idle main thread only finishes once that thread runs Java again.

**LLDB**
- Detach on every exit path. If the proxy quits hard while attached, the app is left stopped, and its JS inspector stays dead even after `SIGCONT`.
- Once, the JS inspector didn't answer again after a JS→native breakpoint; the cause is unknown.
- Physical devices: they would need `debugserver` through `devicectl`.
- Finding the runtime's sources without setup: fetch them for the installed `@nativescript/ios` version, and find the app's build folder from the project.
- Sources of frameworks loaded after attach (`dlopen`) aren't listed. Their breakpoints still bind once LLDB loads them, through DAP `breakpoint` events and `Debugger.breakpointResolved`, but that path hasn't been exercised.
- Breakpoint conditions, column breakpoints and `getPossibleBreakpoints` aren't implemented. A line breakpoint resolves to column 0 of the line LLDB picked.
- Naming the V8 frames in the native stack. Options: `_v8_internal_Print_StackTrace`, a perf map, or the GDB JIT interface.
