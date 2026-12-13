// Adapted from Sill (https://github.com/Saffsanity/sill), Apache-2.0, at commit
// aea35475f28a747dff8265ab416508f0ed1beef6: `Sources/SillHost/HEVCEncoder.swift` (session
// settings, the keyframe request that re-encodes the last frame of a still window, the retry of a
// forced keyframe VideoToolbox dropped) and `Sources/SillHost/EncoderMailbox.swift` (one frame in
// the encoder, a one-slot mailbox behind it where a newer frame replaces a waiting one, timestamps
// that only go forward). Changed for weave-screen: H.264 beside HEVC, hardware required with no
// software fallback, low-latency rate control when granted, no periodic keyframes, a new session
// when the frames' size changes, and output as weave-screen's wire frames. A stalled frame ends
// the capture in Weave. It never replaces a live session behind the viewer.

import CoreMedia
import CoreVideo
import Foundation
import ScreenCore
import VideoToolbox

/// The hardware encoder for one stream.
///
/// Threads: `encode` is called on the capture queue and `requestKeyframe` from anywhere; neither
/// touches VideoToolbox nor waits. Frames go into VideoToolbox on `encodeQueue`, one at a time:
/// the next goes in when the last came back. A frame that finds the encoder busy waits in a
/// one-slot mailbox, where a newer frame replaces it, so at most three capture surfaces are held
/// at once (the one inside, the one waiting, and the last frame, kept for keyframes on request),
/// within the capture's queue depth of five.
final class VideoEncoder: @unchecked Sendable {
    struct Settings: Sendable {
        var codec: Codec
        var fps: Int
        /// Nil chooses from the size of each session (`Sizing.defaultBitrate`).
        var bitrate: Int?
    }

    /// One encoded access unit, as wire bytes, and the FORMAT that must go before it, if the
    /// format changed.
    struct Output {
        var format: Wire.Format?
        var frame: Data
        var keyframe: Bool
        /// The viewer generation that admitted this picture. A queued FORMAT
        /// and FRAME must expire together, even after VideoToolbox returns.
        let permit: DeliveryPermit
    }

    enum Failure: Error, CustomStringConvertible {
        case create(OSStatus, String)
        case notHardware(String)

        var description: String {
            switch self {
            case .create(let status, let what): "could not create a hardware \(what) encoder (\(status))"
            case .notHardware(let what): "the \(what) encoder VideoToolbox gave is not hardware"
            }
        }
    }

    private let settings: Settings
    private let stats: Stats
    private let onOutput: @Sendable (Output) -> Void
    private let onFailure: @Sendable (String) -> Void
    private let encodeQueue: DispatchQueue
    private let frameTimeout: DispatchTimeInterval

    // encodeQueue only.
    private var session: VTCompressionSession?
    private var sessionSize: PixelSize?

    // Under `lock`.
    private let lock = NSLock()
    private typealias Frame = Unchecked<(buffer: CVPixelBuffer, pts: CMTime)>
    /// Set only while one frame is on its way into VideoToolbox or inside it.
    private var frameDeadline: DispatchTime?
    private var checkingFrame = false
    private var waiting: Frame?
    /// The newest captured frame: re-encoded when a keyframe is asked for and the window is still.
    private var lastFrame: Unchecked<CVPixelBuffer>?
    /// The size frames are expected at. A re-encode of a last frame of another size (from before
    /// a restart) is not made.
    private var expected: PixelSize?
    private var keyframeRequested = false
    private var forcedRetries = 0
    private var lastPTS = CMTime.invalid
    private var dead = false
    private var permit: DeliveryPermit?
    /// The description last sent in a FORMAT; nil sends the next one again.
    private var lastDescription: Data?

    init(settings: Settings, stats: Stats,
         encodeQueue: DispatchQueue = DispatchQueue(label: "weave-screen.encode", qos: .userInteractive),
         frameTimeout: DispatchTimeInterval = .seconds(5),
         onOutput: @escaping @Sendable (Output) -> Void,
         onFailure: @escaping @Sendable (String) -> Void) {
        self.settings = settings
        self.stats = stats
        self.encodeQueue = encodeQueue
        self.frameTimeout = frameTimeout
        self.onOutput = onOutput
        self.onFailure = onFailure
    }

