# Developing NativeScript DevTools

How the shell works, and how to run, test and release it. To use it, see the [README](../README.md).
The release steps are in [RELEASING.md](../RELEASING.md).

A standalone Chrome DevTools shell for NativeScript apps. It lists the debuggable apps running on
booted iOS simulators and adb-connected Android devices, and opens a DevTools window connected to
the one you pick. You can also paste a connection URL.

The DevTools window runs a NativeScript build of the DevTools frontend: Elements, Console, Sources,
Angular, Network, Performance, Memory and Native Leaks, without the browser-only panels. The Angular tab hosts
the official Angular DevTools. The Application tab shows only Local storage, where the app's
`ApplicationSettings` can be viewed and edited: the proxy serves NSUserDefaults (iOS, the app's own
domain) or the `prefs.db` SharedPreferences (Android) over the DOMStorage domain.

## Installing

```sh
npx @nativescript/devtools                # or `npm i -g @nativescript/devtools`, then `nativescript-devtools`
```

The npm package runs in browser mode (below): a Node process (Node ≥ 20.11) that opens DevTools
in a Chromium-based browser you already have. It contains the DevTools frontend release pinned in
`frontend.json` and the sim-capture helper for iOS simulator screencasts. It runs no install
scripts and downloads nothing at first launch.

It does not install Electron. `nativescript-devtools --electron` runs the Electron app (the
same UI, with windows of its own) on an Electron you install yourself, in the major version the
frontend is built for (`peerDependencies` in `package.json`):

```sh
npm i -g electron@45 && nativescript-devtools --electron
npx -p electron@45 -p @nativescript/devtools nativescript-devtools --electron
```

It looks for Electron next to the package, then in the current directory's project, then in the
global npm root (`npm root -g`), and warns when the version is outside that range. Only `--port`
applies to it.

## Running from a checkout

```sh
npm install
npm run dev        # electron-vite with HMR for the launcher UI
npm run build && npm start
```

### Without Electron (browser mode)

Like React Native's debugger, the shell can also run as a plain Node process that reuses a
Chromium-based browser you already have:

```sh
npm install && npm run build          # builds the launcher UI into out/renderer
node bin/nativescript-devtools.mjs    # or `npm run start:browser`, or `npm link` then `nativescript-devtools`
```

It starts the same proxy and target discovery, serves the launcher at
`http://127.0.0.1:9339/launcher/` (`/` redirects there), and opens it and every DevTools window as
a Chromium app window (`--app=…/frontend/ns_app.html?ws=…`). The browser runs on a profile of its
own (`~/Library/Application Support/nativescript-devtools/browser-profile` on macOS,
`$XDG_CONFIG_HOME/nativescript-devtools` on Linux, `%LOCALAPPDATA%\nativescript-devtools` on
Windows), so it never touches your own profile. Stopping the CLI (Ctrl+C) quits that browser
instance.

