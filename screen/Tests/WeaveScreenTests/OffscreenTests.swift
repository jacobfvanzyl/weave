import CoreMedia
import CoreVideo
import Foundation
import IOSurface
import ScreenCaptureKit
import ScreenCore
import SurfacePort
import Testing
@testable import WeaveScreen

/// Synthetic IOSurface-backed frames, no running app, screen, display or
/// privacy permission. Only enable the codec test on a Mac with hardware
/// encoding for both formats.
@Suite(.serialized) struct OffscreenTests {
    @MainActor @Test func returningKeepsOnlyWindowsStillOnTheDesktop() async {
        let display = CGRect(x: 1440, y: 900, width: 800, height: 600)
        let home = CGRect(x: 30, y: 20, width: 500, height: 400)
        let windows = (1...4).map { index in
            WindowReturn(id: UInt32(index), pid: Int32(index + 9), original: home) {
                Issue.record("Never resize a window still on the desktop, gone or replaced")
            }
        }
        var observations = 0
        let refused = await WindowReturn.settle(windows, from: display) { id in
            switch id {
            case 1: // The app reported success but left part of the window on the desktop.
                return .init(pid: 10, layer: 0, title: "", bounds: display.offsetBy(dx: 400, dy: 0), onScreen: true)
            case 2: // WindowServer needed a moment to reflect the change.
                observations += 1
                return .init(pid: 11, layer: 0, title: "", bounds: observations == 1 ? display : home, onScreen: true)
            case 3: // Another process reused the number.
                return .init(pid: 500, layer: 0, title: "", bounds: display, onScreen: true)
            default: return nil
            }
        }
        #expect(observations >= 2)
        #expect(refused.remaining == [1])
        #expect(!refused.adjusted)
        let retry = await WindowReturn.settle([windows[0]], from: display) { _ in
            .init(pid: 10, layer: 0, title: "", bounds: home, onScreen: true)
        }
        #expect(retry.remaining.isEmpty)
        #expect(!retry.adjusted)
    }

    @MainActor @Test func returningATileChecksItsSizeAfterItLeavesTheDisplay() async {
        let display = CGRect(x: 1440, y: 900, width: 1170, height: 643)
        let home = CGRect(x: 52, y: 380, width: 580, height: 409)
        var repairs = 0
        let window = WindowReturn(id: 1, pid: 10, original: home) { repairs += 1 }
        // An explicit return and the cleanup of a cancelled capture must both wait for AppKit.
        for cancelled in [false, true] {
            repairs = 0
            let cleanup = Task { @MainActor in
                await WindowReturn.settle([window], from: display) { _ in
                    var frame = home
                    if repairs == 0 { frame.size.height = 593 }
                    return .init(pid: 10, layer: 0, title: "", bounds: frame, onScreen: true)
                }
            }
            if cancelled { cleanup.cancel() }
            let result = await cleanup.value
            #expect(repairs == 1)
            #expect(result.remaining.isEmpty)
            #expect(!result.adjusted)
        }
    }

    @MainActor @Test func returningStopsAtTheAppsSizeLimitAndLeavesOtherWindowsAlone() async {
        let display = CGRect(x: 1440, y: 900, width: 1170, height: 643)
        let home = CGRect(x: 80, y: 60, width: 484, height: 382)
        var attempts: [UInt32] = []
        let windows = (1...5).map { index in
            WindowReturn(id: UInt32(index), pid: 10, original: home) { attempts.append(UInt32(index)) }
        }
        let result = await WindowReturn.settle(windows, from: display) { id in
            var frame = home
            frame.size.height = id == 2 ? 383 : 451
            if id == 3 { frame.origin.x = 800 }
            return .init(pid: id == 4 ? 11 : 10, layer: 0, title: "", bounds: frame, onScreen: id != 5)
        }
        #expect(attempts == [1, 1])
        #expect(result.remaining.isEmpty)
        #expect(result.adjusted)
    }

    @Test func appExclusion() {
        #expect(Windows.isWeave(bundle: "com.veezee.weave"))
        #expect(Windows.isWeave(bundle: "com.veezee.weave.dev"))
        #expect(!Windows.isWeave(bundle: "com.veezee.weaver"))
    }

