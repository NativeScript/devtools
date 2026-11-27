import CoreSimShim
import Foundation

enum ExitCode: Int32 {
  case ok = 0
  case usage = 64
  case deviceNotFound = 2
  case deviceNotBooted = 3
  case framebufferUnavailable = 4
  case deviceStopped = 5
}

let usage = """
  usage: sim-capture --udid <UDID> [--fps 30] [--max-width N] [--max-height N] [--quality 0.0-1.0]
                     [--encoder vt|imageio] [--verbose]

  Streams the simulator's main display to stdout as length-prefixed JSON header + JPEG records
  (see README.md). Runs until stdin closes, SIGTERM/SIGINT, or stdout closes.
  """

func fail(_ code: ExitCode, _ message: String) -> Never {
  log(message)
  exit(code.rawValue)
}

func parseOptions(_ arguments: [String]) -> CaptureOptions {
  var options = CaptureOptions()
  var iterator = arguments.dropFirst().makeIterator()
  func value(for flag: String) -> String {
    guard let next = iterator.next() else { fail(.usage, "\(flag) needs a value\n\(usage)") }
    return next
  }
  func positiveInt(_ flag: String) -> Int {
    let raw = value(for: flag)
    guard let parsed = Int(raw), parsed > 0 else { fail(.usage, "\(flag) must be a positive integer, got '\(raw)'") }
    return parsed
  }
  while let argument = iterator.next() {
    switch argument {
    case "--udid": options.udid = value(for: argument)
    case "--fps":
      let raw = value(for: argument)
      guard let fps = Double(raw), fps > 0, fps <= 120 else { fail(.usage, "--fps must be in (0, 120], got '\(raw)'") }
      options.fps = fps
    case "--max-width": options.maxWidth = positiveInt(argument)
    case "--max-height": options.maxHeight = positiveInt(argument)
    case "--quality":
      let raw = value(for: argument)
      guard let quality = Double(raw), (0...1).contains(quality) else { fail(.usage, "--quality must be in [0, 1], got '\(raw)'") }
      options.quality = quality
    case "--encoder":
      let raw = value(for: argument)
      switch raw {
      case "vt": options.encoder = .videoToolbox
      case "imageio": options.encoder = .imageIO
      default: fail(.usage, "--encoder must be 'vt' or 'imageio', got '\(raw)'")
      }
    case "--verbose": options.verbose = true
    case "-h", "--help":
      print(usage)
      exit(ExitCode.ok.rawValue)
    default: fail(.usage, "unknown argument '\(argument)'\n\(usage)")
    }
  }
  if options.udid.isEmpty { fail(.usage, "--udid is required\n\(usage)") }
  return options
}

func developerDirectory() -> String {
  if let fromEnvironment = ProcessInfo.processInfo.environment["DEVELOPER_DIR"], !fromEnvironment.isEmpty {
    return fromEnvironment
  }
  let process = Process()
  process.executableURL = URL(fileURLWithPath: "/usr/bin/xcode-select")
  process.arguments = ["-p"]
  let pipe = Pipe()
  process.standardOutput = pipe
  process.standardError = FileHandle.nullDevice
  do {
    try process.run()
    process.waitUntilExit()
  } catch {
    fail(.framebufferUnavailable, "could not run xcode-select -p: \(error)")
  }
  let output = String(decoding: pipe.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self)
    .trimmingCharacters(in: .whitespacesAndNewlines)
  guard process.terminationStatus == 0, !output.isEmpty else { fail(.framebufferUnavailable, "xcode-select -p returned no developer directory") }
  return output
}

let options = parseOptions(CommandLine.arguments)
signal(SIGPIPE, SIG_IGN)

let display: SCSimDisplay
do {
  display = try SCSimDisplay(forDeviceUDID: options.udid, developerDir: developerDirectory())
} catch let error as NSError {
  switch SCError.Code(rawValue: error.code) {
  case .deviceNotFound: fail(.deviceNotFound, error.localizedDescription)
  case .deviceNotBooted: fail(.deviceNotBooted, error.localizedDescription)
  default: fail(.framebufferUnavailable, error.localizedDescription)
  }
}

let shutdownLock = NSLock()
var shuttingDown = false

func shutdown(_ code: ExitCode, _ reason: String, drainStdout: Bool = true) -> Never {
  shutdownLock.lock()
  if shuttingDown {
    shutdownLock.unlock()
    while true { pause() }
  }
  shuttingDown = true
  if options.verbose || code != .ok { log(reason) }
  display.stop()
  if drainStdout { session.writer.close(timeout: .seconds(1)) }
  exit(code.rawValue)
}

let session = CaptureSession(display: display, options: options) {
  shutdown(.ok, "stdout closed", drainStdout: false)
}
do {
  try session.start()
} catch {
  fail(.framebufferUnavailable, error.localizedDescription)
}
if options.verbose {
  log("streaming \(display.deviceName) via \(display.callbackStyle ?? "?") callbacks, scale \(display.screenScale)")
}

let control = DispatchQueue(label: "sim-capture.control")

var signalSources: [DispatchSourceSignal] = []
for signalNumber in [SIGTERM, SIGINT] {
  signal(signalNumber, SIG_IGN)
  let source = DispatchSource.makeSignalSource(signal: signalNumber, queue: control)
  source.setEventHandler { shutdown(.ok, "received signal \(signalNumber)") }
  source.activate()
  signalSources.append(source)
}

let stdinSource = DispatchSource.makeReadSource(fileDescriptor: STDIN_FILENO, queue: control)
stdinSource.setEventHandler {
  var buffer = [UInt8](repeating: 0, count: 4096)
  let count = read(STDIN_FILENO, &buffer, buffer.count)
  if count == 0 || (count < 0 && errno != EINTR && errno != EAGAIN) {
    shutdown(.ok, "stdin closed")
  }
}
stdinSource.activate()

let watchdog = DispatchSource.makeTimerSource(queue: control)
watchdog.schedule(deadline: .now() + 1, repeating: 1, leeway: .milliseconds(500))
var surfaceDeadline = Date().addingTimeInterval(10)
watchdog.setEventHandler {
  if !display.isBooted() {
    shutdown(.deviceStopped, "simulator \(options.udid) is no longer booted")
  }
  if Date() > surfaceDeadline {
    session.hasSurface { present in
      control.async {
        if present {
          surfaceDeadline = .distantFuture
        } else {
          shutdown(.framebufferUnavailable, "the main display vended no framebuffer surface within 10s")
        }
      }
    }
  }
}
watchdog.activate()

dispatchMain()
