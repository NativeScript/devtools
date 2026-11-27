# NativeScript DevTools

A standalone Chrome DevTools shell for NativeScript apps. It lists the debuggable apps running on
booted iOS simulators and adb-connected Android devices, and opens a DevTools window connected to
the one you pick. You can also paste a connection URL.

## Running

```sh
npm install
npm run dev        # electron-vite with HMR for the launcher UI
npm run build && npm start
```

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

`NS_DEVTOOLS_LOG_CDP=1` logs every CDP method crossing the proxy. `NS_DEVTOOLS_PORT` sets the
proxy port (default 9339; a random port if that one is busy).

## How it works

```
launcher window ──IPC──▶ main process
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

### Android (implemented, not yet tested)

- Debug builds serve CDP over a WebSocket on the abstract socket `<appId>-inspectorServer` from
  launch onwards.
- **Discovery** reads `/proc/net/unix` over `adb shell`.
- **Connect** reuses or creates an `adb forward tcp:0 localabstract:<appId>-inspectorServer`.
  Forwards we create are removed on quit.
- **Finding adb:** `adb` is resolved from `ANDROID_HOME`, `ANDROID_SDK_ROOT` or the default SDK
  location before `PATH`, because apps launched from the GUI don't inherit the shell's `PATH`.

### Manual connections

These input forms are accepted:
- `ws://` and `wss://` URLs;
- DevTools URLs carrying `ws=` or `wss=`;
- `host:port`, which resolves through the host's `/json/list` when it has one;
- raw NativeScript iOS sockets (`host:port` with the *NativeScript iOS socket* type).

## Known gaps

- **Source maps on iOS need `@nativescript/ios` ≥ 9.1.0.** From 9.1.0 the runtime rewrites each
  `sourceMapURL` to `nsruntime://…` and serves the map over `Network.loadNetworkResource`, which
  passes through the proxy untouched. Older runtimes report a relative `file:` URL the frontend
  can't fetch.
- **Early startup.** After a restart the proxy attaches once the new process is up. Code that runs
  before that (e.g. top-level code in `app.ts`) can't hit breakpoints yet. The runtime's
  `WaitForDebugger` notification is the hook for this.
- **Resume after a console `debugger`.** A `debugger` statement typed in the Console (i.e. inside
  `Runtime.evaluate`) pauses the iOS runtime, which then never processes `Debugger.resume`.
  Breakpoints and `debugger` in app code resume normally. This looks like a runtime issue; it
  reproduces on `@nativescript/ios` 9.1.2-next.2026-11-26.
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
- Packaging and signed releases (electron-builder).
