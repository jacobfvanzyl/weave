import ApplicationServices
import CoreGraphics
import CoreMedia
import Foundation
import ScreenCaptureKit
import ScreenCore

/// One window or dedicated desktop, from its first frame until `stop` arrives, the source goes away or
/// something fails: `capture` runs one, a serving helper any number (`Server`). Its commands come
/// from whoever runs it (`handle`), once it is ready for them.
///
/// Little runs on a clock while the window is still. ScreenCaptureKit delivers a frame only when
/// the window changes. Its size comes with each frame. The window owner is verified on delivery,
/// and title changes are reported at most once a second (a new title repaints the title bar, which is
/// a frame). The one clock is `closeWatch`: ScreenCaptureKit on macOS 27 neither stops a window's
/// stream nor marks a frame stopped when the window closes (measured: frames just cease), and
/// there is no public notification of a window closing without Accessibility, so the window server
/// is asked every two seconds whether the window still exists. `--stats` adds a timer of its own.
final class CaptureController: @unchecked Sendable {
    enum StopReason {
        case requested
        case closed
        case broken
        case failed(String)
    }

    private let options: CaptureOptions
    private let windowID: CGWindowID
    private let stats: Stats
    private let sink: Sink
    private let stream: WindowStream
    private var encoder: VideoEncoder!
    private let control = DispatchQueue(label: "weave-screen.control", qos: .userInitiated)

    // Under `lock`.
    private let lock = NSLock()
    private var box: PixelSize?
    private var geometry: FrameGeometry
    private var title: String
    private var outputSize: PixelSize
    private var restartGeneration = 0
    private var restartTask: Task<Void, Never>?
    private var restartAgain = false
    private var lastLiveCheck = 0.0
    private var liveCheckScheduled = false
    private var stopReason: StopReason?
    private var closeWatch: DispatchSourceTimer?
    private var waiter: CheckedContinuation<StopReason, Never>?
    /// `--virtual-display`: the window's display, until it is lost; and the latest resize waiting
    /// for the stage, which takes one at a time.
    private var stage: Stage?
    private var stageResize: (box: PixelSize, scale: Double?)?
    private var stageTask: Task<Void, Never>?
    /// Borrowed from the assignment. Only a temporary stage is released
    /// when this controller stops.
    private let appWindow: AppWindowView?
    private var appResize: (box: PixelSize, scale: Double?)?
    private let desktop: DedicatedDesktop?
    private var desktopResize: (box: PixelSize, scale: Double?, stamp: DesktopReadiness.Stamp)?
    private var picture: DesktopReadiness.Stamp?
    private let access: DeliveryPermit
    private let displayEvent: Wire.Display?
    /// `--surfaces`: the surfaces offered to the weave app on this Mac, or why they aren't.
    private let surfaces: Result<Surfaces, Surfaces.Failure>?
    /// Under `lock`: whether frames are encoded (`--no-encode` and `encode`), and what the running
    /// stream was configured for, which a restart brings in line.
    private var encoding: Bool
    private var encodingChanged = false
    private var running: WindowStream.Use
    /// The window's app, which input is posted to, and the poster, made before stdin is read.
    private let pid: pid_t
    private var input: InputPoster?

