import CoreGraphics
import CoreMedia
import CoreVideo
import Foundation
import IOSurface
import ImageIO
import VideoToolbox

struct EncodedFrame {
  let jpeg: Data
  let width: Int
  let height: Int
}

/// Scales and colour-converts the framebuffer with VTPixelTransferSession, then encodes it with
/// VideoToolbox's JPEG encoder (the hardware one where available). Falls back to ImageIO's software
/// encoder if no JPEG compression session can be created. Confined to the capture queue.
final class JPEGEncoder {
  enum Backend: String {
    case videoToolbox
    case imageIO
  }

  private let maxWidth: Int?
  private let maxHeight: Int?
  private let quality: Double
  private(set) var backend: Backend
  // CoreSimulator's own screenshots treat framebuffer samples as sRGB regardless of the surface tag.
  private let colorSpace = CGColorSpace(name: CGColorSpace.sRGB)!

  private var transferSession: VTPixelTransferSession?
  private var pool: CVPixelBufferPool?
  private var poolKey = (width: 0, height: 0, format: OSType(0))
  private var sourceBuffer: CVPixelBuffer?
  private var sourceSurfaceID: IOSurfaceID?
  private var compression: VTCompressionSession?
  private var compressionSize = (width: 0, height: 0)
  private var compressionUnavailable = false
  private var frameIndex: Int64 = 0

  init(maxWidth: Int?, maxHeight: Int?, quality: Double, backend: Backend) {
    self.maxWidth = maxWidth
    self.maxHeight = maxHeight
    self.quality = quality
    self.backend = backend
  }

  deinit {
    if let compression { VTCompressionSessionInvalidate(compression) }
  }

  func targetSize(sourceWidth: Int, sourceHeight: Int) -> (Int, Int) {
    var factor = 1.0
    if let maxWidth, sourceWidth > maxWidth { factor = min(factor, Double(maxWidth) / Double(sourceWidth)) }
    if let maxHeight, sourceHeight > maxHeight { factor = min(factor, Double(maxHeight) / Double(sourceHeight)) }
    if factor >= 1 { return (sourceWidth, sourceHeight) }
    // Floor, so the result never exceeds the caps.
    return (max(2, Int(Double(sourceWidth) * factor)), max(2, Int(Double(sourceHeight) * factor)))
  }

  func encode(surface: IOSurfaceRef) -> EncodedFrame? {
    let width = IOSurfaceGetWidth(surface)
    let height = IOSurfaceGetHeight(surface)
    guard width > 0, height > 0 else { return nil }
    var (targetWidth, targetHeight) = targetSize(sourceWidth: width, sourceHeight: height)

    if backend == .videoToolbox {
      // 4:2:0 chroma needs even dimensions.
      targetWidth &= ~1
      targetHeight &= ~1
      if let frame = encodeWithVideoToolbox(surface: surface, width: targetWidth, height: targetHeight) {
        return frame
      }
      guard compressionUnavailable else { return nil }
      log("VideoToolbox JPEG encoder unavailable; falling back to ImageIO")
      backend = .imageIO
    }
    return encodeWithImageIO(surface: surface, width: targetWidth, height: targetHeight)
  }

  // MARK: VideoToolbox

  private func encodeWithVideoToolbox(surface: IOSurfaceRef, width: Int, height: Int) -> EncodedFrame? {
    guard let source = pixelBuffer(for: surface),
      let scaled = destinationBuffer(width: width, height: height, format: kCVPixelFormatType_420YpCbCr8BiPlanarFullRange),
      let transfer = makeTransferSession(),
      let session = compressionSession(width: width, height: height)
    else { return nil }
    // JFIF decoders assume full-range BT.601 YCbCr.
    CVBufferSetAttachment(scaled, kCVImageBufferYCbCrMatrixKey, kCVImageBufferYCbCrMatrix_ITU_R_601_4, .shouldPropagate)
    guard VTPixelTransferSessionTransferImage(transfer, from: source, to: scaled) == noErr else { return nil }

    var output: Data?
    frameIndex += 1
    let status = VTCompressionSessionEncodeFrame(
      session, imageBuffer: scaled, presentationTimeStamp: CMTime(value: frameIndex, timescale: 600), duration: .invalid,
      frameProperties: nil, infoFlagsOut: nil
    ) { status, _, sampleBuffer in
      guard status == noErr, let sampleBuffer, let block = CMSampleBufferGetDataBuffer(sampleBuffer) else { return }
      let length = CMBlockBufferGetDataLength(block)
      var data = Data(count: length)
      let copied = data.withUnsafeMutableBytes { raw in
        CMBlockBufferCopyDataBytes(block, atOffset: 0, dataLength: length, destination: raw.baseAddress!)
      }
      if copied == kCMBlockBufferNoErr { output = data }
    }
    guard status == noErr else { return nil }
    VTCompressionSessionCompleteFrames(session, untilPresentationTimeStamp: .invalid)
    guard let output else { return nil }
    return EncodedFrame(jpeg: output, width: width, height: height)
  }

  private func compressionSession(width: Int, height: Int) -> VTCompressionSession? {
    if let compression, compressionSize == (width, height) { return compression }
    if let compression { VTCompressionSessionInvalidate(compression) }
    compression = nil
    var created: VTCompressionSession?
    let status = VTCompressionSessionCreate(
      allocator: nil, width: Int32(width), height: Int32(height), codecType: kCMVideoCodecType_JPEG,
      encoderSpecification: nil, imageBufferAttributes: nil, compressedDataAllocator: nil, outputCallback: nil, refcon: nil,
      compressionSessionOut: &created)
    guard status == noErr, let created else {
      compressionUnavailable = true
      return nil
    }
    VTSessionSetProperty(created, key: kVTCompressionPropertyKey_Quality, value: quality as CFNumber)
    VTSessionSetProperty(created, key: kVTCompressionPropertyKey_RealTime, value: kCFBooleanTrue)
    compression = created
    compressionSize = (width, height)
    return created
  }