| Option | |
|---|---|
| `--port <n>` | proxy and launcher port (default 9339, or `NS_DEVTOOLS_PORT`; a free port if busy) |
| `--no-open` | don't open the launcher window |
| `--inspect <id>` | open DevTools for a target as soon as it is listed: an id from `/json/list`, or an app id when it runs on one device only |
| `--browser <path>` | browser executable (or `NS_DEVTOOLS_BROWSER`) |
| `--no-native-logs` | no native log in the Console (sets `NS_DEVTOOLS_NATIVE_LOGS=0`, see [Native logs](#native-logs)) |
| `--electron` | run the Electron app instead, on an Electron you installed (see [Installing](#installing)); only `--port` and `--no-native-logs` apply |

The CLI uses your default browser when it is Chromium-based: Chrome, Chrome Canary, Chromium,
Edge, Brave or Vivaldi. It reads the default from LaunchServices on macOS, from the `https`
`UserChoice` on Windows, and from `xdg-settings` on Linux. Otherwise (Safari or Firefox, for
instance) it uses the first of those it finds installed:
- macOS: the app bundles in `/Applications` or `~/Applications`;
- Windows: the usual install folders;
- Linux: `google-chrome`, `chromium`, `microsoft-edge`, `brave-browser` and so on, on `PATH`.

Without one, the CLI prints the URLs and the launcher opens DevTools in a normal tab of whatever
browser it runs in; use a Chromium-based one.

The launcher talks to the shell over `/api/` (`GET /api/targets`, `POST /api/targets/open`,
`POST /api/manual`) instead of Electron IPC; it polls for target changes every 2 s. POSTs are only
accepted from the proxy's own origin (or from clients that send no `Origin`, such as `curl`).

What the Electron app still does that browser mode doesn't:
- **Focusing a target's window.** Inspecting an app again focuses its Electron window. Browser
  mode can't find its windows again, so it refuses with "DevTools is already open" while one is
  connected.
- **Window titles.** Electron windows are titled `<app> — <device>`; browser windows show the
  frontend's own title.
- **Bundled-frontend fallback.** Without the NativeScript frontend build, Electron falls back to
  its bundled `devtools://` frontend. Browser mode can't open `devtools://` URLs and asks for the
  build instead (`chrome://inspect` still works against `/json/list`).
- **Single instance.** Electron refuses a second copy; a second CLI simply takes another port.
- **Browser version.** The frontend fork tracks Electron's Chromium; a much newer or older
  installed Chrome can differ in behavior.

In a checkout, `bin/nativescript-devtools.mjs` runs the TypeScript sources in `src/` through Node's
type stripping (Node ≥ 22.18), so CLI changes need no build. The npm package has no `src/`, and
the same script runs the compiled CLI in `out/cli` instead: Node refuses to strip types under
`node_modules`.

Checks:

```sh
npm test           # unit tests (node:test, runs the TS sources directly)
npm run typecheck
npm run smoke:ios -- --udid <booted simulator udid> --bundle <installed debug app id>
```

The smoke test drives the real Electron app with Playwright. It writes screenshots and a CDP log
to `smoke-output/`. In order, it:
- relaunches the app on the simulator and inspects it from the list;
- evaluates in the Console and checks `console.log` and pause/resume;
- kills and relaunches the app, then reconnects;
- connects manually to the raw iOS socket and to a Node inspector over WebSocket.

`node scripts/smoke-android.mjs --serial <adb serial> --app <package>` covers the same ground on an
Android device, plus node references and highlight/inspect on the device.

`node scripts/smoke-storage.mjs --serial <adb serial> --app <package>` checks the Application
panel's local storage on Android: app-side writes show up live, frontend edits reach the app with
their types kept, and the area is back after a restart.

`npm run smoke:angular -- --udid <sim> --ng-bundle <Angular app id> --plain-bundle <non-Angular app id>`
is the Angular DevTools acceptance test. It checks that the Angular tab shows the component tree
and properties, recovers after an app restart, and reports "not detected" for a non-Angular app.
Pass `--serial <adb serial>` instead of `--udid` for Android.

### Frontend builds

The DevTools frontend comes from [NativeScript/devtools-frontend](https://github.com/NativeScript/devtools-frontend),
a fork of Chrome's DevTools frontend that follows a Chromium release branch (`chromium/8078`,
matching Electron's Chromium 156) and carries the NativeScript entrypoint and panels, including a
prebuilt Angular DevTools.

`frontend.json` pins one of its GitHub releases by tag and SHA-256. `npm run dev`, `npm run build`
and `npm start` first run `scripts/fetch-frontend.mjs`, which downloads that release into
`vendor/devtools-frontend` (gitignored) when it isn't there yet and checks its checksum. Nothing
runs at install time. `npm run fetch-frontend` downloads it again.

To work on the frontend itself, build the fork (a gclient checkout, with depot_tools on `PATH`) and
point the shell at the build, either with `NS_DEVTOOLS_FRONTEND_PATH` or by symlinking it into
`vendor/` with `npm run link-builds` (default `../ns-devtools-frontend/devtools-frontend`, or
`--frontend <dir>`). The fetch script leaves a symlinked `vendor/devtools-frontend` alone.

```sh
cd ../ns-devtools-frontend/devtools-frontend   # gclient checkout of NativeScript/devtools-frontend
gn gen out/Default && autoninja -C out/Default  # output: out/Default/gen/front_end
```

To release a new frontend, push a `release-<chromium branch>.<n>` tag to the fork. Its workflow
publishes the build, and `frontend.json` gets the new tag and the SHA-256 from the release's
`devtools-frontend.tar.gz.sha256`. The fork's README describes syncing with upstream and where the
Angular DevTools build comes from.

`NS_DEVTOOLS_LOG_CDP=1` logs every CDP method crossing the proxy. `NS_DEVTOOLS_PORT` sets the
proxy port (default 9339; a random port if that one is busy).

### The npm package

`npm pack` and `npm publish` first run `npm run package` (`prepack`, which npm runs only when
packing, never on install). `scripts/build-package.mjs`:
- downloads the pinned frontend into `vendor/devtools-frontend` again and checks its SHA-256. It
  stops if that path links to a local build (`npm pack` would leave it out), so package from a
  fresh clone or a `git worktree`;
- builds the Electron app and the launcher (`electron-vite build`), and the CLI as one ES module
  in `out/cli` (`vite.cli.config.ts`), with `ws` as its only dependency;
- puts a universal (arm64 and x86_64) sim-capture into `out/native/sim-capture`. With a
  `sim-capture.json` pin, on any platform, `scripts/fetch-sim-capture.mjs` downloads that release
  and checks its SHA-256. Without a pin it builds sim-capture from source on macOS, and elsewhere
  leaves it out with a warning, so simulators get no screencast.

`sim-capture.json` pins a release of this repository by tag and SHA-256, like `frontend.json`. The
download uses `GH_TOKEN` or `GITHUB_TOKEN` if set, else a logged-in `gh`, else no credentials. `NS_DEVTOOLS_SIM_CAPTURE_ARCHIVE=<file>` uses a `sim-capture.tar.gz` you already
have instead of downloading it, still checking its SHA-256.

To release sim-capture, push a `sim-capture-v<n>` tag (the next number after the last one) on the
commit to build:

```sh
git tag sim-capture-v1 && git push origin sim-capture-v1
```

`.github/workflows/sim-capture-release.yml` builds it for arm64 and x86_64 on macOS, checks both
architectures are there, and publishes `sim-capture.tar.gz` and `sim-capture.tar.gz.sha256` as
that tag's release, with the macOS, Xcode and Swift versions in its notes. Then set
`sim-capture.json` to the new tag and the SHA-256 from the release's `sim-capture.tar.gz.sha256`,
and commit it. This workflow is the only one that runs on macOS, so macOS runner minutes are spent
only when sim-capture changes.

`npm run smoke:package -- <tarball>` installs a packed tarball into a temporary project and checks
it:
- no Electron and no install scripts in the install;
- sim-capture, when the package has it, is an executable universal Mach-O binary. Packed on macOS
  or with a `sim-capture.json` pin, the package must have it;
- the CLI serves the launcher, `/json/list` and the bundled frontend, and stops on Ctrl+C;
- `--electron` without Electron exits with the install commands.

`--electron-from <dir>` also runs `--electron` from a directory whose `node_modules` has Electron,
and checks that it uses the bundled frontend and quits on Ctrl+C.

CI (`.github/workflows/ci.yml`) runs on pushes to `main` and on pull requests, on Linux. It runs
the typecheck and tests, packs (with the pinned sim-capture release, read with the workflow's
`GITHUB_TOKEN`), and smoke-tests the tarball on Node 24 and on Node 20.11, the oldest in
`engines`. The tarball is kept as the run's `npm-package` artifact.

### Releasing

1. Add a `## <version> (<date>)` section to `CHANGELOG.md`. It becomes the GitHub release's notes.
2. Run `npm version <version> --no-git-tag-version`, and commit both to `main`.
3. Tag that commit and push the tag:

```sh
git tag -a v1.0.0 -m v1.0.0 && git push origin v1.0.0
```

`.github/workflows/secure_nx_release.yml` checks that the tag matches `package.json`, repeats CI's
checks on Node 24, publishes the tarball to npm through trusted publishing (OIDC, so there is no npm
token) and creates the GitHub release. Versions with a prerelease part, such as `1.1.0-beta.0`, go to
the `next` dist-tag. npm's trusted publisher settings name that workflow file, so renaming it breaks
publishing.

## How it works

```
launcher window ──IPC (Electron) or /api/ (browser mode)──▶ main process / CLI
                         ├─ TargetRegistry ◀─ providers: iOS simulator · Android · manual
                         └─ proxy  http://127.0.0.1:9339
                              /json/list            Chrome-compatible discovery
                              /tab/<target>         what our DevTools windows use (survives app restarts)
                              /inspector/<target>   plain CDP passthrough, for other clients
DevTools window (devtools://devtools/bundled/devtools_app.html?ws=127.0.0.1:9339/tab/<target>&targetType=tab)
```

Every DevTools window talks to the app through the proxy in the main process, never directly.
That gives us one place to add transports, reconnect handling, and future CDP interception.

### App restarts

A restart, such as the CLI relaunching the app after a change, needs no reconnect click and no
window reload:
- DevTools windows run with `targetType=tab`. The proxy plays the tab, and attaches the app to it
  as a page target over a flattened `Target` session (`src/main/proxy/tab-session.ts`).
- When the app's connection drops, the proxy:
  - fails the requests still in flight;
  - sends `Target.detachedFromTarget`;
  - keeps retrying the target until the app is back;
  - attaches the new process as a fresh page target.
- DevTools handles this like a cross-process navigation in Chrome. The window stays open,
  breakpoints are re-applied to the new process, and the Console clears unless *Preserve log* is on.

### iOS simulator

- **Discovery** lists `UIKitApplication:*` jobs per booted simulator (`simctl spawn … launchctl list`).
  - Simulator apps are host processes, so it keeps the ones whose bundle contains
    `Frameworks/NativeScript.framework`.
  - It reads their listening ports with `lsof`.
  - Discovery is passive: the runtime accepts only one inspector client, so a probe connection
    would disconnect an existing debug session.
- **Connect** posts `<bundleId>:NativeScript.Debug.AttachRequest` inside the simulator (`notifyutil -p`).
  The runtime then opens its inspector server on the first free port from 18183, and the proxy
  waits for that port to appear.
- **Wire format:** the runtime speaks raw TCP, not WebSocket. Each message is a big-endian uint32
  byte length followed by UTF-16LE text (`src/main/proxy/ios-socket.ts`).
- **Restarts:** targets are keyed by simulator and bundle id, not by port, so the proxy finds the
  new process after a restart and posts a fresh `AttachRequest`.

### Android

- Debug builds serve CDP over a WebSocket on the abstract socket `<appId>-inspectorServer` from
  launch onwards.
- **Discovery** reads `/proc/net/unix` over `adb shell`.
- **Connect** reuses or creates an `adb forward tcp:0 localabstract:<appId>-inspectorServer`.
  Forwards we create are removed on quit.
- **Finding adb:** `adb` is resolved from `ANDROID_HOME`, `ANDROID_SDK_ROOT` or the default SDK
  location before `PATH`, because apps launched from the GUI don't inherit the shell's `PATH`.

### Java debugging (prototype, Android)

With native debugging on (`NS_DEVTOOLS_NATIVE_DEBUG=1`), an Android window gets a second debugger target, **Java (main)**,
next to the JavaScript one. It shows up in Sources' Threads pane. The proxy forwards
`jdwp:<pid>` with adb, speaks JDWP itself (`src/main/native-debug/jdwp.ts`), and translates
between it and CDP (`java-target.ts`). TabSession only routes the extra session's commands to it.

- **Pause, resume and steps** suspend and resume the main thread. Call frames are `Class.method`
  with lines from the class's LineTable. The Local scope lists locals from the VariableTable and
  `this` with its fields. Arrays and objects expand.
- **Sources:** the app's classes (`com.tns.*`, `org.nativescript.*`, the app id's package) are
  announced up front as `java://<package path>/<SourceFile>`, and other classes when a frame
  first shows them. Their content comes from the files under `NS_DEVTOOLS_JAVA_SOURCES`
  (path-delimited roots, matched by package path), or `~/Library/Android/sdk/sources`; otherwise
  it is a placeholder.
- **Line breakpoints** work on announced classes. Classes loaded later need `CLASS_PREPARE`
  events, which aren't requested yet.
- **The JS target while Java is paused:** NativeScript runs JS on the main thread, and the
  inspector socket thread posts each CDP message to the main looper. While Java holds the main
  thread, JS commands wait in that queue. Evaluations get no answer, and they complete in order
  on resume. The JS thread isn't shown as paused; it just doesn't answer.
- **Idle main thread:** a paused idle app is in `MessageQueue.nativePollOnce`, and a step from
  there completes only once the thread runs Java again. A message posted to the main looper does
  that (a step over then stopped in `Looper.loop`). Input callbacks run inside the poll: after a
  key event, a step into stopped in them, and a step over or out didn't complete.
- Only one JDWP client can attach to a process at a time, so Android Studio's debugger must be
  detached. Closing the window disposes the JDWP connection. ART also resumes the suspended threads
  if the socket just drops.
- Java expressions in the Console and Watch aren't evaluated.

### Manual connections

These input forms are accepted:
- `ws://` and `wss://` URLs;
- DevTools URLs carrying `ws=` or `wss=`;
- `host:port`, which resolves through the host's `/json/list` when it has one;
- raw NativeScript iOS sockets (`host:port` with the *NativeScript iOS socket* type).

### Performance panel

The Performance panel records through `Tracing` on the tab target, and V8 has no tracing agent.
The proxy answers `Tracing.start`/`end` itself by recording a V8 CPU profile on the app. The fork
loads a recording that is only a CPU profile the way it loads an imported `.cpuprofile`, so the
result is a JavaScript flame chart.

### Native logs

The Console also shows the app process's native log as `Log` entries (source `other`), next to its
JS console output. The proxy answers `Log.enable` itself and, for the page session that sent it,
follows:

- **Android:** `adb logcat --pid=<pid> -T 150 -v epoch`, so the process's last 150 lines, then live.
  Lines tagged `JS` are left out, since that is where the runtime writes `console.*`, as are the
  inspector's own (`V8Inspector`, `{N}.v8-inspector`).
- **iOS simulator:** `log stream --style ndjson --level info --process <pid>` in the simulator,
  live only. Lines without a subsystem that start with `CONSOLE <LEVEL>` are left out, for the same reason.
  `NS_DEVTOOLS_NATIVE_LOG_LEVEL` sets the level: `debug` adds debug lines (shown as verbose),
  `default` keeps only Default, Error and Fault.

The stream follows the process: an app restart re-attaches the page, and the new session's
`Log.enable` starts a stream for the new pid. Lines are capped at 4000 characters and 200 per
second, with an info line saying how many were dropped.

The Console's **Show native logs** setting (`ns-native-logs`, registered by the fork's `ns_app`
entrypoint, on by default) is sent on connect and on every change as
`NativeScript.setNativeLogs({enabled})` on the tab target. The proxy answers it itself and starts
or stops the `logcat` or `log stream` process; it holds for the window's lifetime, across app
restarts. Frontends that never send it get native logs. Shells that don't know it answer with an
error, which the frontend ignores. Turning it back on starts a new stream, so on Android logcat
replays the last 150 lines again.

`NS_DEVTOOLS_NATIVE_LOGS=0`, or `--no-native-logs` on the CLI (passed on to `--electron`), turns
native logs off for the whole process. The setting then has no effect: `setNativeLogs` still
succeeds, but no stream starts, and the checkbox doesn't show that.

### Angular DevTools

- **In the app:** the Angular DevTools backend, built for NativeScript.
  - It finds the app's windows, their root views and the modals over them through `nscore`, the
    dev-mode global `@nativescript/core` publishes (NativeScript/NativeScript#11778).
  - The component tree comes from `ng.getComponentForest()`, which `@nativescript/angular`
    publishes in development mode (NativeScript/angular#208). With versions that lack it, the
    backend walks the view tree itself through Angular's `ng` debug API.
  - It sends messages through a CDP binding (`__nsNgDevtoolsSend`) and receives them on
    `globalThis.__nsNgDevtoolsReceive`.
- **In DevTools:** the frontend's Angular panel shows the Angular DevTools UI, which ships with
  the frontend in `third_party/angular-devtools`, in an iframe and relays between it and the app.
  - Each time an app process attaches, it adds the binding. If the app is in Angular dev mode,
    publishes `nscore` and has no backend yet, the panel injects the backend with
    `Runtime.evaluate`. The app needs no code of its own.
  - Only then does it (re)load the UI, so an app restart gets a fresh UI.

### Node references

The app's `DOM` domain is JavaScript, so it can't mint V8 object ids. The proxy answers
`DOM.resolveNode` by evaluating core's `__inspector.getViewById`, which makes *Store as global
variable* and friends work. Core handles `$0` itself.

### Layout inspection

The DevTools window shows the app live next to the panels (Chrome's screencast).
- Hovering a node in Elements highlights the view both in the screencast and on the device.
- In inspect mode, clicking in the screencast or tapping the device selects the view under it.

**Screencast.** The app renders nothing for the screencast. The proxy answers `Page.startScreencast`
itself from a host-side capture:
- On iOS simulators, `native/sim-capture` reads the simulator's framebuffer through
  CoreSimulator. Build it with `npm run build:native`; the npm package ships a universal build
  (see [The npm package](#the-npm-package)).
- It sends frames only when the screen changes, needs no Screen Recording permission, and works
  without the Simulator window open.
- With the UI changing every 50 ms it streams about 20 fps, at about 2% CPU for the app and about 2%
  for the helper.
- The frames are the real device screen, so they include the device-drawn highlight. DevTools only
  adds the element title on top.

**Highlight and inspect** need `@nativescript/core` with the debugger's layout support: an
`Overlay` domain, plus `DOM.getBoxModel`/`getNodeForLocation`. That is NativeScript/NativeScript#11689,
in 9.2 (9.2.0-next.19 and later).

`node scripts/smoke-layout.mjs --udid <sim> --bundle <app id> --node-id <view id>` checks it. It
writes `READY-FOR-TAP` and waits for a tap on the device for the tap-to-inspect step; pass
`--skip-device-tap` to skip that step.

### Native memory

Debug runtimes put native objects in heap snapshots: `ObjC <class>` and `Java <class>` nodes, plus
the runtime's cross-heap edges (`ns:retain`, `ns:state`, …). Before it forwards
`HeapProfiler.takeHeapSnapshot`, the proxy evaluates `require("ns:runtime").prepareHeapSnapshot()`.
In runtimes that have it, this arms the snapshot to also carry how native objects reference each
other, their sizes, and which of them something outside the graph owns. Older runtimes get a
plain snapshot.

The **Native Leaks** panel runs the runtime's leak probe. It lists live wrappers per class, with
changes since a baseline (set a baseline, repeat a journey, refresh). It also runs
`findLeakCycles()` and shows the JS ↔ native cycles it finds. The probe ships in debug builds
only.

`node scripts/smoke-memory.mjs (--udid <sim> | --serial <adb serial>) --bundle <app id>` checks
the snapshot and the panel.

## Known gaps

- **Source maps on iOS need `@nativescript/ios` ≥ 9.1.0.** From 9.1.0 the runtime rewrites each
  `sourceMapURL` to `nsruntime://…` and serves the map over `Network.loadNetworkResource`, which
  passes through the proxy untouched. Older runtimes report a relative `file:` URL the frontend
  can't fetch.
- **Early startup.** After a restart the proxy attaches once the new process is up. Code that runs
  before that (e.g. top-level code in `app.ts`) can't hit breakpoints yet. The runtime's
  `WaitForDebugger` notification is the hook for this.
- **Console `debugger` crashes the iOS app.** A pause inside a `Runtime.evaluate` dispatch crashes
  the app on `@nativescript/ios` up to 9.1.2-next.2026-11-26. NativeScript/ios#612 fixes it
  in 9.2.
- **Backgrounded iOS apps are suspended,** so their inspector goes silent until the app is in the
  foreground again. Two apps on one simulator take turns.
- **Angular DevTools on NativeScript:**
  - Highlighting, inspect mode and view-source are not wired up.
  - The DI tab has no environment-injector providers, because Angular only installs its injector
    profiler when `window` exists at bootstrap.
  - Element-injector providers can fail after a GC; the backend keeps only weak references to
    them.
- **Native log lines at a crash can be lost.** The stream stops when the app's inspector
  disconnects, which races the last lines a crashing process writes, and `--pid` misses what
  `crash_dump`/`DEBUG` writes for it from other processes.
- **Unverified paths:**
  - discovery from Chrome's `chrome://inspect`;
  - Android connect.

## Roadmap

- **NativeScript frontend entrypoint.** Today we load Electron's bundled frontend. The next step is
  our own frontend build, like React Native's `rn_fusebox` entrypoint in
  [react-native-devtools-frontend](https://github.com/facebook/react-native-devtools-frontend).
  It would hide panels that make no sense for NativeScript (Lighthouse, Security, Recorder, …),
  carry NativeScript branding, and add custom panels. Window URLs come only from
  `src/main/frontend.ts`, so the swap is contained.
- **CLI hook.** Have `ns run` / `ns debug` tell the shell which app to open, rather than relying on
  discovery.
- **Angular DevTools.** Two candidate approaches:
  - Follow React Native's React DevTools panels: a vendored DevTools UI bridged to the app over
    `Runtime.addBinding` / `Runtime.evaluate`.
  - Host [Pangular Inspector](https://pangular-inspector.dev/getting-started/nativescript), which
    already supports NativeScript through an in-app overlay that reports to a local server over a
    WebSocket.
- iOS physical devices (usbmux tunnelling).
- Signed desktop builds (electron-builder).