    /// Starts the capture, writing to `sink`, and returns once it has stopped, with the exit code.
    /// `ready` is given the controller once it takes commands; it never is when the capture
    /// couldn't start.
    static func run(_ options: CaptureOptions, sink: Sink, appWindow: AppWindowView? = nil,
                    ready: @escaping @Sendable (CaptureController) -> Void) async -> Exit {
        guard !Task.isCancelled else { return .ok }
        guard options.binding == appWindow?.key else { return .notFound }
        guard CGPreflightScreenCaptureAccess() else {
            appWindow?.invalidate()
            log("Screen Recording permission is not granted")
            return .permission
        }
        guard !Stage.isLocked() else {
            appWindow?.invalidate()
            sink.sendControl(Wire.eventFrame(.error(message: "Unlock this Mac before sharing a Screen.")))
            return .failure
        }
        // kCGNullWindowID is reserved. It must never reach a window lookup,
        // an existing display selector or the ordinary window fallback.
        if options.window == kCGNullWindowID {
            guard options.desktop, let box = options.box else { return .usage }
            guard !Task.isCancelled else { return .ok }
            do {
                let (desktop, source) = try await DedicatedDesktop.make(box: box, scale: options.scale, fps: options.fps, sink: sink)
                guard !Task.isCancelled else { await desktop.release(); return .ok }
                let controller = CaptureController(options: options, window: nil, filter: source.filter.value, geometry: source.geometry,
                                                   sink: sink, stage: nil, displayEvent: source.display, desktop: desktop)
                return await controller.capture(ready: ready)
            } catch {
                if Task.isCancelled { return .ok }
                let message = (error as? StageFailure)?.description ?? "The dedicated display couldn't start. No other screen was shared."
                sink.sendControl(Wire.eventFrame(.error(message: message)))
                return Permissions.isDenied(error) ? .permission : .failure
            }
        }
        if let appWindow, !(await appWindow.ready()) { return cannotStart(appWindow, sink: sink) }
        let content: SCShareableContent
        do {
            content = try await Windows.shareable(excludingDesktop: false)
        } catch {
            if Task.isCancelled { return .ok }
            if Permissions.isDenied(error) || Stage.isLocked() || !CGPreflightScreenCaptureAccess() { appWindow?.invalidate() }
            log("could not list windows: \(error.localizedDescription)")
            return Permissions.isDenied(error) ? .permission : .failure
        }
        guard !Task.isCancelled else { return .ok }
        guard !Stage.isLocked(), CGPreflightScreenCaptureAccess() else {
            appWindow?.invalidate()
            return .permission
        }
        guard let window = content.windows.first(where: { $0.windowID == options.window }), Windows.eligible(window),
              options.pid == nil || window.owningApplication?.processID == options.pid,
              appWindow == nil || window.isOnScreen else {
            appWindow?.invalidate()
            log("no window \(options.window)")
            return .notFound
        }
        let filter = SCContentFilter(desktopIndependentWindow: window)
        let scale = Double(filter.pointPixelScale)
        let points = filter.contentRect.size.width > 0 ? filter.contentRect.size : window.frame.size
        var geometry = FrameGeometry(width: points.width, height: points.height, scale: scale > 0 ? scale : 1)

        // The window moves onto its own display before the capture starts; the window filter
        // follows it there. A stop while staging cancels pending AX writes.
        // The helper stays alive until cleanup has put any moved window back.
        var stage: Stage?
        var displayEvent: Wire.Display?
        if let appWindow {
            guard let box = options.box,
                  let placed = await appWindow.resize(box: box, scale: options.scale), await appWindow.ready() else {
                return cannotStart(appWindow, sink: sink)
            }
            displayEvent = placed.event
            geometry = FrameGeometry(width: Double(placed.window.width), height: Double(placed.window.height), scale: Double(placed.scale))
        } else if options.virtualDisplay, let box = options.box {
            let result = await Stage.prepare(windowID: window.windowID, pid: window.owningApplication?.processID ?? 0,
                                             box: box, scale: options.scale, fps: options.fps)
            switch result {
            case .success(let (staged, placed)):
                stage = staged
                displayEvent = placed.event
                geometry = FrameGeometry(width: Double(placed.window.width), height: Double(placed.window.height), scale: Double(placed.scale))
                log("window \(window.windowID) is on virtual display \(placed.displayID): \(placed.pixels) px at \(placed.scale)x, window \(placed.window) pt\(placed.fitted ? "" : " (not the size asked for)")")
            case .failure(let failure):
                log(failure.description)
                displayEvent = .off(failure.description)
            }
        }

        if Task.isCancelled {
            await stage?.release()
            return .ok
        }
        let controller = CaptureController(options: options, window: window, filter: filter, geometry: geometry, sink: sink,
                                           stage: stage, displayEvent: displayEvent, appWindow: appWindow)
        return await controller.capture(ready: ready)
    }

