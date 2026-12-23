# Debugging Objective-C, Swift and Java through these DevTools

**It works: both platforms have a prototype that adds a native target next to the JS one in the same DevTools window.** On Android it is a Java target over JDWP. On the iOS simulator it is a native target over LLDB, using `lldb-dap`. Both are off by default, because attaching stops the app briefly and locks Xcode and Android Studio out. Turn them on in DevTools under Settings > Preferences > Sources > **Native debugging**, or with **Enable native debugging** in the Command Menu. The frontend sends the tab-level command `NativeScript.setNativeDebugging { enabled }` when it connects (if on) and on every change, and the proxy attaches or detaches the native target live (`scripts/smoke-native-toggle.mjs`). `NS_DEVTOOLS_NATIVE_DEBUG=1` turns them on from the start.

Separately, every JS pause already shows the native stack under the JS frames: Java frames on Android, native frames on iOS. That is always on.

## What exists

| | Java (Android) | ObjC / Swift (iOS simulator) |
| --- | --- | --- |
| Transport | JDWP, through `adb forward tcp:N jdwp:<pid>`. Any debuggable app has it. The client is `src/main/native-debug/jdwp.ts`. | `xcrun lldb-dap` over stdio, using the Debug Adapter Protocol (DAP), with attach by pid. The client is `src/main/native-debug/dap-client.ts`. |
| CDP adapter | `java-target.ts`, a `worker` target titled "Java (main)" | `lldb-target.ts`, a `worker` target titled "Native (LLDB)" |
| Checked on a device or simulator | Pause shows Java frames, with `this`, locals and fields. Step into, over and out work. The project's Java and Kotlin files are in Sources at attach. Line breakpoints set from the frontend bind when their class loads, including nested, anonymous and Kotlin facade classes, and hit. Frames in inlined Kotlin code show the inline function's line. After resume, the app and its JS keep working. (`scripts/smoke-java-debug.mjs`, with and without `--user-sources`, S20 FE.) | Pause shows native frames. Locals come from source where it exists; otherwise the frame shows disassembly. Registers are shown. Symbolic breakpoints work, typed as `b <symbol>` in the native Console. The app's own sources are listed at attach, before any stop. Line breakpoints set from the UI in Swift, ObjC and pod sources resolve, hit, are named in the pause, and can be removed. They are restored in a new DevTools window. After resume, the app and its JS keep working. Stops of up to 60 s were tried. (`scripts/smoke-lldb.mjs [--user-sources]`, simulator.) |
| What pauses | Only the main thread. JDWP suspends single threads. | The whole process, because debugserver on Darwin has no non-stop mode. |
| JS while native is paused | Commands queue up and run after resume. JS shows nothing about it. | Same. |
| Exclusive | One JDWP client per process, so Android Studio's debugger can't attach at the same time. | One debugger per process, so Xcode can't attach at the same time. |

## Source for native frames

Native frames are mapped to source by debug info, which plays the role of source maps here:
- **The app's own code:** a Debug build has DWARF, so LLDB maps addresses to file and line with no setup. The NativeScript CLI adds `App_Resources/iOS/src`, `NativeSource` folders and plugins' `platforms/ios/src` to the Xcode project in place, so that DWARF points at the files the user edits. Pods built from source point into `platforms/ios/Pods`.
  - At attach, the adapter lists every source file that the app's own modules were compiled from, and announces each as a `file://` script. Those modules are the executable and the frameworks in the app bundle, minus `NativeScript.framework` and `TKLiveSync.framework`. It asks LLDB through the SB API (`script` in the REPL), because DAP has no request for compile units. On the test app this takes about 60 ms, after the process is resumed, while the attach itself takes 3–4 s. SDK paths, files generated into the build (`DerivedSources`, CocoaPods' `Target Support Files`) and files missing from disk are left out. Prebuilt frameworks without dSYMs contribute nothing.
  - Listed files appear in Sources' Page tree under `file://`.
  - NativeScript's Xcode project doesn't set `SWIFT_OPTIMIZATION_LEVEL`, so app Swift is built with `-O` even in Debug, and most locals read as optimized out. `SWIFT_OPTIMIZATION_LEVEL[config=Debug] = -Onone` in `App_Resources/iOS/build.xcconfig` fixes it. ObjC and pods are built with `-O0` already.
- **Apple's frameworks:** these ship without source, so their frames show disassembly.
- **The NativeScript runtime and other prebuilt frameworks:** the build output has their `.dSYM`s. Spotlight doesn't index the build folder, and the runtime's dSYM records paths on the CI machine. Two settings fix that:
  - `NS_DEVTOOLS_NATIVE_SYMBOLS=<dir>[:<dir>…]` loads every `.dSYM` under the given folders, for example `platforms/ios/build/Debug-iphonesimulator`. LLDB skips any whose UUID doesn't match.
  - `NS_DEVTOOLS_RUNTIME_SOURCES=<dir>` maps the CI checkout path (`/Users/runner/work/ios/ios`) onto a local copy of the runtime's sources. That copy must be at the commit the framework was built from, or lines will drift. The `@nativescript/ios` version names the CI run, and that run's head commit is the one to use.

  With both set, `tns::Interop::CallFunctionInternal`, `MetadataBuilder::CFunctionCallback`, `TimerState::RunIfEarliest` and the event-loop frames open as their `.mm`/`.cpp` source (checked with `scripts/smoke-lldb.mjs --js-to-native`).

