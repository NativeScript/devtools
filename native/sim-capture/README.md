# sim-capture

Streams an iOS Simulator's main display as JPEG frames read straight from its framebuffer
IOSurface through Apple's private CoreSimulator framework (the approach idb uses). It needs no
Screen Recording permission and no Simulator.app window.

```sh
npm run build:native            # = swift build -c release --package-path native/sim-capture
native/sim-capture/.build/release/sim-capture --udid <UDID> [--fps 30] [--max-width N] [--max-height N] [--quality 0.7]
```

| Option | Default | Meaning |
| --- | --- | --- |
| `--udid` | required | A booted simulator in the default device set. |
| `--fps` | 30 | Upper bound on frames per second, in (0, 120]. |
| `--max-width`, `--max-height` | none | Downscale, keeping aspect ratio, to fit. Never upscales. |
| `--quality` | 0.7 | JPEG quality, 0.0–1.0. |
| `--encoder` | `vt` | `vt` (VideoToolbox hardware JPEG) or `imageio` (software). |
| `--verbose` | off | Per-second capture stats and lifecycle messages on stderr. |

The developer directory comes from `DEVELOPER_DIR`, else `xcode-select -p`.

## Lifecycle

- Runs until **stdin reaches EOF**, SIGTERM/SIGINT, or stdout closes; each exits 0. Keep stdin
  open as a pipe. With `</dev/null` it exits immediately.
- On shutdown, a record already being written is finished (up to 1 s) so the reader never sees a
  truncated record.
- Errors go to stderr as `sim-capture: <message>`. Exit codes:

| Code | Meaning |
| --- | --- |
| 0 | Clean shutdown |
| 2 | Malformed UDID, or no such simulator |
| 3 | Simulator not booted |
| 4 | Framebuffer unavailable: CoreSimulator missing, a private selector missing, or no surface within 10 s |
| 5 | Simulator left the Booted state while streaming |
| 64 | Bad command-line arguments |

## Output protocol (stdout, binary)

One record per frame:

```
uint32 BE  headerLength
bytes      header: UTF-8 JSON, headerLength bytes
uint32 BE  jpegLength
bytes      JPEG, jpegLength bytes
```

Header:

```json
{"width":600,"height":1304,"pointWidth":402,"pointHeight":874,"scale":3,"timestamp":1795804073.838413}
```

- `width`, `height`: pixel size of this JPEG, after downscaling. Even numbers with the `vt` encoder.
- `pointWidth`, `pointHeight`: device screen in points (UIKit coordinates) = framebuffer pixels / `scale`.
  Usually integers, but may be fractional.
- `scale`: `SimDeviceType.mainScreenScale` (3 for an iPhone 16 Pro).
- `timestamp`: capture time, seconds since the Unix epoch (fractional), like CDP's `Page.screencastFrame` metadata.

Each JPEG is a complete, self-contained baseline JPEG with its own quantisation and Huffman tables.

## Pacing

- One frame is always sent on start.
- After that, frames are sent only when the display changes. CoreSimulator's per-present frame
  callback triggers a capture, and the IOSurface seed must have changed. An idle screen produces
  no output (a 1 Hz device-state check is the only periodic work).
- The rate is capped at `--fps`. A change inside the throttle window is still sent when the window
  ends, so the stream never stops on a stale frame.
- At most one record is in flight. While stdout is blocked, no frames are encoded or queued. When
  the write completes, the current framebuffer is captured, so a slow reader gets the latest frame
  and intermediate ones are dropped.

## Limitations

- **Rotation**: the framebuffer stays in the device's native portrait orientation (1206×2622 on
  an iPhone 16 Pro). In landscape, iOS draws the UI rotated inside it. Frames therefore show the
  landscape UI sideways, and `pointWidth`/`pointHeight` stay portrait. There is no orientation
  field yet.
- Only the main display (`displayClass` 0) is captured. External/secondary displays are ignored.
- The private API was checked only on Xcode 26.3 (CoreSimulator 1051.17.8) and Xcode 27.2
  (CoreSimulator 1174.21, iOS 27.2 simulator, 2026-12-16). Every selector is
  checked with `respondsToSelector:` before use. Every call is wrapped in `@try/@catch`. A missing
  selector exits with code 4 and names the selector. The pre-`SimScreen` callback API is kept as
  a fallback; to force it, set `SIM_CAPTURE_LEGACY_CALLBACKS=1`.