    /// Only an ended assignment may tell the Host to retire the window.
    /// A slow previous viewer or a busy display can be retried in place.
    private static func cannotStart(_ view: AppWindowView, sink: Sink) -> Exit {
        if view.assignmentEnded { return .notFound }
        if Task.isCancelled || view.stopping { return .ok }
        sink.sendControl(Wire.eventFrame(.error(message: "The Mac is still arranging this window. Try again.")))
        return .failure
    }

    private init(options: CaptureOptions, window: SCWindow?, filter: SCContentFilter, geometry: FrameGeometry, sink: Sink,
                 stage: Stage?, displayEvent: Wire.Display?, desktop: DedicatedDesktop? = nil, appWindow: AppWindowView? = nil) {
        self.options = options
        self.stage = stage
        self.appWindow = appWindow
        self.desktop = desktop
        self.picture = desktop?.readiness.current
        let identity = desktop?.identity
        let pid = window?.owningApplication?.processID ?? 0
        self.access = appWindow?.captureAccess() ?? DeliveryPermit {
            guard CGPreflightScreenCaptureAccess() else { return false }
            if let identity { return identity.permitsDesktop }
            return !Stage.isLocked() && pid > 0 && Windows.live(options.window)?.pid == pid
        }
        self.displayEvent = displayEvent
        self.windowID = options.window
        self.pid = pid
        self.box = options.box
        self.geometry = geometry
        self.title = desktop != nil ? "Virtual Desktop" : window?.title ?? ""
        self.outputSize = Sizing.outputSize(pointsWidth: geometry.width, pointsHeight: geometry.height, scale: geometry.scale, box: options.box)
        self.sink = sink
        self.stats = sink.stats
        self.stream = WindowStream(filter: filter, stats: stats)
        self.surfaces = options.surfaces ? Surfaces.start(stats: stats, capture: sink.id, access: access) : nil
        self.encoding = options.encode || !options.surfaces
        self.running = WindowStream.Use(encoding: self.encoding, surfaces: options.surfaces)
        self.encoder = VideoEncoder(
            settings: .init(codec: options.codec, fps: options.fps, bitrate: options.bitrate), stats: stats,
            onOutput: { [weak self] output in self?.encoded(output) },
            onFailure: { [weak self] message in self?.stop(.failed(message)) })
    }

    /// Never announce a title or a surface capability after a lock, permission
    /// change or stop that happened while this source was being prepared.
    private func announce() async {
        guard await mayStartStream() else { return }
        guard CGPreflightScreenCaptureAccess() else { return stop(.failed("Screen Recording permission was withdrawn.")) }
        sendWindowEvent()
        if let displayEvent { sink.sendControl(Wire.eventFrame(.display(displayEvent))) }
        appWindow?.displayPause.onResume { [weak self] in
            self?.control.async { [weak self] in self?.resumeAfterDisplayChange() }
        }
        switch surfaces {
        case .success(let offered)?:
            offered.announce(to: sink)
        case .failure(let failure)?:
            log(failure.message)
            sink.sendControl(Wire.eventFrame(.surfaces(service: nil, error: failure.message)))
        case nil: break
        }
    }

    /// Another display can interrupt the first surface subscription or
    /// suppress a reference frame. Refresh the verified output without
    /// rebuilding the stream or turning on an encoder for a local viewer.
    private func resumeAfterDisplayChange() {
        guard mayCapture() else { return }
        sendWindowEvent()
        if case .success(let offered)? = surfaces {
            offered.announce(to: sink)
            offered.replayIfNeeded()
        }
        if locked({ encoding }) {
            encoder.resendFormat()
            encoder.requestKeyframe()
        }
    }