Java frames get lines from each method's JDWP line table. A class maps to the file named by its package and its `SourceFile`; nested and anonymous classes, Kotlin file facades (`FooKt`) and lambdas share their file's `SourceFile`. For Kotlin classes that inline functions, the class's SMAP (`SourceDebugExtension`, which D8 keeps) maps the inlined lines, which lie past the end of the file, back to the inline function's file and line.

The Java target finds the app's sources in its NativeScript project:
- **Which project:** `NS_DEVTOOLS_PROJECT_DIR=<dir>[:<dir>…]`. Without it, the working directory is used if its `nativescript.config` has the app's `id`.
- **Where in the project:** in this order, so the file the user edits beats the copy the build makes:
  - `<appResourcesPath>/Android/src/main/{java,kotlin}`;
  - `node_modules/[@scope/]<plugin>/platforms/android`;
  - `platforms/android/app/src/main/{java,kotlin}`, which holds the runtime's classes and the generated bindings.
- **Extra roots:** `NS_DEVTOOLS_JAVA_SOURCES=<dir>[:<dir>…]`.

Every `.java` and `.kt` file under those roots is listed in Sources at attach, keyed by its `package` line, not its folder. Android framework classes are only opened for frames, from the SDK's `sources;android-<api>` package: the device's API level if installed, else the newest. That lookup hasn't been tried on a machine with the package installed.

`scripts/smoke-java-debug.mjs --user-sources --project <dir>` drives two demo classes that the scratch app (`org.nativescript.nsdevtoolsngapp`) has under `App_Resources/Android/src/main/java/com/example/nsdebug/`:
- `Greeter.java`, which has an anonymous class;
- `Counter.kt`, which has a class, a file facade and an inline function.

The script restarts the app, so the classes aren't loaded when the breakpoints are set.

## CPU profiles while LLDB is attached

V8's CPU profiler takes each sample by sending `SIGPROF` to the JS thread, up to 10,000 times a second at the 100 µs interval DevTools asks for. While debugserver is attached, Darwin hands every signal to the debugger, which stops the whole process. LLDB already passes `SIGPROF` without notifying, but debugserver has no `QPassSignals`, so it still stops and resumes the app for every sample, at about 1.8 ms each. The app then seems frozen until the recording ends.

So the LLDB target lets go of the app for the length of a recording. That covers a Performance recording (`Tracing.start`/`end`) and a JS Profiler recording (`Profiler.start`/`stop` on the page session).
- The proxy holds the app's `Profiler.start` until LLDB has detached, which takes about 150 ms.
- If LLDB has the app paused at a native stop, the detach waits until that stop is resumed. The profiler doesn't start before then; it couldn't sample a stopped app anyway.
- The native target stays in DevTools, but it can't pause, step or evaluate until the recording ends. Its breakpoints can still be set and removed, and nothing stops on them.
- Once the last recording ends, LLDB attaches again and sends every line and symbolic breakpoint back. That takes about 3 s, and the app is stopped meanwhile, as at any attach. The frontend re-enables the debugger and resets breakpoints on every target right after a Performance recording. Those commands wait until the attach is done.
- If native debugging is turned off during a recording, LLDB doesn't attach again. If it's turned on during a recording, LLDB attaches when the recording ends.
- The iOS runtime's `console` has no `profile()`. If a runtime adds it, the proxy detaches on `Profiler.consoleProfileStarted` and attaches again on `consoleProfileFinished`. The detach only starts once that event reaches the proxy, so the app crawls until then.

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
- Evaluating expressions, and breakpoint conditions.
- Pausing on exceptions.
- Breakpoints only bind to lines that have code. They don't move to the next line that does; on a blank line they stay pending.
- Each method gets one stop per line, at the line's first code index. A line that appears twice in a method, like a loop header, stops only at its first occurrence.
- A breakpoint in an inline Kotlin function binds where that function's own file inlines it. Copies inlined into classes of other files are not found; finding them would mean reading the SMAP of every class that loads.
- Native methods have no line table, so their frames show line 1.
- Stepping from the idle main thread only finishes once that thread runs Java again.
- Setting the project without an environment variable: the CLI could take a `--project` flag, or the NativeScript CLI could pass it.

**LLDB**
- Real breakpoint `locations`, plus `breakpointResolved`.
- Detach on every exit path. If the proxy quits hard while attached, the app is left stopped, and its JS inspector stays dead even after `SIGCONT`.
- Once, the JS inspector didn't answer again after a JS→native breakpoint; the cause is unknown.
- Physical devices: they would need `debugserver` through `devicectl`.
- Finding the runtime's sources without setup: fetch them for the installed `@nativescript/ios` version, and find the app's build folder from the project.
- Sources of frameworks loaded after attach (`dlopen`) aren't listed. Their breakpoints still bind once LLDB loads them, through DAP `breakpoint` events and `Debugger.breakpointResolved`, but that path hasn't been exercised.
- Breakpoint conditions, column breakpoints and `getPossibleBreakpoints` aren't implemented. A line breakpoint resolves to column 0 of the line LLDB picked.
- Naming the V8 frames in the native stack. Options: `_v8_internal_Print_StackTrace`, a perf map, or the GDB JIT interface.
