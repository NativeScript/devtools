# Debugging Objective-C, Swift and Java through these DevTools

**It works: both platforms have a prototype that adds a native target next to the JS one in the same DevTools window.** On Android it is a Java target over JDWP. On the iOS simulator it is a native target over LLDB, using `lldb-dap`. Both are opt-in for now:
- `NS_DEVTOOLS_JAVA_DEBUG=1` turns on Java debugging;
- `NS_DEVTOOLS_NATIVE_DEBUG=1` turns on LLDB.

Separately, every JS pause already shows the native stack under the JS frames: Java frames on Android, native frames on iOS. That is always on.

## What exists

| | Java (Android) | ObjC / Swift (iOS simulator) |
| --- | --- | --- |
| Transport | JDWP, through `adb forward tcp:N jdwp:<pid>`. Any debuggable app has it. The client is `src/main/native-debug/jdwp.ts`. | `xcrun lldb-dap` over stdio, using the Debug Adapter Protocol (DAP), with attach by pid. The client is `src/main/native-debug/dap-client.ts`. |
| CDP adapter | `java-target.ts`, a `worker` target titled "Java (main)" | `lldb-target.ts`, a `worker` target titled "Native (LLDB)" |
| Checked on a device or simulator | Pause shows Java frames, with `this`, locals and fields. Step into, over and out work. Line breakpoints in app Java code hit. App sources are served from disk. After resume, the app and its JS keep working. (`scripts/smoke-java-debug.mjs`, S20 FE.) | Pause shows native frames. Locals come from source where it exists; otherwise the frame shows disassembly. Registers are shown. Symbolic breakpoints work, typed as `b <symbol>` in the native Console. After resume, the app and its JS keep working. Stops of up to 60 s were tried. (`scripts/smoke-lldb.mjs`, simulator.) |
| What pauses | Only the main thread. JDWP suspends single threads. | The whole process, because debugserver on Darwin has no non-stop mode. |
| JS while native is paused | Commands queue up and run after resume. JS shows nothing about it. | Same. |
| Exclusive | One JDWP client per process, so Android Studio's debugger can't attach at the same time. | One debugger per process, so Xcode can't attach at the same time. |

## Known gaps

**Both platforms**
- The JS target should show "paused in native". The plan:
  - send a synthetic `Debugger.paused` on the JS session;
  - answer JS commands locally while paused;
  - map a JS resume to a native resume.
- Re-attach after the app relaunches.
- Real breakpoint `locations`, plus `breakpointResolved`.
- One extra-target hook in `TabSession` instead of two.

**Java**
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
- Naming the V8 frames in the native stack. Options: `_v8_internal_Print_StackTrace`, a perf map, or the GDB JIT interface.