    private func capture(ready: @Sendable (CaptureController) -> Void) async -> Exit {
        await withTaskCancellationHandler {
            await runCapture(ready: ready)
        } onCancel: {
            // Even while startCapture() is suspended, stop must revoke
            // callbacks and surface replay synchronously.
            self.stop(.requested)
        }
    }

    private func runCapture(ready: @Sendable (CaptureController) -> Void) async -> Exit {
        sink.onNeedKeyframe = { [weak self] in self?.encoder.requestKeyframe() }
        sink.onBroken = { [weak self] in self?.stop(.broken) }
        if Task.isCancelled { stop(.requested) }
        await announce()
        if let stage {
            await MainActor.run { stage.onLost = { [weak self] reason in self?.stageLost(reason) } }
        }
        if let desktop, locked({ stopReason == nil }) {
            await desktop.start(access: access, picture: { [weak self] in
                guard let self else { return PixelSize(width: 0, height: 0) }
                return self.locked { self.outputSize }
            }, lost: { [weak self] in self?.stop(.failed("The dedicated display is unavailable. Sharing has stopped.")) })
        }

        stream.onFrame = { [weak self] buffer, pts, geometry in self?.captured(buffer, pts: pts, geometry: geometry) }
        stream.onStopped = { [weak self] error in self?.streamStopped(error) }
        let size = outputSize
        locked { if encoding, stopReason == nil { encoder.beginStream(size: size) } }
        if Task.isCancelled { stop(.requested) }
        if await mayStartStream() {
            do {
                try await stream.start(size: size, fps: options.fps, fullSize: size == fullSize(), use: locked { running })
                log("capturing \(desktop == nil ? "window \(windowID)" : "virtual desktop")\(sink.id.map { " (capture \($0))" } ?? "") at \(size), \(options.codec.rawValue), up to \(options.fps) fps")
            } catch {
                if Permissions.isDenied(error) { appWindow?.invalidate() }
                stop(.failed("could not start capture: \(error.localizedDescription)"))
            }
        }

        if Task.isCancelled { stop(.requested) }
        if locked({ stopReason == nil }) {
            if desktop == nil {
                startCloseWatch()
                startInput()
            }
            if options.stats { stats.startPrinting() }
            ready(self)
        }
        if let seconds = options.seconds {
            control.asyncAfter(deadline: .now() + seconds) { [weak self] in self?.stop(.requested) }
        }

        let stopped = await waitForStop()
        input?.finish()
        closeWatch?.cancel()
        let restart = locked { restartTask }
        restart?.cancel()
        await restart?.value
        let resizing = locked { stageTask }
        await resizing?.value
        await stream.stop()
        // The window goes back before anything else, so it is off the person's screen no longer
        // than it must be.
        if let stage = locked({ () -> Stage? in let s = self.stage; self.stage = nil; return s }) {
            await stage.release()
        }
        await desktop?.release()
        encoder.finish()
        stats.stopPrinting()
        // Either the frame check or the parked-window watcher may notice
        // a closed App window first. Both must retire the Host assignment.
        // A viewer disconnect alone never ends an assignment.
        let reason: StopReason = appWindow?.assignmentEnded == true ? .closed : stopped
        switch reason {
        case .closed: sink.sendControl(Wire.eventFrame(.closed))
        case .failed(let message):
            log(message)
            sink.sendControl(Wire.eventFrame(.error(message: message)))
        case .requested, .broken: break
        }
        sink.finish()
        if case .failed = reason { return .failure }
        return .ok
    }

    // MARK: Frames

    /// Re-check before handing off pixels, including a queued encoder result.
    /// The desktop watcher also checks while the picture is still.
    private func mayCapture() -> Bool {
        guard locked({ stopReason == nil }) else { return false }
        return checkAccess(access.allows())
    }

    private func mayStartStream() async -> Bool {
        guard locked({ stopReason == nil }) else { return false }
        return checkAccess(await access.whenStable())
    }

