import CoreSimShim
import Foundation
import IOSurface

struct CaptureOptions {
  var udid = ""
  var fps = 30.0
  var maxWidth: Int?
  var maxHeight: Int?
  var quality = 0.7
  var encoder = JPEGEncoder.Backend.videoToolbox
  var verbose = false
}

/// Turns framebuffer change signals into at most `fps` encoded frames. All state is confined to
/// `queue`; the CoreSimulator callbacks only poke a coalescing dispatch source.
final class CaptureSession {
  private let display: SCSimDisplay
  private let options: CaptureOptions
  private let encoder: JPEGEncoder
  let writer = FrameWriter()
  private let onStdoutClosed: () -> Void

  private let queue = DispatchQueue(label: "sim-capture.capture", qos: .userInitiated)
  private let callbackQueue = DispatchQueue(label: "sim-capture.callbacks", qos: .userInteractive)
  private let ticks: DispatchSourceUserDataOr

  private var surface: IOSurfaceRef?
  private var dirty = true
  private var forceNext = true
  private var writing = false
  private var deferred = false
  private var nextAllowed = DispatchTime.now()
  private var lastSurfaceID: IOSurfaceID?
  private var lastSeed: UInt32?

  private var stats = (ticks: 0, captures: 0, unchanged: 0, sent: 0, bytes: 0, encodeNanos: UInt64(0))

  init(display: SCSimDisplay, options: CaptureOptions, onStdoutClosed: @escaping () -> Void) {
    self.display = display
    self.options = options
    self.encoder = JPEGEncoder(maxWidth: options.maxWidth, maxHeight: options.maxHeight, quality: options.quality, backend: options.encoder)
    self.onStdoutClosed = onStdoutClosed
    self.ticks = DispatchSource.makeUserDataOrSource(queue: queue)
  }

  func start() throws {
    ticks.setEventHandler { [weak self] in
      guard let self else { return }
      self.stats.ticks += 1
      self.dirty = true
      self.pump()
    }
    ticks.activate()

    let initial = display.currentFramebufferSurface()
    let ticks = self.ticks
    try display.start(
      with: callbackQueue,
      frame: { ticks.or(data: 1) },
      surfaceChanged: { [weak self] surface in
        self?.queue.async { self?.adopt(surface) }
      })
    queue.async { [weak self] in
      if let initial { self?.adopt(initial) }
    }

    if options.verbose {
      let timer = DispatchSource.makeTimerSource(queue: queue)
      timer.schedule(deadline: .now() + 1, repeating: 1)
      timer.setEventHandler { [weak self] in self?.logStats() }
      timer.activate()
      statsTimer = timer
    }
  }

  private var statsTimer: DispatchSourceTimer?

  /// True once a framebuffer surface has been seen; checked by the caller's startup deadline.
  func hasSurface(_ reply: @escaping (Bool) -> Void) {
    queue.async { reply(self.surface != nil) }
  }

  private func adopt(_ newSurface: IOSurface?) {
    let ref = newSurface.map { unsafeBitCast($0, to: IOSurfaceRef.self) }
    if let ref, let surface, IOSurfaceGetID(ref) == IOSurfaceGetID(surface) { return }
    if options.verbose {
      let size = ref.map { "\(IOSurfaceGetWidth($0))x\(IOSurfaceGetHeight($0)) id=\(IOSurfaceGetID($0))" } ?? "none"
      log("framebuffer surface: \(size)")
    }
    surface = ref
    dirty = true
    pump()
  }

  private func pump() {
    guard dirty, !writing, !deferred, surface != nil else { return }
    let now = DispatchTime.now()
    if now < nextAllowed {
      deferred = true
      let timer = DispatchSource.makeTimerSource(queue: queue)
      timer.schedule(deadline: nextAllowed, leeway: .milliseconds(1))
      timer.setEventHandler { [weak self] in
        timer.cancel()
        guard let self else { return }
        self.deferred = false
        self.pump()
      }
      timer.activate()
      return
    }
    dirty = false
    capture(at: now)
  }

  private func capture(at now: DispatchTime) {
    guard let surface else { return }
    stats.captures += 1
    let surfaceID = IOSurfaceGetID(surface)
    let seed = IOSurfaceGetSeed(surface)
    if !forceNext, surfaceID == lastSurfaceID, seed == lastSeed {
      stats.unchanged += 1
      return
    }

    let started = DispatchTime.now().uptimeNanoseconds
    guard let frame = encoder.encode(surface: surface) else {
      log("failed to encode a frame from surface \(surfaceID)")
      return
    }
    stats.encodeNanos += DispatchTime.now().uptimeNanoseconds - started

    forceNext = false
    lastSurfaceID = surfaceID
    lastSeed = seed
    // Advance from the previous slot rather than from `now`, so scheduling latency doesn't
    // accumulate and drag the rate below --fps; after an idle gap, restart the cadence at `now`.
    let interval = UInt64(1_000_000_000 / options.fps)
    let late = now.uptimeNanoseconds &- nextAllowed.uptimeNanoseconds
    let slot = now >= nextAllowed && late < interval ? nextAllowed : now
    nextAllowed = DispatchTime(uptimeNanoseconds: slot.uptimeNanoseconds + interval)

    let record = FrameWriter.record(header: header(for: frame, surface: surface), jpeg: frame.jpeg)
    stats.sent += 1
    stats.bytes += record.count
    writing = true
    writer.write(record) { [weak self] ok in
      guard let self else { return }
      if !ok {
        self.onStdoutClosed()
        return
      }
      self.queue.async {
        self.writing = false
        // One seed re-check per sent frame catches a write that landed after its frame callback.
        self.dirty = true
        self.pump()
      }
    }
  }

  private func header(for frame: EncodedFrame, surface: IOSurfaceRef) -> Data {
    let scale = display.screenScale > 0 ? display.screenScale : 1
    let pointWidth = Double(IOSurfaceGetWidth(surface)) / scale
    let pointHeight = Double(IOSurfaceGetHeight(surface)) / scale
    let timestamp = Date().timeIntervalSince1970
    let json =
      "{\"width\":\(frame.width),\"height\":\(frame.height),\"pointWidth\":\(number(pointWidth)),"
      + "\"pointHeight\":\(number(pointHeight)),\"scale\":\(number(scale)),\"timestamp\":\(String(format: "%.6f", timestamp))}"
    return Data(json.utf8)
  }

  private func number(_ value: Double) -> String {
    value == value.rounded() ? String(Int(value)) : String(format: "%.4f", value)
  }

  private func logStats() {
    let avgEncodeMs = stats.sent > 0 ? Double(stats.encodeNanos) / Double(stats.sent) / 1e6 : 0
    log(
      "ticks=\(stats.ticks) captures=\(stats.captures) unchanged=\(stats.unchanged) sent=\(stats.sent) "
        + "bytes=\(stats.bytes) avgEncodeMs=\(String(format: "%.2f", avgEncodeMs))")
    stats = (0, 0, 0, 0, 0, 0)
  }
}

func log(_ message: String) {
  FileHandle.standardError.write(Data("sim-capture: \(message)\n".utf8))
}
