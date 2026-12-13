# Debugging Objective-C, Swift and Java through these DevTools

**Possible, but as a second debugger beside the JS one, not merged into it.** Java is the realistic first step; Objective-C and Swift come later, if ever.

## What exists

| | Java (Android) | ObjC / Swift (iOS) |
| --- | --- | --- |
| Debug protocol | JDWP. Every debuggable app has it: `adb jdwp` lists the pid, and `adb forward tcp:N jdwp:<pid>` connects to it. *Checked on the S20 FE with the debug test app.* | LLDB via `debugserver`. On simulators this is a local process; on devices it goes through `xcrun devicectl` / CoreDevice. LLDB speaks DAP through `lldb-dap`. *From memory, not tried here.* |
| Can it pause one thread? | Yes. JDWP suspends single threads (`ThreadReference.Suspend`), and breakpoints can suspend only their own thread. | In practice, no. debugserver on Darwin stops the whole process, and LLDB's non-stop mode is not available there. |
| Effect on the JS inspector | The JS thread is the main thread, so a Java breakpoint on it blocks JS. The inspector socket's own thread keeps running, but evaluate/pause can't run until Java resumes. | A native stop freezes everything, including the inspector's socket thread, so the JS DevTools session hangs until LLDB continues. |
| Exclusive? | Yes: only one JDWP client per process. Android Studio's debugger and ours can't attach at the same time. | Yes: one debugger per process, so not at the same time as Xcode. |

## Shapes it could take

1. **A separate "Java" target in the same window.** The proxy already plays the tab and auto-attaches the app as a page. It could also attach a second target, like workers appear, backed by a JDWP→CDP adapter in the proxy:
   - Sources lists the `.java`/`.kt` files from the app's sources;
   - breakpoints map to `Debugger.setBreakpointByUrl`;
   - `Debugger.paused` carries Java frames;
   - scopes and variables come from `StackFrame.GetValues` / `ObjectReference.GetValues`.

   The frontend already handles several targets with their own Sources and Scope. Expect weeks for a usable step/inspect experience; the protocol surface is large but well documented.
2. **The same for LLDB via DAP.** DAP maps onto CDP's Debugger domain much as JDWP does, but because the whole process freezes, the JS target would have to show "paused in native code" while LLDB holds the process. Higher cost, and less benefit than Xcode, which already does this well.
3. **No native debugger; native visibility inside the JS one.** Cheaper, and arguably what JS developers want most:
   - native objects in Scope/Console: the class and key properties of wrappers, as internal properties or custom object previews from the runtime;
   - the native backtrace on exceptions that cross the boundary;
   - native logs in the Console (in progress on a branch);
   - native objects in heap snapshots (in progress).
4. **One-click hand-off.** From the launcher, "Debug native": attach Android Studio or Xcode/LLDB to the same pid, and tell the user the JS session pauses while native is stopped.

## Recommendation

Do 3 and 4 now. Prototype 1 (Java over JDWP) only if users ask to step through Java plugin code without Android Studio. Skip 2: Xcode is the better tool for Objective-C and Swift, and a process-wide stop works against the JS session.