    private func checkAccess(_ allowed: Bool) -> Bool {
        if !allowed && access.invalidated {
            stop(.failed("Screen Recording, the unlocked session or the shared display is no longer available."))
        }
        return allowed
    }

    /// Capture queue.
    private func captured(_ buffer: CVPixelBuffer, pts: CMTime, geometry new: FrameGeometry?) {
        let (stopping, encode, stamp) = locked { (stopReason != nil, encoding, picture) }
        guard !stopping, stamp == desktop?.readiness.current else { return }
        if encode {
            guard checkAccess(access.allows()) else { return }
            encoder.encode(buffer, pts: pts)
        }
        // The local path checks permission at the actual surface handoff.
        // Avoid another synchronous TCC and window lookup for the same send.
        if case .success(let offered)? = surfaces {
            let sent = offered.send(buffer, pts: pts)
            if !encode {
                guard checkAccess(sent) else { return }
                if let stamp { desktop?.presented(stamp) }
            }
        } else if !encode, !mayCapture() {
            return
        }
        guard desktop == nil else { return }

        let now = ProcessInfo.processInfo.systemUptime
        lock.lock()
        var changed = false
        var restart = false
        if let new, abs(new.width - geometry.width) > 0.5 || abs(new.height - geometry.height) > 0.5 || new.scale != geometry.scale {
            geometry = new
            changed = true
            let target = Sizing.outputSize(pointsWidth: new.width, pointsHeight: new.height, scale: new.scale, box: box)
            restart = target != outputSize
        }
        var checkNow = false
        if now - lastLiveCheck >= 1 {
            lastLiveCheck = now
            checkNow = true
        } else if !liveCheckScheduled {
            liveCheckScheduled = true
            let delay = lastLiveCheck + 1 - now
            control.asyncAfter(deadline: .now() + delay) { [weak self] in self?.deferredLiveCheck() }
        }
        lock.unlock()

        if changed { sendWindowEvent() }
        // A window being dragged larger changes size every frame: restart once it settles.
        if restart { scheduleRestart(after: 0.25) }
        if checkNow { checkLive() }
    }

    /// Every two seconds, with a second's leeway so the system can coalesce it: is the window
    /// still there, and has its title changed? One call to the window server for one window.
    private func startCloseWatch() {
        let timer = DispatchSource.makeTimerSource(queue: control)
        timer.schedule(deadline: .now() + 2, repeating: 2, leeway: .seconds(1))
        timer.setEventHandler { [weak self] in self?.checkLive() }
        timer.resume()
        closeWatch = timer
    }

    private func deferredLiveCheck() {
        lock.lock()
        liveCheckScheduled = false
        lastLiveCheck = ProcessInfo.processInfo.systemUptime
        lock.unlock()
        checkLive()
    }

    /// The window's title, from the window server; and whether the window is still there.
    private func checkLive() {
        guard mayCapture() else { return }
        guard CGPreflightScreenCaptureAccess() else { return stop(.failed("Screen Recording permission was withdrawn.")) }
        guard let live = Windows.live(windowID), live.pid == pid else {
            appWindow?.invalidate()
            return stop(.closed)
        }
        locked { input }?.refreshPermission()
        lock.lock()
        let changed = live.title != title
        title = live.title
        lock.unlock()
        if changed { sendWindowEvent() }
    }

    private func sendWindowEvent() {
        lock.lock()
        let event = Wire.Event.window(title: title, width: geometry.width, height: geometry.height, scale: geometry.scale)
        lock.unlock()
        sink.sendControl(Wire.eventFrame(event), allowed: { [access] in access.allows() })
    }

    /// VideoToolbox's thread, one frame at a time.
    private func encoded(_ output: VideoEncoder.Output) {
        let stamp = locked { picture }
        guard output.permit.allows(), stamp == desktop?.readiness.current, mayCapture() else { return }
        let allowed: @Sendable () -> Bool = { [access, permit = output.permit] in
            permit.allows() && access.allows()
        }
        if let format = output.format { sink.sendControl(Wire.formatFrame(format), allowed: allowed) }
        if sink.sendVideo(output.frame, keyframe: output.keyframe, allowed: allowed),
           output.keyframe, output.permit.allows(), let stamp {
            desktop?.presented(stamp)
        }
    }

