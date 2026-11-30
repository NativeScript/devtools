# Follow-ups

Open items from the first iteration, roughly in priority order.

## Angular DevTools without app changes

Today the Angular tab needs a dev-only import in the app's `main.ts` (see the README). Two changes
would remove it:

1. **Expose the root view from `@nativescript/core`'s inspector module.**
   - `tns_modules/inspector_modules` is only loaded by the runtime in debug builds with the inspector
     on, and already has the right lookup: `getAppRootView()` in
     `packages/core/debugger/devtools-elements.common.ts`, which also handles Android through the
     activity callbacks.
   - Publishing it as `globalThis.__nsDevtoolsGetRootView` there makes it available exactly when
     debugging.
   - Why nothing else works today:
     - `DOM.resolveNode` is stubbed in `webinspector-dom.ts`, and a JS domain dispatcher can't mint
       V8 object ids anyway.
     - The runtime keeps registered dispatchers in a native map (`Domains` in
       `JsV8InspectorClient.mm`).
     - Bundling hides `@nativescript/core` from `require`.
2. **Inject the backend from the Angular panel.**
   - On each page attach, if the app has `ng` (dev mode) and no `__nsNgDevtoolsReceive`, the panel
     fetches the backend bundle from the shell and runs it with `Runtime.evaluate`. Loading it into a
     running app this way already works when the root-view accessor exists.
   - Keep the manual import as the fallback for older `@nativescript/core`.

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
  It's a draft until the Android half, implemented to the same contract, has been run.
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

## Shell and frontend

- **Distribution:**
  - release (`is_official_build`) frontend build instead of the 472 MB debug build;
  - vendor or download the two builds;
  - package the Electron app.
- **Repos:** decide where the devtools-frontend fork (`ns/main`) and the angular/angular fork
  (`ns-devtools`) live, and push them; both exist only as local commits.
- **CLI hook:** have `ns run`/`ns debug` tell the shell which app to open instead of relying on
  discovery. The hook could also make the app wait for the debugger on launch, which closes the
  early-startup gap after restarts.
- **Android:** connect is implemented but untested end to end.
- **iOS physical devices:** usbmux tunnelling.
- **Electron/Node `ERR_OUT_OF_RANGE` from `TCP.onStreamRead`** during teardown. The main process now
  logs it instead of showing a blocking error box; it's worth reporting upstream with a repro.
