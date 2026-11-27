import Foundation

/// Writes whole records to stdout on its own queue, so a slow reader stalls only this queue. The
/// capture pipeline never hands over a new record while one is in flight; it re-reads the
/// framebuffer when the write completes, which drops intermediate frames and keeps the latest.
final class FrameWriter {
  private let queue = DispatchQueue(label: "sim-capture.stdout", qos: .userInitiated)
  private let fd: Int32
  private var closed = false

  init(fd: Int32 = STDOUT_FILENO) {
    self.fd = fd
  }

  static func record(header: Data, jpeg: Data) -> Data {
    var record = Data(capacity: 8 + header.count + jpeg.count)
    record.append(bigEndian: UInt32(header.count))
    record.append(header)
    record.append(bigEndian: UInt32(jpeg.count))
    record.append(jpeg)
    return record
  }

  /// `completion` runs on the writer queue with false if stdout is gone (EPIPE or any write error).
  func write(_ record: Data, completion: @escaping (Bool) -> Void) {
    queue.async { [fd] in
      if self.closed { return }
      let ok = record.withUnsafeBytes { raw -> Bool in
        guard var pointer = raw.baseAddress else { return true }
        var remaining = raw.count
        while remaining > 0 {
          let written = Darwin.write(fd, pointer, remaining)
          if written < 0 {
            if errno == EINTR || errno == EAGAIN { continue }
            return false
          }
          pointer += written
          remaining -= written
        }
        return true
      }
      completion(ok)
    }
  }
}

extension FrameWriter {
  /// Lets an in-flight record finish (up to `timeout`) so the reader never sees a truncated
  /// record, then refuses further writes. Must not be called from the writer queue.
  func close(timeout: DispatchTimeInterval) {
    let done = DispatchSemaphore(value: 0)
    queue.async {
      self.closed = true
      done.signal()
    }
    _ = done.wait(timeout: .now() + timeout)
  }
}

extension Data {
  fileprivate mutating func append(bigEndian value: UInt32) {
    var big = value.bigEndian
    Swift.withUnsafeBytes(of: &big) { append(contentsOf: $0) }
  }
}