    private func streamStopped(_ error: Error?) {
        if desktop != nil { return stop(.failed("The virtual desktop stream ended. Sharing has stopped.")) }
        if let error, Permissions.isDenied(error) { appWindow?.invalidate() }
        if Windows.live(windowID)?.pid != pid {
            appWindow?.invalidate()
            return stop(.closed)
        }
        stop(.failed("capture of window \(windowID) stopped: \(error?.localizedDescription ?? "the stream ended")"))
    }

    // MARK: Size

    private func fullSize() -> PixelSize {
        lock.lock(); defer { lock.unlock() }
        return Sizing.outputSize(pointsWidth: geometry.width, pointsHeight: geometry.height, scale: geometry.scale, box: nil)
    }

    private func resize(to newBox: PixelSize) {
        lock.lock()
        box = newBox
        let target = Sizing.outputSize(pointsWidth: geometry.width, pointsHeight: geometry.height, scale: geometry.scale, box: newBox)
        let same = target == outputSize
        lock.unlock()
        if same {
            // Nothing to reconfigure; FORMAT and a keyframe still follow, as asked.
            encoder.resendFormat()
            encoder.requestKeyframe()
        } else {
            // No re-encode of the last picture at the old size meanwhile; the new session's first
            // frame is a keyframe after a FORMAT.
            encoder.expect(target)
            scheduleRestart(after: 0)
        }
    }

    /// A resize with a virtual display: the display and the window take the new box first, then the
    /// capture follows as for any resize. Resizes that arrive meanwhile collapse into the latest.
    private func stageResize(to newBox: PixelSize, scale: Double?) {
        locked {
            guard stopReason == nil else { return }
            box = newBox
            stageResize = (newBox, scale)
            if stageTask == nil { stageTask = Task { await self.resizeStage() } }
        }
    }

    private func resizeStage() async {
        while !Task.isCancelled {
            let (next, stage) = locked { () -> ((box: PixelSize, scale: Double?)?, Stage?) in
                let next = stageResize
                stageResize = nil
                if next == nil { stageTask = nil }
                return (next, self.stage)
            }
            guard let next else { return }
            if let stage, let placed = await stage.resize(box: next.box, scale: next.scale) {
                guard !Task.isCancelled else { return }
                locked {
                    geometry = FrameGeometry(width: Double(placed.window.width), height: Double(placed.window.height), scale: Double(placed.scale))
                }
                sink.sendControl(Wire.eventFrame(.display(placed.event)))
                sendWindowEvent()
            }
            if !Task.isCancelled { resize(to: next.box) }
        }
    }

    /// The display went away without being asked: the capture goes on where the window is now.
    private func stageLost(_ reason: String) {
        locked { stage = nil }
        log(reason)
        sink.sendControl(Wire.eventFrame(.display(.off(reason))))
    }

    private func scheduleRestart(after delay: Double) {
        lock.lock()
        restartGeneration += 1
        let generation = restartGeneration
        lock.unlock()
        control.asyncAfter(deadline: .now() + delay) { [weak self] in
            guard let self else { return }
            self.locked {
                guard generation == self.restartGeneration, self.stopReason == nil else { return }
                if self.restartTask != nil {
                    self.restartAgain = true
                } else {
                    self.restartTask = Task { await self.restart() }
                }
            }
        }
    }

