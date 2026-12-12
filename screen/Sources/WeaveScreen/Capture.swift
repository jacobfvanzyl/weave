// Adapted from Sill (https://github.com/Saffsanity/sill), Apache-2.0, at commit
// aea35475f28a747dff8265ab416508f0ed1beef6: `Sources/SillHost/WindowCapture.swift` (one
// ScreenCaptureKit stream, frames passed on only when their status says they carry new pixels,
// registration before start, and waiting for the sample queue to drain on stop). Changed for
// weave-screen: 4:2:0 video range with BT.709 matrix and sRGB colour, hardware scaling to fit the
// output size, shadows left out, the frame's content geometry passed on, and stops reported
// through a closure.

import CoreGraphics
import CoreMedia
import CoreVideo
import Foundation
import ScreenCaptureKit
import ScreenCore

/// The window's geometry as a frame reports it.
struct FrameGeometry: Equatable {
    /// The window's size in points, before ScreenCaptureKit scaled it to the output.
    var width: Double
    var height: Double
    /// Its display's pixels per point.
    var scale: Double
}

/// One ScreenCaptureKit stream of one window or a dedicated virtual display.
final class WindowStream: NSObject, SCStreamOutput, SCStreamDelegate, @unchecked Sendable {
    let queue = DispatchQueue(label: "weave-screen.capture", qos: .userInteractive)
    /// Only the controller's serialized restart changes the filter, between
    /// stop and start. The callbacks use the stream identity under a lock.
    var filter: SCContentFilter
    private let stats: Stats
    private let lock = NSLock()
    private var stream: SCStream?

    /// Capture queue: a frame with new pixels.
    var onFrame: ((CVPixelBuffer, CMTime, FrameGeometry?) -> Void)?
    /// The stream ended without being asked (the window went away, permission was withdrawn).
    var onStopped: (@Sendable (Error?) -> Void)?

    init(filter: SCContentFilter, stats: Stats) {
        self.filter = filter
        self.stats = stats
    }

    /// What the frames are for: the encoder takes 4:2:0, and a capture only the weave app on this
    /// Mac shows, by its surfaces, takes the window server's own BGRA, which a layer composites
    /// as it is, with no conversion and no chroma subsampling of the window's text.
    struct Use: Equatable {
        var encoding = true
        var surfaces = false
    }

    static func configuration(size: PixelSize, fps: Int, fullSize: Bool, use: Use = Use()) -> SCStreamConfiguration {
        let config = SCStreamConfiguration()
        config.width = size.width
        config.height = size.height
        // ScreenCaptureKit scales the window to the output in hardware, aspect kept. Nothing scales
        // it after capture.
        config.scalesToFit = true
        config.preservesAspectRatio = true
        config.captureResolution = fullSize ? .best : .automatic
        // 4:2:0 biplanar for the encoder, as Apple advises for encoding: the colour conversion
        // happens once, in the capture, and the encoder takes the surface as it comes. Video
        // range (420v), not full: it is what every decoder and WebCodecs implementation handles
        // the same way. sRGB colour through the BT.709 matrix; the encoder signals the same.
        if use.encoding {
            config.pixelFormat = kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
            config.colorMatrix = kCVImageBufferYCbCrMatrix_ITU_R_709_2
        } else {
            config.pixelFormat = kCVPixelFormatType_32BGRA
        }
        config.colorSpaceName = CGColorSpace.sRGB
        config.minimumFrameInterval = CMTime(value: 1, timescale: CMTimeScale(max(1, fps)))
        // Three surfaces at most are held by the encoder, two by the local path
        // (`SurfaceService`), and the pool keeps two to deliver into.
        config.queueDepth = SurfaceService.queueDepth(encoding: use.encoding, surfaces: use.surfaces)
        config.showsCursor = false
        config.ignoreShadowsSingleWindow = true
        return config
    }

    func start(size: PixelSize, fps: Int, fullSize: Bool, use: Use = Use()) async throws {
        let stream = SCStream(filter: filter, configuration: Self.configuration(size: size, fps: fps, fullSize: fullSize, use: use), delegate: self)
        try stream.addStreamOutput(self, type: .screen, sampleHandlerQueue: queue)
        lock.withLock { self.stream = stream }
        do {
            try await stream.startCapture()
        } catch {
            lock.withLock { if self.stream === stream { self.stream = nil } }
            throw error
        }
    }

    func stop() async {
        let stream = lock.withLock { let active = self.stream; self.stream = nil; return active }
        try? await stream?.stopCapture()
        // stopCapture returning doesn't mean the sample queue has drained.
        await withCheckedContinuation { (c: CheckedContinuation<Void, Never>) in queue.async { c.resume() } }
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .screen, lock.withLock({ stream === self.stream }) else { return }
        guard let attachments = CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]],
              let info = attachments.first,
              let raw = info[.status] as? Int,
              let status = SCFrameStatus(rawValue: raw)
        else { return }
        if Self.debugFrames {
            let dirty = (info[.dirtyRects] as? [NSDictionary])?.compactMap { CGRect(dictionaryRepresentation: $0 as CFDictionary) } ?? []
            log("frame status \(raw) dirty \(dirty.map { "\(Int($0.minX)),\(Int($0.minY)) \(Int($0.width))x\(Int($0.height))" })"
                + " geometry \(Self.geometry(info).map { "\($0.width)x\($0.height)@\($0.scale)" } ?? "none")")
        }
        switch status {
        case .complete, .started:
            guard let buffer = CMSampleBufferGetImageBuffer(sampleBuffer) else { stats.add(\.idle); return }
            stats.add(\.captured)
            onFrame?(buffer, CMSampleBufferGetPresentationTimeStamp(sampleBuffer), Self.geometry(info))
        case .stopped:
            onStopped?(nil)
        case .idle, .blank, .suspended:
            // Nothing new: never sent to the encoder.
            stats.add(\.idle)
        @unknown default:
            stats.add(\.idle)
        }
    }

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        guard lock.withLock({
            guard stream === self.stream else { return false }
            self.stream = nil
            return true
        }) else { return }
        onStopped?(error)
    }

    /// Developer use: `WEAVE_SCREEN_DEBUG_FRAMES=1` logs every frame's status, dirty rectangles
    /// and geometry to stderr.
    static let debugFrames = ProcessInfo.processInfo.environment["WEAVE_SCREEN_DEBUG_FRAMES"] == "1"

    /// The window's size in points: the content rectangle (points in the surface) divided by the
    /// content scale (from the window's size to its size in the surface).
    static func geometry(_ info: [SCStreamFrameInfo: Any]) -> FrameGeometry? {
        guard let rectDict = info[.contentRect] as? NSDictionary,
              let rect = CGRect(dictionaryRepresentation: rectDict as CFDictionary),
              let contentScale = (info[.contentScale] as? NSNumber)?.doubleValue, contentScale > 0,
              let scale = (info[.scaleFactor] as? NSNumber)?.doubleValue, scale > 0
        else { return nil }
        return FrameGeometry(width: rect.width / contentScale, height: rect.height / contentScale, scale: scale)
    }
}