    @Test func stopWhileStartingRevokesAnyPendingCapture() async {
        let captures = Captures()
        for before in [true, false] {
            #expect(captures.begin(7))
            let start = Task<Void, Never> { try? await Task.sleep(for: .seconds(1)) }
            if before { captures.handle(7, .stop) }
            captures.starting(7, start)
            if !before { captures.handle(7, .stop) }
            #expect(start.isCancelled)
            await start.value
            captures.end(7)
        }
        #expect(captures.begin(8))
        let cli = Task<Int, Never> {
            try? await Task.sleep(for: .seconds(1))
            return Task.isCancelled ? 0 : 1
        }
        captures.starting(8, cli)
        captures.stopAll()
        #expect(await cli.value == 0)
        captures.end(8)
        #expect(!captures.begin(8))
    }

    @Test func waitingForTheWindowListIsBoundedAndCancellable() async throws {
        let gate = OneAtATime()
        await gate.enter()
        await #expect(throws: Windows.ShareableTimeout.self) {
            try await gate.run(timeout: 0.02) { _ in 1 }
        }
        let request = Task { try await gate.run(timeout: 10) { _ in 2 } }
        request.cancel()
        await #expect(throws: CancellationError.self) { try await request.value }
        await gate.leave()
        let result = try await gate.run(timeout: 2) { _ in 3 }
        #expect(result == 3)
    }

    @Test(.enabled(if: ProcessInfo.processInfo.environment["WEAVE_SCREEN_TEST_PRIVATE_API"] == "1"))
    @MainActor func expectedDisplaySelectorsExistWithoutCreatingADisplay() {
        let unavailable = VirtualDisplay.unavailable()
        #expect(unavailable == nil)
        #expect(VirtualDisplay.windowNumberSymbol != nil)
    }

    @Test func desktopConfigurationOmitsTheCursorAndChoosesTheRightSurface() {
        let size = PixelSize(width: 1080, height: 720)
        for encoded in [true, false] {
            let config = WindowStream.configuration(size: size, fps: 30, fullSize: true,
                                                    use: .init(encoding: encoded, surfaces: true))
            #expect(config.width == size.width && config.height == size.height)
            #expect(!config.showsCursor)
            #expect(config.scalesToFit && config.preservesAspectRatio)
            #expect(config.queueDepth == (encoded ? 7 : 4))
            #expect(config.pixelFormat == (encoded ? kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange : kCVPixelFormatType_32BGRA))
        }
    }

    @Test(.enabled(if: ProcessInfo.processInfo.environment["WEAVE_SCREEN_TEST_CODECS"] == "1"))
    func offscreenEncodeResizeAndDecode() throws {
        for codec in [Codec.hevc, Codec.h264] { try exercise(codec) }
    }

    private final class EncodedOutput: @unchecked Sendable {
        let ready = DispatchSemaphore(value: 0)
        let lock = NSLock()
        var stream = Data()
        var failure: String?
        var permits: [DeliveryPermit] = []

        func append(_ result: VideoEncoder.Output) {
            lock.withLock {
                permits.append(result.permit)
                if let format = result.format { stream.append(Wire.formatFrame(format)) }
                stream.append(result.frame)
            }
            ready.signal()
        }

        func fail(_ message: String) {
            lock.withLock { failure = message }
            ready.signal()
        }

        func wait() throws {
            try #require(ready.wait(timeout: .now() + 10) == .success)
            let error = lock.withLock { failure }
            try #require(error == nil, "\(error ?? "")")
        }
    }

    // No hardware required. Holding the work queue simulates a VideoToolbox call
    // that never returns, including the case where session teardown cannot run.
    @Test func stalledEncoderReleasesTheCaptureAndRejectsLateWork() throws {
        let output = EncodedOutput()
        let queue = DispatchQueue(label: "test.weave-screen.stall")
        let encoder = VideoEncoder(settings: .init(codec: .h264, fps: 30), stats: Stats(),
                                   encodeQueue: queue, frameTimeout: .milliseconds(80),
                                   onOutput: { output.append($0) }, onFailure: { output.fail($0) })
        let size = PixelSize(width: 640, height: 480)
        let frame = try makeImage(size: size, brightness: 70)
        queue.suspend()
        defer { queue.resume(); queue.sync {} }
        encoder.beginStream(size: size)
        #expect(encoder.encode(frame, pts: .zero))
        // A newer frame in the mailbox cannot restart the clock on the first.
        #expect(encoder.encode(frame, pts: .zero))
        #expect(output.ready.wait(timeout: .now() + 2) == .success)
        #expect(output.lock.withLock { output.failure?.contains("stalled") == true })
        encoder.beginStream(size: size)
        #expect(!encoder.encode(frame, pts: .zero))
        let done = DispatchSemaphore(value: 0)
        DispatchQueue.global().async { encoder.finish(); done.signal() }
        #expect(done.wait(timeout: .now() + 1) == .success)
        #expect(output.lock.withLock { output.stream.isEmpty })
    }

    @Test func encoderTimeoutIgnoresRetiredFramesAndIdleStreams() throws {
        let output = EncodedOutput()
        let queue = DispatchQueue(label: "test.weave-screen.idle")
        let encoder = VideoEncoder(settings: .init(codec: .h264, fps: 30), stats: Stats(),
                                   encodeQueue: queue, frameTimeout: .milliseconds(80),
                                   onOutput: { output.append($0) }, onFailure: { output.fail($0) })
        let size = PixelSize(width: 640, height: 480)
        let frame = try makeImage(size: size, brightness: 70)
        queue.suspend()
        defer { queue.resume(); queue.sync {} }
        encoder.beginStream(size: size)
        #expect(encoder.encode(frame, pts: .zero))
        encoder.suspend()
        encoder.beginStream(size: size)
        #expect(output.ready.wait(timeout: .now() + .milliseconds(220)) == .timedOut)
        #expect(encoder.encode(frame, pts: .zero))
        encoder.suspend()
        #expect(output.ready.wait(timeout: .now() + .milliseconds(220)) == .timedOut)
    }

    @Test(.enabled(if: ProcessInfo.processInfo.environment["WEAVE_SCREEN_TEST_CODECS"] == "1"))
    func aStillPictureStaysCurrentUntilAnActualFrameStalls() throws {
        let size = PixelSize(width: 640, height: 480)
        let image = try makeImage(size: size, brightness: 180)
        let output = EncodedOutput()
        let queue = DispatchQueue(label: "test.weave-screen.still")
        let encoder = VideoEncoder(settings: .init(codec: .hevc, fps: 30), stats: Stats(),
                                   encodeQueue: queue, frameTimeout: .seconds(1),
                                   onOutput: { output.append($0) }, onFailure: { output.fail($0) })
        defer { encoder.finish() }
        encoder.beginStream(size: size)
        #expect(encoder.encode(image, pts: .zero))
        try output.wait()
        let permit = try #require(output.lock.withLock { output.permits.first })
        // No work pending after the first picture. Waiting longer than the
        // deadline must not revoke the viewer or discard the cached picture.
        #expect(output.ready.wait(timeout: .now() + 1.25) == .timedOut)
        #expect(permit.allows())
        encoder.requestKeyframe()
        try output.wait()
        queue.suspend()
        defer { queue.resume(); queue.sync {} }
        #expect(encoder.encode(image, pts: .zero))
        #expect(output.ready.wait(timeout: .now() + 3) == .success)
        #expect(!permit.allows())
        #expect(output.lock.withLock { output.permits.count == 2 && output.failure != nil })
    }

    private func exercise(_ codec: Codec) throws {
        let output = EncodedOutput()
        let encoder = VideoEncoder(settings: .init(codec: codec, fps: 30), stats: Stats(),
                                   onOutput: { output.append($0) }, onFailure: { output.fail($0) })
        defer { encoder.finish() }
        let sizes = [PixelSize(width: 640, height: 480), PixelSize(width: 480, height: 640)]
        for (index, size) in sizes.enumerated() {
            if index > 0 { encoder.suspend() }
            encoder.beginStream(size: size)
            let image = try makeImage(size: size, brightness: UInt8(70 + index * 60))
            try markCorners(image)
            encoder.encode(image, pts: CMClockGetTime(CMClockGetHostTimeClock()))
            try output.wait()
            encoder.requestKeyframe()
            try output.wait()
        }
        let frames = output.lock.withLock { output.stream }
        let report = Verify.inspect(frames)
        #expect(report.problems.isEmpty, "\(report.problems)")
        #expect(report.formats == 2)
        #expect(report.frames == 4)
        #expect(report.keyframes == 4)
        #expect(report.decoded == 4)

        // Only the two synthetic surfaces above. The app's optional browser check replays
        // this exact encoder output through WebCodecs, including the change of dimensions.
        if let directory = ProcessInfo.processInfo.environment["WEAVE_SCREEN_TEST_VIDEO_DIR"], !directory.isEmpty {
            let root = URL(fileURLWithPath: directory, isDirectory: true)
            try frames.write(to: root.appendingPathComponent(codec.rawValue + ".bin"), options: .withoutOverwriting)
        }
    }

    @Test(.enabled(if: ProcessInfo.processInfo.environment["WEAVE_SCREEN_TEST_CODECS"] == "1"))
    func encodingResumesOnlyWithNewVideoRangePixelsEvenAtTheSameSize() throws {
        let size = PixelSize(width: 640, height: 480)
        let old = try makeImage(size: size, brightness: 50)
        let bgra = try makeImage(size: size, brightness: 80, format: kCVPixelFormatType_32BGRA)
        let fresh = try makeImage(size: size, brightness: 180)
        for codec in [Codec.hevc, Codec.h264] {
            let output = EncodedOutput()
            let encoder = VideoEncoder(settings: .init(codec: codec, fps: 30), stats: Stats(),
                                       onOutput: { output.append($0) }, onFailure: { output.fail($0) })
            defer { encoder.finish() }
            encoder.beginStream(size: size)
            #expect(encoder.encode(old, pts: .zero))
            try output.wait()
            let permit = try #require(output.lock.withLock { output.permits.first })
            #expect(permit.allows())
            encoder.suspend()
            #expect(!permit.allows())
            #expect(!encoder.encode(old, pts: .zero))
            encoder.requestKeyframe()
            encoder.beginStream(size: size)
            encoder.requestKeyframe()
            #expect(!encoder.encode(bgra, pts: .zero))
            #expect(output.ready.wait(timeout: .now() + 0.05) == .timedOut)
            #expect(encoder.encode(fresh, pts: .zero))
            try output.wait()
            let report = Verify.inspect(output.lock.withLock { output.stream })
            #expect(report.problems.isEmpty, "\(report.problems)")
            #expect(report.formats == 2 && report.frames == 2 && report.keyframes == 2 && report.decoded == 2)
        }
    }

    @Test func withdrawnAccessSuppressesQueuedFormatsAndFrames() throws {
        let pipe = Pipe()
        let writer = Output(fd: pipe.fileHandleForWriting.fileDescriptor)
        let sink = Sink(output: writer, id: nil, stats: Stats())
        let session = DeliveryPermit()
        let access = DeliveryPermit { session.allows() }
        #expect(access.allows())
        sink.sendControl(Data([1]), allowed: { access.allows() })
        let queued = sink.sendVideo(Data([2]), keyframe: true, allowed: { access.allows() })
        #expect(queued)
        writer.send(Data([4]), allowed: { access.allows() }, fallback: Data([0]))
        session.revoke()
        sink.sendControl(Data([3]))
        writer.start()
        writer.finish()
        try pipe.fileHandleForWriting.close()
        let data = try pipe.fileHandleForReading.readToEnd()
        #expect(data == Data([0, 3]))
        #expect(!access.allows())
    }

    @Test func aPausedSurfaceAnnouncementCanBeRetriedOnlyOnceWhileAuthorized() throws {
        for revoked in [true, false] {
            let access = DeliveryPermit()
            let offered = try Surfaces.start(stats: Stats(), capture: 11, access: access).get()
            defer { offered.stop() }
            let pipe = Pipe()
            let writer = Output(fd: pipe.fileHandleForWriting.fileDescriptor)
            let sink = Sink(output: writer, id: 11, stats: Stats())
            offered.announce(to: sink)
            access.pause()
            let processed = DispatchSemaphore(value: 0)
            writer.send(Serve.endFrame(5, code: 0), allowed: { processed.signal(); return true })
            writer.start()
            try #require(processed.wait(timeout: .now() + 2) == .success)
            if revoked { access.revoke() }
            access.resume()
            offered.announce(to: sink)
            offered.announce(to: sink)
            writer.finish()
            try pipe.fileHandleForWriting.close()
            let frames = try Serve.parse(pipe.fileHandleForReading.readToEnd() ?? Data())
            #expect(frames.map(\.id) == (revoked ? [5] : [5, 11]))
            if !revoked {
                let event = try #require(frames.last)
                #expect(event.kind == Wire.Kind.event.rawValue)
                let object = try JSONDecoder().decode([String: String].self, from: event.payload)
                #expect(object["type"] == "surfaces")
                #expect(object["service"] == offered.service)
            }
        }
    }

    @Test(.enabled(if: ProcessInfo.processInfo.environment["WEAVE_SCREEN_TEST_CODECS"] == "1"))
    func suspensionWhileACallbackIsBlockedRetiresItsWholeMailbox() throws {
        let size = PixelSize(width: 640, height: 480)
        let old = try makeImage(size: size, brightness: 20)
        let pending = try makeImage(size: size, brightness: 90)
        let fresh = try makeImage(size: size, brightness: 180)
        let first = Once()
        let inside = DispatchSemaphore(value: 0)
        let proceed = DispatchSemaphore(value: 0)
        let output = EncodedOutput()
        let encoder = VideoEncoder(settings: .init(codec: .h264, fps: 30), stats: Stats(), onOutput: { result in
            if first.claim() {
                inside.signal()
                _ = proceed.wait(timeout: .now() + 10)
            }
            if result.permit.allows() { output.append(result) }
        }, onFailure: { output.fail($0) })
        defer { proceed.signal(); encoder.finish() }
        encoder.beginStream(size: size)
        try #require(encoder.encode(old, pts: .zero))
        try #require(inside.wait(timeout: .now() + 10) == .success)
        try #require(encoder.encode(pending, pts: .zero))
        encoder.requestKeyframe()
        encoder.suspend()
        encoder.beginStream(size: size)
        proceed.signal()
        try #require(encoder.encode(fresh, pts: CMTime(seconds: 1, preferredTimescale: 1_000_000)))
        try output.wait()
        let report = Verify.inspect(output.lock.withLock { output.stream })
        #expect(report.problems.isEmpty, "\(report.problems)")
        #expect(report.formats == 1 && report.frames == 1 && report.keyframes == 1 && report.decoded == 1)
        #expect(report.firstTimestamp == 1_000_000)
    }

    @Test(arguments: [false, true])
    func eachLocalHandoffChecksOnceAndTheNextFrameNeedsItsOwnGrant(alsoEncoding: Bool) throws {
        let image = try makeImage(size: .init(width: 128, height: 96), brightness: 80)
        let first = Once()
        let access = DeliveryPermit { first.claim() }
        let offered = try Surfaces.start(stats: Stats(), capture: 44, access: access).get()
        defer { offered.stop() }
        var receive: mach_port_t = 0
        try #require(wsp_subscribe(offered.service, &receive) == KERN_SUCCESS)
        defer { wsp_destroy(receive) }
        let deadline = Date().addingTimeInterval(2)
        while !offered.subscribed && Date() < deadline { Thread.sleep(forTimeInterval: 0.005) }
        try #require(offered.subscribed)

        var got: Unmanaged<IOSurfaceRef>?
        var sequence: UInt64 = 0
        var captured: UInt64 = 0
        try #require(offered.send(image, pts: .zero, alsoEncoding: alsoEncoding))
        try #require(wsp_next_surface(receive, 1000, &got, &sequence, &captured) == KERN_SUCCESS)
        let received = try #require(got?.takeRetainedValue())
        #expect(IOSurfaceGetWidth(received) == 128 && sequence == 1)
        #expect(!access.invalidated)
        #expect(!offered.send(image, pts: .zero, alsoEncoding: alsoEncoding))
        #expect(access.invalidated)
        #expect(wsp_next_surface(receive, 50, &got, &sequence, &captured) == MACH_RCV_TIMED_OUT)
    }

    @Test func aSharedCaptureWithoutSurfaceBackingStillChecksVideoAdmission() throws {
        var pixelBuffer: CVPixelBuffer?
        try #require(CVPixelBufferCreate(kCFAllocatorDefault, 128, 96,
                                        kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange,
                                        nil, &pixelBuffer) == kCVReturnSuccess)
        let buffer = try #require(pixelBuffer)
        try #require(CVPixelBufferGetIOSurface(buffer) == nil)
        let first = Once()
        let access = DeliveryPermit { first.claim() }
        let offered = try Surfaces.start(stats: Stats(), capture: 45, access: access).get()
        defer { offered.stop() }
        #expect(!offered.send(buffer, pts: .zero))
        offered.pause()
        #expect(!offered.send(buffer, pts: .zero, alsoEncoding: true))
        offered.resume()
        #expect(offered.send(buffer, pts: .zero, alsoEncoding: true))
        #expect(!offered.send(buffer, pts: .zero, alsoEncoding: true))
        #expect(access.invalidated)
    }

    @Test func aSubscriberJoiningDuringASiblingResizeOnlyReceivesAStillAfterReverification() throws {
        let image = try makeImage(size: .init(width: 128, height: 96), brightness: 80)
        for revoked in [true, false] {
            let pause = DisplayPause()
            let access = DeliveryPermit(display: pause)
            let offered = try Surfaces.start(stats: Stats(), capture: 43, access: access).get()
            defer { offered.stop() }
            pause.onResume { [weak offered] in offered?.replayIfNeeded() }
            try #require(offered.send(image, pts: .zero))
            pause.begin()
            var receive: mach_port_t = 0
            try #require(wsp_subscribe(offered.service, &receive) == KERN_SUCCESS)
            defer { wsp_destroy(receive) }
            let deadline = Date().addingTimeInterval(2)
            while !offered.subscribed && Date() < deadline { Thread.sleep(forTimeInterval: 0.005) }
            try #require(offered.subscribed)
            var got: Unmanaged<IOSurfaceRef>?
            var sequence: UInt64 = 0
            var captured: UInt64 = 0
            #expect(wsp_next_surface(receive, 50, &got, &sequence, &captured) == MACH_RCV_TIMED_OUT)
            if revoked { access.revoke() }
            pause.end()
            if !revoked {
                try #require(wsp_next_surface(receive, 1000, &got, &sequence, &captured) == KERN_SUCCESS)
                let received = try #require(got?.takeRetainedValue())
                #expect(IOSurfaceGetWidth(received) == 128 && sequence == 1)
            }
            offered.replayIfNeeded()
            #expect(wsp_next_surface(receive, 50, &got, &sequence, &captured) == MACH_RCV_TIMED_OUT)
        }
    }

    @Test func aLateSurfaceSubscriberCannotReplayARevokedOrResizingDesktop() throws {
        let image = try makeImage(size: .init(width: 128, height: 96), brightness: 80)
        for revoked in [true, false] {
            let access = DeliveryPermit()
            let offered = try Surfaces.start(stats: Stats(), capture: 42, access: access).get()
            defer { offered.stop() }
            try #require(offered.send(image, pts: .zero))
            if revoked { access.revoke() } else { offered.pause() }
            #expect(!offered.send(image, pts: .zero))
            var receive: mach_port_t = 0
            let result = wsp_subscribe(offered.service, &receive)
            try #require(result == KERN_SUCCESS)
            defer { wsp_destroy(receive) }
            let deadline = Date().addingTimeInterval(2)
            while !offered.subscribed && Date() < deadline { Thread.sleep(forTimeInterval: 0.005) }
            try #require(offered.subscribed)
            var got: Unmanaged<IOSurfaceRef>?
            var sequence: UInt64 = 0
            var captured: UInt64 = 0
            #expect(wsp_next_surface(receive, 50, &got, &sequence, &captured) == MACH_RCV_TIMED_OUT)
            offered.resume()
            if revoked {
                #expect(!offered.send(image, pts: .zero))
            } else {
                let next = try makeImage(size: .init(width: 96, height: 128), brightness: 120)
                #expect(offered.send(next, pts: .zero))
                try #require(wsp_next_surface(receive, 1000, &got, &sequence, &captured) == KERN_SUCCESS)
                let received = try #require(got?.takeRetainedValue())
                #expect(IOSurfaceGetWidth(received) == 96 && sequence == 2)
            }
            offered.stop()
            #expect(!offered.send(image, pts: .zero))
        }
    }

    /// Colour and orientation references for the app's WebCodecs check.
    /// Even offsets and widths keep each 2 × 2 group on one CbCr sample.
    private func markCorners(_ buffer: CVPixelBuffer) throws {
        try #require(CVPixelBufferGetPixelFormatType(buffer) == kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange)
        let width = CVPixelBufferGetWidth(buffer)
        let height = CVPixelBufferGetHeight(buffer)
        try #require(width >= 192 && height >= 192 && width % 16 == 0 && height % 16 == 0)
        try #require(CVPixelBufferLockBaseAddress(buffer, []) == kCVReturnSuccess)
        defer { CVPixelBufferUnlockBaseAddress(buffer, []) }
        let luma = try #require(CVPixelBufferGetBaseAddressOfPlane(buffer, 0))
        let chroma = try #require(CVPixelBufferGetBaseAddressOfPlane(buffer, 1))
        let lumaStride = CVPixelBufferGetBytesPerRowOfPlane(buffer, 0)
        let chromaStride = CVPixelBufferGetBytesPerRowOfPlane(buffer, 1)
        // BT.709 video range. Top left to bottom right in reading order.
        let patches: [(y: Int32, cb: UInt8, cr: UInt8)] = [
            (63, 102, 240), (173, 42, 26), (32, 240, 118), (219, 16, 138),
        ]
        for (index, colour) in patches.enumerated() {
            let left = (index.isMultiple(of: 2) ? 1 : 7) * width / 8 - 24
            let top = (index < 2 ? 1 : 7) * height / 8 - 24
            for row in top..<(top + 48) {
                memset(luma.advanced(by: row * lumaStride + left), colour.y, 48)
                if row.isMultiple(of: 2) {
                    let start = row / 2 * chromaStride + left
                    for column in stride(from: 0, to: 48, by: 2) {
                        chroma.storeBytes(of: colour.cb, toByteOffset: start + column, as: UInt8.self)
                        chroma.storeBytes(of: colour.cr, toByteOffset: start + column + 1, as: UInt8.self)
                    }
                }
            }
        }
    }

    private func makeImage(size: PixelSize, brightness: UInt8,
                           format: OSType = kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange) throws -> CVPixelBuffer {
        var pixelBuffer: CVPixelBuffer?
        let options = [kCVPixelBufferIOSurfacePropertiesKey: [:] as CFDictionary] as CFDictionary
        let status = CVPixelBufferCreate(kCFAllocatorDefault, size.width, size.height,
                                         format, options, &pixelBuffer)
        try #require(status == kCVReturnSuccess)
        let buffer = try #require(pixelBuffer)
        try #require(CVPixelBufferLockBaseAddress(buffer, []) == kCVReturnSuccess)
        defer { CVPixelBufferUnlockBaseAddress(buffer, []) }
        for plane in 0..<CVPixelBufferGetPlaneCount(buffer) {
            let base = try #require(CVPixelBufferGetBaseAddressOfPlane(buffer, plane))
            let count = CVPixelBufferGetBytesPerRowOfPlane(buffer, plane) * CVPixelBufferGetHeightOfPlane(buffer, plane)
            memset(base, plane == 0 ? Int32(brightness) : 128, count)
        }
        return buffer
    }
}