    /// A new stream at the new output size. ScreenCaptureKit's `updateConfiguration` is avoided:
    /// Sill found it wedged a running stream on macOS 27 (`WindowCapture.swift`).
    private func restart() async {
        while true {
            let (resize, appChange) = locked {
                defer { desktopResize = nil; appResize = nil }
                return (desktopResize, appResize)
            }
            if let appWindow, let appChange {
                // A mode change can move the display and window separately.
                // Stop pixels first. Only the same verified window on the
                // same display may resume, through its individual filter.
                await stream.stop()
                guard let placed = await appWindow.resize(box: appChange.box, scale: appChange.scale) else {
                    stop(.failed("The App window couldn't be resized on its display. Sharing has stopped."))
                    return
                }
                let current = locked {
                    guard stopReason == nil, appResize == nil else { return false }
                    geometry = FrameGeometry(width: Double(placed.window.width), height: Double(placed.window.height), scale: Double(placed.scale))
                    box = appChange.box
                    access.resume()
                    return true
                }
                if !current { continue }
                sink.sendControl(Wire.eventFrame(.display(placed.event)), allowed: { [access] in access.allows() })
                sendWindowEvent()
                if case .success(let offered)? = surfaces { offered.announce(to: sink) }
            }
            if let desktop, let resize, mayCapture() {
                // ScreenCaptureKit must let go of the previous mode before
                // CoreGraphics changes it. Never copy the old filter to a new
                // display, even if the output dimensions happen to match.
                await stream.stop()
                do {
                    try Task.checkCancellation()
                    let source = try await desktop.resize(box: resize.box, scale: resize.scale)
                    try Task.checkCancellation()
                    // A newer request may have arrived while macOS applied
                    // this mode. Keep capture stopped until that one settles.
                    guard resize.stamp == desktop.readiness.current else { continue }
                    stream.filter = source.filter.value
                    locked {
                        geometry = source.geometry
                        box = resize.box
                        picture = resize.stamp
                    }
                    sendWindowEvent()
                    sink.sendControl(Wire.eventFrame(.display(source.display)))
                } catch {
                    stop(.failed("The virtual desktop couldn't be resized. Sharing has stopped."))
                }
            }
            let (target, full, same, stopping) = locked {
                let target = Sizing.outputSize(pointsWidth: geometry.width, pointsHeight: geometry.height, scale: geometry.scale, box: box)
                let full = Sizing.outputSize(pointsWidth: geometry.width, pointsHeight: geometry.height, scale: geometry.scale, box: nil)
                // A change of what the frames are for counts as a new size.
                let same = resize == nil && appChange == nil && !encodingChanged && target == outputSize && running == wantedUse()
                return (target, full, same, stopReason != nil)
            }
            if !same, !stopping {
                encoder.suspend()
                if resize == nil && appChange == nil { await stream.stop() }
                if await mayStartStream() {
                    let use = locked { () -> WindowStream.Use in
                        outputSize = target
                        running = wantedUse()
                        encodingChanged = false
                        if stopReason == nil, picture == desktop?.readiness.current {
                            if case .success(let offered)? = surfaces { offered.resume() }
                            if running.encoding { encoder.beginStream(size: target) }
                        }
                        return running
                    }
                    do {
                        try await stream.start(size: target, fps: options.fps, fullSize: target == full, use: use)
                        log("capture restarted at \(target)")
                    } catch {
                        if Permissions.isDenied(error) { appWindow?.invalidate() }
                        stop(.failed("could not restart capture at \(target): \(error.localizedDescription)"))
                    }
                }
            }
            let again = locked { () -> Bool in
                if restartAgain, stopReason == nil {
                    restartAgain = false
                    return true
                }
                restartTask = nil
                return false
            }
            if !again { return }
        }
    }

    /// Under `lock`: what the frames are for now.
    private func wantedUse() -> WindowStream.Use {
        WindowStream.Use(encoding: encoding, surfaces: surfaces != nil)
    }