    /// Capture queue: a new picture. Returns at once.
    @discardableResult
    func encode(_ buffer: CVPixelBuffer, pts: CMTime) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        guard !dead, permit != nil,
              CVPixelBufferGetPixelFormatType(buffer) == kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange,
              Self.size(of: buffer) == expected else { return false }
        lastFrame = Unchecked(buffer)
        admitLocked(Frame((buffer, pts)))
        return true
    }

    /// The next frame into the encoder is a keyframe. If nothing is on its way in, the last picture
    /// is encoded again now, since a still window sends no frame to carry the request.
    func requestKeyframe() {
        lock.lock()
        defer { lock.unlock() }
        guard !dead, permit != nil else { return }
        keyframeRequested = true
        forcedRetries = 0
        reencodeIfIdleLocked()
    }

    /// The next keyframe goes out after a FORMAT, even if the format didn't change.
    func resendFormat() {
        lock.lock()
        lastDescription = nil
        lock.unlock()
    }

    /// Frames from now on are this size (a restart of the capture at a new size).
    func expect(_ size: PixelSize) {
        lock.lock()
        expected = size
        lock.unlock()
    }

    /// Revoke cached pixels, queued frames, in-flight callbacks and queued
    /// wire output before switching modes. The encoder queue disposes of the
    /// hardware session before it ever admits a new generation's first frame.
    func suspend() {
        lock.withLock { suspendLocked() }
    }

    private func suspendLocked() {
        guard let permit else { return }
        permit.revoke()
        self.permit = nil
        waiting = nil
        lastFrame = nil
        frameDeadline = nil
        keyframeRequested = false
        lastDescription = nil
        encodeQueue.async { [self] in discardSession() }
    }

    /// Only after the old sample queue has drained. A format and keyframe
    /// will come from the next stream's first 420v picture, even at the same size.
    func beginStream(size: PixelSize) {
        lock.withLock {
            guard !dead, permit == nil else { return }
            permit = DeliveryPermit()
            expected = size
            lastDescription = nil
            keyframeRequested = true
            forcedRetries = 0
        }
    }

    private func discardSession() {
        if let session {
            VTCompressionSessionCompleteFrames(session, untilPresentationTimeStamp: .invalid)
            VTCompressionSessionInvalidate(session)
        }
        session = nil
        sessionSize = nil
    }

    func finish() {
        // Revocation is synchronous. Never wait for VideoToolbox to drain on
        // the capture task. The queue may be stuck in the very call that failed.
        lock.withLock {
            dead = true
            suspendLocked()
        }
    }

    private func admitLocked(_ frame: Frame) {
        guard let permit else { return }
        if frameDeadline != nil {
            if waiting != nil { stats.add(\.dropped) }   // the newer frame wins
            waiting = frame
            return
        }
        let deadline = DispatchTime.now() + frameTimeout
        frameDeadline = deadline
        if !checkingFrame { watchLocked(until: deadline) }
        encodeQueue.async { [self] in submit(frame, permit: permit) }
    }

    /// One check per timeout interval, independent of the queue that may be
    /// blocked. A newer frame gets its own deadline. A still picture has none.
    private func watchLocked(until deadline: DispatchTime) {
        checkingFrame = true
        DispatchQueue.global(qos: .userInitiated).asyncAfter(deadline: deadline) { [weak self] in
            self?.checkFrame()
        }
    }

    private func checkFrame() {
        let stalled = lock.withLock {
            checkingFrame = false
            guard !dead, let deadline = frameDeadline else { return false }
            if deadline > .now() {
                watchLocked(until: deadline)
                return false
            }
            dead = true
            suspendLocked()
            return true
        }
        if stalled { onFailure("Video encoding stalled. Reopen the view to try again.") }
    }

    private func reencodeIfIdleLocked() {
        guard keyframeRequested, frameDeadline == nil, waiting == nil, let last = lastFrame else { return }
        if let expected, Self.size(of: last.value) != expected { return }
        // Stamped now, on the capture's clock (the host time clock); `submit` keeps it after the
        // last frame's.
        admitLocked(Frame((last.value, CMClockGetTime(CMClockGetHostTimeClock()))))
    }

    /// encodeQueue.
    private func submit(_ frame: Frame, permit: DeliveryPermit) {
        lock.lock()
        guard !dead, self.permit === permit else { lock.unlock(); return }
        var pts = frame.value.pts
        if lastPTS.isValid, CMTimeCompare(pts, lastPTS) <= 0 {
            pts = CMTimeAdd(lastPTS, CMTime(value: 1, timescale: 1_000_000))
        }
        lastPTS = pts
        var forced = keyframeRequested
        keyframeRequested = false
        lock.unlock()

        let size = Self.size(of: frame.value.buffer)
        if session == nil || sessionSize != size {
            if let old = session {
                // It holds no frame: one is inside at a time, and this one isn't in yet.
                VTCompressionSessionCompleteFrames(old, untilPresentationTimeStamp: .invalid)
                VTCompressionSessionInvalidate(old)
                session = nil
            }
            do {
                let made = try Self.makeSession(size: size, settings: settings)
                session = made.session
                sessionSize = size
                log("encoder: hardware \(settings.codec.rawValue) \(size) at \(made.bitrate) b/s, "
                    + "\(made.lowLatency ? "low-latency rate control" : "standard rate control (low-latency not granted)")")
            } catch {
                lock.lock()
                guard self.permit === permit else { lock.unlock(); return }
                dead = true
                waiting = nil
                lastFrame = nil
                lock.unlock()
                onFailure("\(error)")
                return
            }
            forced = true
        }
        guard let session, permit.allows() else { return frameReturned(permit) }

        let isForced = forced
        let properties: CFDictionary? = isForced ? [kVTEncodeFrameOptionKey_ForceKeyFrame: true] as CFDictionary : nil
        let started = ProcessInfo.processInfo.systemUptime
        let status = VTCompressionSessionEncodeFrame(
            session, imageBuffer: frame.value.buffer, presentationTimeStamp: pts, duration: .invalid,
            frameProperties: properties, infoFlagsOut: nil
        ) { [self] status, flags, sampleBuffer in
            stats.encodeTook(ProcessInfo.processInfo.systemUptime - started)
            if status == noErr, !flags.contains(.frameDropped), let sampleBuffer {
                deliver(sampleBuffer, permit: permit)
            } else {
                stats.add(\.dropped)
                if isForced { retryKeyframe(permit) }
            }
            frameReturned(permit)
        }
        if status != noErr {
            // Refused outright: the handler may never run.
            log("encoder: a frame was refused (\(status))")
            stats.add(\.dropped)
            if isForced { retryKeyframe(permit) }
            frameReturned(permit)
        }
    }

    /// A forced keyframe was dropped: ask again, a few times per request, or a still window would
    /// leave a new viewer with nothing.
    private func retryKeyframe(_ permit: DeliveryPermit) {
        lock.lock()
        if self.permit === permit, forcedRetries < 3 {
            forcedRetries += 1
            keyframeRequested = true
        }
        lock.unlock()
    }

    /// The encoder let go of its frame: the waiting one goes in, or a keyframe still owed is made
    /// from the last picture.
    private func frameReturned(_ permit: DeliveryPermit) {
        lock.lock()
        defer { lock.unlock() }
        guard self.permit === permit else { return }
        frameDeadline = nil
        guard !dead else { return }
        if let next = waiting {
            waiting = nil
            admitLocked(next)
        } else {
            reencodeIfIdleLocked()
        }
    }

    /// VideoToolbox's thread: one access unit, with a FORMAT first when the description changed.
    private func deliver(_ sampleBuffer: CMSampleBuffer, permit: DeliveryPermit) {
        guard permit.allows() else { return }
        var keyframe = true
        if let attachments = CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, createIfNecessary: false) as? [[CFString: Any]],
           let notSync = attachments.first?[kCMSampleAttachmentKey_NotSync] as? Bool {
            keyframe = !notSync
        }
        guard let description = CMSampleBufferGetFormatDescription(sampleBuffer),
              let format = Self.format(of: description, codec: settings.codec),
              let block = CMSampleBufferGetDataBuffer(sampleBuffer)
        else {
            log("encoder: an output without a format description or data was dropped")
            stats.add(\.dropped)
            return
        }

        lock.lock()
        guard !dead, self.permit === permit else { lock.unlock(); return }
        let changed = format.description != lastDescription?.base64EncodedString()
        if changed, !keyframe {
            // A new format must start with a keyframe; this delta can't be decoded after it.
            lastDescription = nil
            keyframeRequested = true
            lock.unlock()
            stats.add(\.dropped)
            return
        }
        if changed { lastDescription = Data(base64Encoded: format.description) }
        lock.unlock()
        if changed { log("format: \(format.codec) \(format.width)x\(format.height), \(Self.colour(of: description))") }

        let pts = CMSampleBufferGetPresentationTimeStamp(sampleBuffer)
        let micros = UInt64(max(0, CMTimeConvertScale(pts, timescale: 1_000_000, method: .roundTowardZero).value))
        let length = CMBlockBufferGetDataLength(block)
        var frame = Wire.videoFrameHeader(keyframe: keyframe, timestampMicros: micros, accessUnitLength: length)
        let headerCount = frame.count
        frame.count = headerCount + length
        let copied = frame.withUnsafeMutableBytes { raw -> OSStatus in
            guard let base = raw.baseAddress else { return -1 }
            return CMBlockBufferCopyDataBytes(block, atOffset: 0, dataLength: length, destination: base + headerCount)
        }
        guard copied == noErr else {
            stats.add(\.dropped)
            return
        }
        guard permit.allows() else { return }
        stats.add(\.encoded)
        onOutput(Output(format: changed ? format : nil, frame: frame, keyframe: keyframe, permit: permit))
    }

    /// FORMAT from the encoder's format description: the `hvcC` or `avcC` atom, and the codec
    /// string read from it.
    static func format(of description: CMFormatDescription, codec: Codec) -> Wire.Format? {
        guard let atoms = CMFormatDescriptionGetExtension(
            description, extensionKey: kCMFormatDescriptionExtension_SampleDescriptionExtensionAtoms) as? [String: Any]
        else { return nil }
        let dimensions = CMVideoFormatDescriptionGetDimensions(description)
        let name: String
        let codecString: String?
        let record: Data?
        switch codec {
        case .hevc:
            name = "hvcC"
            record = atoms[name] as? Data
            codecString = record.flatMap { CodecString.hevc(hvcC: $0) }
        case .h264:
            name = "avcC"
            record = atoms[name] as? Data
            codecString = record.flatMap { CodecString.avc(avcC: $0) }
        }
        guard let record, let codecString else { return nil }
        return Wire.Format(codec: codecString, width: Int(dimensions.width), height: Int(dimensions.height),
                           description: record.base64EncodedString())
    }

    /// The colour the format description signals, for the log.
    static func colour(of description: CMFormatDescription) -> String {
        let keys: [(CFString, String)] = [
            (kCMFormatDescriptionExtension_ColorPrimaries, "primaries"),
            (kCMFormatDescriptionExtension_TransferFunction, "transfer"),
            (kCMFormatDescriptionExtension_YCbCrMatrix, "matrix"),
            (kCMFormatDescriptionExtension_FullRangeVideo, "fullRange"),
        ]
        return keys.map { key, name in
            "\(name) \(CMFormatDescriptionGetExtension(description, extensionKey: key).map { "\($0)" } ?? "unset")"
        }.joined(separator: ", ")
    }

    static func size(of buffer: CVPixelBuffer) -> PixelSize {
        PixelSize(width: CVPixelBufferGetWidth(buffer), height: CVPixelBufferGetHeight(buffer))
    }

    /// A hardware session: real time, no frame reordering, no periodic keyframes, and low-latency
    /// rate control when VideoToolbox grants it for this codec, standard rate control otherwise.
    static func makeSession(size: PixelSize, settings: Settings) throws -> (session: VTCompressionSession, lowLatency: Bool, bitrate: Int) {
        let codecType = settings.codec == .hevc ? kCMVideoCodecType_HEVC : kCMVideoCodecType_H264
        let what = settings.codec == .hevc ? "HEVC" : "H.264"
        var made: VTCompressionSession?
        var lowLatency = false
        var lastStatus: OSStatus = noErr
        for tryLowLatency in [true, false] {
            var spec: [CFString: Any] = [kVTVideoEncoderSpecification_RequireHardwareAcceleratedVideoEncoder: true]
            if tryLowLatency { spec[kVTVideoEncoderSpecification_EnableLowLatencyRateControl] = true }
            var session: VTCompressionSession?
            lastStatus = VTCompressionSessionCreate(
                allocator: nil, width: Int32(size.width), height: Int32(size.height), codecType: codecType,
                encoderSpecification: spec as CFDictionary, imageBufferAttributes: nil, compressedDataAllocator: nil,
                outputCallback: nil, refcon: nil, compressionSessionOut: &session)
            if lastStatus == noErr, let session {
                made = session
                lowLatency = tryLowLatency
                break
            }
        }
        guard let session = made else { throw Failure.create(lastStatus, what) }

        var copied: Unmanaged<CFTypeRef>?
        _ = withUnsafeMutablePointer(to: &copied) {
            VTSessionCopyProperty(session, key: kVTCompressionPropertyKey_UsingHardwareAcceleratedVideoEncoder,
                                  allocator: nil, valueOut: $0)
        }
        if let hardware = copied?.takeRetainedValue(), (hardware as? Bool) == false {
            VTCompressionSessionInvalidate(session)
            throw Failure.notHardware(what)
        }

        let bitrate = settings.bitrate ?? Sizing.defaultBitrate(size: size, fps: settings.fps, codec: settings.codec)
        func set(_ key: CFString, _ value: CFTypeRef, _ name: String) {
            let status = VTSessionSetProperty(session, key: key, value: value)
            if status != noErr { log("encoder: \(name) not taken (\(status))") }
        }
        set(kVTCompressionPropertyKey_RealTime, kCFBooleanTrue, "RealTime")
        set(kVTCompressionPropertyKey_AllowFrameReordering, kCFBooleanFalse, "AllowFrameReordering")
        set(kVTCompressionPropertyKey_ProfileLevel,
            settings.codec == .hevc ? kVTProfileLevel_HEVC_Main_AutoLevel : kVTProfileLevel_H264_High_AutoLevel, "ProfileLevel")
        // Keyframes only at the start, on request and after a format change: never on a clock.
        set(kVTCompressionPropertyKey_MaxKeyFrameInterval, Int32.max as CFNumber, "MaxKeyFrameInterval")
        set(kVTCompressionPropertyKey_MaxKeyFrameIntervalDuration, 0 as CFNumber, "MaxKeyFrameIntervalDuration")
        set(kVTCompressionPropertyKey_ExpectedFrameRate, settings.fps as CFNumber, "ExpectedFrameRate")
        set(kVTCompressionPropertyKey_AverageBitRate, bitrate as CFNumber, "AverageBitRate")
        // The capture's colour, signalled as it is (Capture.swift): sRGB content converted with
        // the BT.709 matrix into video range.
        set(kVTCompressionPropertyKey_ColorPrimaries, kCVImageBufferColorPrimaries_ITU_R_709_2, "ColorPrimaries")
        set(kVTCompressionPropertyKey_TransferFunction, kCVImageBufferTransferFunction_sRGB, "TransferFunction")
        set(kVTCompressionPropertyKey_YCbCrMatrix, kCVImageBufferYCbCrMatrix_ITU_R_709_2, "YCbCrMatrix")
        VTCompressionSessionPrepareToEncodeFrames(session)
        return (session, lowLatency, bitrate)
    }
}