  // MARK: ImageIO

  private func encodeWithImageIO(surface: IOSurfaceRef, width: Int, height: Int) -> EncodedFrame? {
    if width == IOSurfaceGetWidth(surface), height == IOSurfaceGetHeight(surface),
      IOSurfaceGetPixelFormat(surface) == kCVPixelFormatType_32BGRA
    {
      guard IOSurfaceLock(surface, .readOnly, nil) == kIOReturnSuccess else { return nil }
      defer { IOSurfaceUnlock(surface, .readOnly, nil) }
      return encodeBGRA(
        base: IOSurfaceGetBaseAddress(surface), width: width, height: height, bytesPerRow: IOSurfaceGetBytesPerRow(surface))
    }
    guard let source = pixelBuffer(for: surface),
      let scaled = destinationBuffer(width: width, height: height, format: kCVPixelFormatType_32BGRA),
      let transfer = makeTransferSession(),
      VTPixelTransferSessionTransferImage(transfer, from: source, to: scaled) == noErr,
      CVPixelBufferLockBaseAddress(scaled, .readOnly) == kCVReturnSuccess
    else { return nil }
    defer { CVPixelBufferUnlockBaseAddress(scaled, .readOnly) }
    guard let base = CVPixelBufferGetBaseAddress(scaled) else { return nil }
    return encodeBGRA(base: base, width: width, height: height, bytesPerRow: CVPixelBufferGetBytesPerRow(scaled))
  }

  private func encodeBGRA(base: UnsafeMutableRawPointer, width: Int, height: Int, bytesPerRow: Int) -> EncodedFrame? {
    // No-copy provider: the image must not outlive the caller's lock, and it doesn't, because
    // CGImageDestinationFinalize consumes it synchronously.
    guard let provider = CGDataProvider(dataInfo: nil, data: base, size: bytesPerRow * height, releaseData: { _, _, _ in }),
      let image = CGImage(
        width: width, height: height, bitsPerComponent: 8, bitsPerPixel: 32, bytesPerRow: bytesPerRow,
        space: colorSpace,
        bitmapInfo: CGBitmapInfo(rawValue: CGBitmapInfo.byteOrder32Little.rawValue | CGImageAlphaInfo.noneSkipFirst.rawValue),
        provider: provider, decode: nil, shouldInterpolate: false, intent: .defaultIntent)
    else { return nil }

    let output = NSMutableData()
    guard let destination = CGImageDestinationCreateWithData(output as CFMutableData, "public.jpeg" as CFString, 1, nil) else {
      return nil
    }
    CGImageDestinationAddImage(destination, image, [kCGImageDestinationLossyCompressionQuality: quality] as CFDictionary)
    guard CGImageDestinationFinalize(destination) else { return nil }
    return EncodedFrame(jpeg: output as Data, width: width, height: height)
  }

  // MARK: Buffers

  private func makeTransferSession() -> VTPixelTransferSession? {
    if let transferSession { return transferSession }
    var created: VTPixelTransferSession?
    guard VTPixelTransferSessionCreate(allocator: nil, pixelTransferSessionOut: &created) == noErr, let created else { return nil }
    VTSessionSetProperty(created, key: kVTPixelTransferPropertyKey_RealTime, value: kCFBooleanTrue)
    VTSessionSetProperty(created, key: kVTPixelTransferPropertyKey_DestinationYCbCrMatrix, value: kCVImageBufferYCbCrMatrix_ITU_R_601_4)
    transferSession = created
    return created
  }

  private func pixelBuffer(for surface: IOSurfaceRef) -> CVPixelBuffer? {
    let id = IOSurfaceGetID(surface)
    if let sourceBuffer, sourceSurfaceID == id { return sourceBuffer }
    var unmanaged: Unmanaged<CVPixelBuffer>?
    guard CVPixelBufferCreateWithIOSurface(nil, surface, nil, &unmanaged) == kCVReturnSuccess, let buffer = unmanaged?.takeRetainedValue()
    else { return nil }
    CVBufferSetAttachment(buffer, kCVImageBufferCGColorSpaceKey, colorSpace, .shouldPropagate)
    sourceBuffer = buffer
    sourceSurfaceID = id
    return buffer
  }

  private func destinationBuffer(width: Int, height: Int, format: OSType) -> CVPixelBuffer? {
    if pool == nil || poolKey != (width, height, format) {
      let attributes: [CFString: Any] = [
        kCVPixelBufferPixelFormatTypeKey: format,
        kCVPixelBufferWidthKey: width,
        kCVPixelBufferHeightKey: height,
        kCVPixelBufferIOSurfacePropertiesKey: [:] as CFDictionary,
      ]
      var created: CVPixelBufferPool?
      guard CVPixelBufferPoolCreate(nil, nil, attributes as CFDictionary, &created) == kCVReturnSuccess else { return nil }
      pool = created
      poolKey = (width, height, format)
    }
    guard let pool else { return nil }
    var buffer: CVPixelBuffer?
    guard CVPixelBufferPoolCreatePixelBuffer(nil, pool, &buffer) == kCVReturnSuccess else { return nil }
    return buffer
  }
}
