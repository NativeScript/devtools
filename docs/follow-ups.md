# Follow-ups

Open items from the first iteration, roughly in priority order.

## Original plan for this repo

From the 2021 placeholder README:
- publish the Electron app as `@nativescript/devtools`;
- phase 2: CSS edits from the DevTools UI, following Teodor's CSS exploration.

## Node references

- **Answer `DOM.resolveNode` in the runtimes** (`V8InspectorSession::wrapObject`), so it also works
  in stock Chrome DevTools. Today only our proxy answers it, from core's `__inspector.getViewById`.

## Angular DevTools gaps

- **Highlighting, inspect mode, view source and signal breakpoints** are dropped at the bus or only
  logged. Highlighting can reuse whatever layout inspection ends up drawing on the device.
- **Environment injectors show no providers.** Angular only installs its injector profiler when
  `window` exists at bootstrap. Options:
  - set `window` briefly around bootstrap; risky, because libraries sniff `typeof window`;
  - accept the gap.
- **Element-injector providers can fail after a GC.** The backend's `idToInjector` keeps only
  `WeakRef`s. This needs an upstream backend change (strong refs, or re-resolve by element).
- **Control-flow blocks** (`@for`/`@defer`) are not in the tree; the walker doesn't use
  `ɵgetControlFlowBlocks`.
- **Upstream the small Angular DevTools edits** on the `ns-devtools` branch:
  - the null guard in `directive-forest/index.ts`;
  - relative asset paths in `angie` and `icon`.
- **Bundled `@angular/core` copy.** The backend bundle has its own copy (459 KB minified), loaded
  before the app's. Check that an externalized build against the app's Angular works.

## Layout inspection

- **Get NativeScript/NativeScript#11689 merged** (highlight, tap-to-inspect, box model, hit testing).
  Run on an iOS simulator and an Android 13 device. Still a draft.
- **Input forwarding:** clicks, scrolls and keys from the screencast (`Input.*`) to the app.
- **Coverage:** other windows (likely the keyboard) aren't captured or hit-tested, and content in
  modals doesn't resolve to a node.
- **No disconnect signal reaches JS.** A DevTools disconnect during inspect mode leaves device
  touches swallowed until the next `Overlay.enable` or pick, and an idle cast keeps polling until a
  frame goes unacked.
- **Host-side screencast for real devices.**
  - Android, emulators and phones alike: stream via scrcpy's server over adb (H.264, about 60 fps,
    with input control). The tab session already serves `Page.screencast*` from any provider that
    implements `startScreencast`.
  - Physical iPhones: QuickTime-style USB capture through CoreMediaIO
    (`kCMIOHardwarePropertyAllowScreenCaptureDevices`, then the device as an `AVCaptureDevice`).
    This needs physical-iPhone support in the shell first (a usbmux tunnel to the inspector), and
    probably a one-time Camera permission.
- **sim-capture limits:**
  - Rotation: the framebuffer stays portrait, so landscape apps stream sideways. Fix with an
    orientation field or upright frames, via CoreDevice display state.
  - It's verified only on Xcode 26.3, being private CoreSimulator API.
  - It searches only the default device set.
- **Smoother screencast:** decode H.264 into a `<video>` in the fork instead of painting JPEG frames
  on a canvas.

## Runtime

- **Get NativeScript/ios#612 merged.** It fixes the crash on a `debugger` hit inside
  `Runtime.evaluate`.
- **`WorkerInspectorClient`** likely has a related session-reset problem in `DrainIncoming`.
- **Check the Android runtime** for the same pause-inside-dispatch problem.
- **Android re-dispatches events as commands.** `inspectorSendEventCallback` sends the event and then
  also calls `dispatchMessage` with it, so each one costs a "Message must have integer 'id' property"
  error in DevTools.

## Webpack

- **Prerelease core loses the inspector modules on Android.** `shouldIncludeInspectorModules` checks
  core against `>=8.7.0` without `includePrerelease`, so any `@next` core has no Elements or Network
  on Android.

## Shell and frontend

- **Distribution:** package the Electron app. The frontend is a pinned release of
  NativeScript/devtools-frontend (`frontend.json`).
- **Angular DevTools source:** the build vendored in the frontend fork comes from an
  angular/angular fork (`ns-devtools`) that exists only as local commits. Push it somewhere public,
  or propose its CDP transport upstream as a generic shell.
- **CLI hook:** have `ns run`/`ns debug` tell the shell which app to open instead of relying on
  discovery. The hook could also make the app wait for the debugger on launch, which closes the
  early-startup gap after restarts.
- **iOS physical devices:** usbmux tunnelling.
- **Electron/Node `ERR_OUT_OF_RANGE` from `TCP.onStreamRead`** during teardown. The main process now
  logs it instead of showing a blocking error box; it's worth reporting upstream with a repro.

## App settings (Application > Local storage)

- **iOS is untested on a device or simulator.** BOOLs keep their type through an `NSJSONSerialization`
  round trip of each value, because the runtime marshals every NSNumber to a JS number; values JSON
  can't carry (NSData, NSDate, arrays of those) are shown by `description` and saved back as strings
  if edited. Live updates rely on `NSUserDefaultsDidChangeNotification`.
- **Android numbers follow core's encoding** (doubles as raw long bits), so a `long` written by
  non-core code shows as a garbled double. `int`/`float`/string-set values are shown, and edits keep
  `int`/`float`; string sets are saved back as strings.
- **Only core's stores:** `prefs.db` and the app's NSUserDefaults domain. Other SharedPreferences
  files (e.g. a plugin's) could be listed as further storage keys.