    /// `encode`: frames are encoded again, or no longer, as a client that decodes them joins a
    /// capture only the weave app on this Mac showed by its surfaces, or the last such leaves.
    /// The capture restarts in the pixel format that suits (`WindowStream.Use`), and the encoder's
    /// next output starts with a FORMAT and a keyframe.
    private func setEncoding(_ on: Bool) {
        let changed = locked { () -> Bool in
            let wanted = on || surfaces == nil
            guard encoding != wanted else { return false }
            encoding = wanted
            // Even a rapid off/on pair requires a fresh stream and fresh
            // 420v pixels. Never encode the surface-only BGRA stream.
            encodingChanged = true
            encoder.suspend()
            return true
        }
        guard changed else { return }
        log(on ? "encoding frames" : "not encoding frames: surfaces only")
        scheduleRestart(after: 0)
    }

    private func locked<T>(_ body: () -> T) -> T {
        lock.lock()
        defer { lock.unlock() }
        return body()
    }

    // MARK: Commands and stopping

    /// A command from whoever runs the capture; from any thread.
    func handle(_ command: Command) {
        guard locked({ stopReason == nil }) else { return }
        switch command {
        case .keyframe: encoder.requestKeyframe()
        case .resize(let size, let scale, let generation):
            if let desktop {
                let stamp = desktop.beginResize(generation: generation ?? 0)
                locked {
                    encoder.suspend()
                    if case .success(let offered)? = surfaces { offered.pause() }
                    desktopResize = (size, scale, stamp)
                }
                scheduleRestart(after: 0.2)
            } else if appWindow != nil {
                locked {
                    access.pause()
                    encoder.suspend()
                    if case .success(let offered)? = surfaces { offered.pause() }
                    appResize = (size, scale)
                }
                scheduleRestart(after: 0.2)
            } else if locked({ stage != nil }) {
                stageResize(to: size, scale: scale)
            } else {
                resize(to: size)
            }
        case .stop: stop(.requested)
        case .encode(let on): setEncoding(on)
        case .bring, .returnWindow, .tile, .cascade, .restore, .applications, .openApplication, .forgetApplications:
            desktop?.submit(command)
        case .input(let event):
            if let desktop { desktop.submit(command) } else { input?.handle(event) }
        }
    }

    /// Input for the window (`InputPoster`), which says first whether it will reach it. A failure
    /// of input is reported as an `input` EVENT and never stops the capture.
    private func startInput() {
        guard pid > 0 else {
            sink.sendControl(Wire.eventFrame(.input(available: false, reason: "the window's app isn't known, so input can't reach it")))
            return
        }
        let poster = InputPoster(
            windowID: windowID, pid: pid,
            picture: { [weak self] in
                guard let self else { return nil }
                return self.locked { InputPoster.Picture(width: self.geometry.width, height: self.geometry.height, size: self.outputSize) }
            },
            authorized: { [appWindow, access] in appWindow == nil || access.allows() },
            permitted: { [windowID, pid, appWindow] in
                if let appWindow { return CGPreflightPostEventAccess() && appWindow.permitsInput() }
                return !Stage.isLocked() && CGPreflightScreenCaptureAccess() && AXIsProcessTrusted() && CGPreflightPostEventAccess()
                    && Windows.live(windowID)?.pid == pid
            },
            report: { [weak self] available, reason in
                self?.sink.sendControl(Wire.eventFrame(.input(available: available, reason: reason)))
            })
        locked { input = poster }
        poster.start()
    }

    func stop(_ reason: StopReason) {
        lock.lock()
        guard stopReason == nil else { lock.unlock(); return }
        stopReason = reason
        // Invalidate both delivery paths before any asynchronous teardown.
        access.revoke()
        encoder.suspend()
        if case .success(let offered)? = surfaces { offered.stop() }
        desktop?.control.close()
        input?.handle(.focus(false))
        stageTask?.cancel()
        let waiter = self.waiter
        self.waiter = nil
        lock.unlock()
        waiter?.resume(returning: reason)
    }

    private func waitForStop() async -> StopReason {
        await withCheckedContinuation { continuation in
            lock.lock()
            if let reason = stopReason {
                lock.unlock()
                continuation.resume(returning: reason)
            } else {
                waiter = continuation
                lock.unlock()
            }
        }
    }
}
