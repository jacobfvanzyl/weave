import AppKit
import ApplicationServices
import CoreGraphics
import Foundation
import ScreenCaptureKit
import ScreenCore

/// A whole, newly created display. No source selection or window lookup here
/// can ever fall back to the main screen. One instance owns the lifetime of
/// its virtual display, filter and the windows the person brought over.
@MainActor
final class DedicatedDesktop {
    struct Source: Sendable {
        let filter: Unchecked<SCContentFilter>
        let geometry: FrameGeometry
        let display: Wire.Display
    }

    /// Ownership survives separate awaits for CoreGraphics and ScreenCaptureKit.
    /// The Host shares the finished capture across its subscribing devices.
    private static var reserved = false
    private let display: VirtualDisplay
    nonisolated let identity: DesktopIdentity
    let windows: DesktopWindows
    nonisolated private let sink: Sink
    private var ended = false
    private var changing = false
    private var watcher: Task<Void, Never>?
    private var actions: Task<Void, Never>?
    nonisolated private let applicationRequests = ApplicationRequests()
    private enum Pending: Sendable {
        case command(Command, InputFocus.Grant?)
        case application(ApplicationRequests.Request)
        case place(DesktopApplications.Place)
    }
    private let commands = AsyncStream<Pending>.makeStream(bufferingPolicy: .bufferingOldest(256))
    nonisolated let readiness = DesktopReadiness()
    nonisolated var control: InputFocus { readiness.control }
    private var lost: (() -> Void)?

    private init(display: VirtualDisplay, sink: Sink) {
        self.display = display
        self.identity = display.identity
        self.sink = sink
        self.windows = DesktopWindows(display: display, sink: sink, readiness: readiness)
    }

    static func make(box: PixelSize, scale: Double?, fps: Int, sink: Sink) async throws -> (DedicatedDesktop, Source) {
        try await WindowArrangement.shared.change {
            try await makeDisplay(box: box, scale: scale, fps: fps, sink: sink)
        }
    }

    private static func makeDisplay(box: PixelSize, scale: Double?, fps: Int, sink: Sink) async throws -> (DedicatedDesktop, Source) {
        try Task.checkCancellation()
        guard !reserved else { throw StageFailure("A virtual desktop is already starting or in use.") }
        guard !Stage.isLocked() else { throw StageFailure("Unlock this Mac to use a virtual desktop.") }
        guard ProcessInfo.processInfo.environment["WEAVE_SCREEN_NO_VIRTUAL_DISPLAY"] != "1" else {
            throw StageFailure("Virtual displays are turned off on this Mac.")
        }
        if let why = VirtualDisplay.unavailable() { throw StageFailure("This Mac can't make a virtual display (\(why)).") }
        let previous = Stage.onlineDisplays()
        guard previous.contains(CGMainDisplayID()), CGDisplayIsActive(CGMainDisplayID()) != 0 else {
            throw StageFailure("This Mac needs an active screen before it can add a virtual desktop.")
        }
        guard !previous.contains(where: { CGDisplayVendorNumber($0) == Stage.vendorID && CGDisplayModelNumber($0) == 0x4453 }) else {
            throw StageFailure("An existing virtual desktop is still in use. Close it before starting another.")
        }
        let factor = VirtualLayout.displayScale(scale)
        let size = DesktopLayout.points(box: box, scale: factor)
        let max = VirtualLayout.maxDisplayPixels
        // A stable identity of our own, distinct from a window stage and Sill.
        let display = try VirtualDisplay(name: "Weave Desktop", points: (size.width, size.height), scale: factor,
                                         refreshHz: fps > 60 ? 120 : 60, maxPixels: (max, max),
                                         vendorID: Stage.vendorID, productID: 0x4453, serialNum: 1)
        let desktop = DedicatedDesktop(display: display, sink: sink)
        reserved = true
        display.onTerminated = { [weak desktop] in desktop?.invalidate() }
        do {
            guard desktop.identity.isNew(among: previous) else { throw StageFailure("The display is not new.") }
            let source = try await desktop.source()
            return (desktop, source)
        } catch {
            await desktop.releaseDisplay()
            throw error
        }
    }

    /// Mode changes only target the retained virtual object. Stop the previous
    /// SCStream before applying a mode and bind a new filter to the same ID.
    func resize(box: PixelSize, scale: Double?) async throws -> Source {
        try await WindowArrangement.shared.change { try await resizeDisplay(box: box, scale: scale) }
    }

    private func resizeDisplay(box: PixelSize, scale: Double?) async throws -> Source {
        guard valid else { throw StageFailure("The virtual desktop is no longer available.") }
        changing = true
        defer { changing = false }
        windows.blur()
        while windows.adjusting { try await Task.sleep(for: .milliseconds(20)) }
        guard valid, !Task.isCancelled else { throw StageFailure("The virtual desktop is no longer available.") }
        windows.refresh()
        let factor = scale.map(VirtualLayout.displayScale) ?? display.scale
        let size = DesktopLayout.points(box: box, scale: factor)
        if display.points != (size.width, size.height) || display.scale != factor {
            try display.apply(points: (size.width, size.height), scale: factor)
        }
        let result = try await source()
        await windows.fit()
        guard valid, !Task.isCancelled else { throw StageFailure("The new desktop mode could not be verified.") }
        return result
    }

    private var valid: Bool {
        !ended && display.isAlive && display.displayID == identity.id && display.hasRequestedMode
            && identity.permitsDesktop && CGPreflightScreenCaptureAccess()
    }

    private func source() async throws -> Source {
        let requested = await display.waitUntilOnline()
        try Task.checkCancellation()
        guard requested, !ended, await display.placeAtCorner(), valid, let mode = CGDisplayCopyDisplayMode(identity.id),
              mode.width > 0, mode.height > 0, mode.pixelWidth > 0, mode.pixelHeight > 0 else {
            throw StageFailure("The Mac couldn't verify the new virtual desktop. Sharing has stopped.")
        }
        let deadline = Date().addingTimeInterval(3)
        while valid, !Task.isCancelled, Date() < deadline {
            let content = try await Windows.shareable(excludingDesktop: true, timeout: max(0.1, deadline.timeIntervalSinceNow))
            guard valid, !Task.isCancelled, CGPreflightScreenCaptureAccess() else { break }
            guard let screen = content.displays.first(where: { $0.displayID == identity.id }),
                  screen.frame.size == CGSize(width: mode.width, height: mode.height)
            else {
                try await Task.sleep(for: .milliseconds(75))
                continue
            }
            let excluded = content.applications.filter(Windows.isWeave)
            let filter = SCContentFilter(display: screen, excludingApplications: excluded, exceptingWindows: [])
            let scale = max(1, mode.pixelWidth / mode.width)
            let geometry = FrameGeometry(width: Double(mode.width), height: Double(mode.height), scale: Double(scale))
            let event = Wire.Display.on(id: identity.id, pixels: .init(width: mode.pixelWidth, height: mode.pixelHeight),
                                        scale: scale, window: .init(width: mode.width, height: mode.height), fitted: requested)
            return Source(filter: Unchecked(filter), geometry: geometry, display: event)
        }
        throw StageFailure("ScreenCaptureKit couldn't find the dedicated display. No other screen was shared.")
    }

    func start(access: DeliveryPermit, picture: @escaping @Sendable () -> PixelSize, lost: @escaping @Sendable () -> Void) {
        guard valid, access.allows() else { lost(); return }
        self.lost = lost
        sink.sendControl(Wire.eventFrame(.input(available: false, reason: "Waiting for the first desktop picture.", generation: 0)))
        windows.report()
        let applications = DesktopApplications(requests: applicationRequests, access: access,
                                               readiness: readiness, windows: windows, sink: sink)
        let enqueuePlacement: @MainActor @Sendable (@escaping DesktopApplications.Place) -> Void = { [weak self] place in
            self?.enqueue(.place(place))
        }
        actions = Task {
            for await pending in commands.stream {
                guard !Task.isCancelled, !ended else { return }
                if case .application(let request) = pending {
                    applications.start(request, enqueue: enqueuePlacement)
                    continue
                }
                if case .place(let place) = pending {
                    if !changing, valid, access.allows() { await place() }
                    continue
                }
                guard case .command(let command, let grant) = pending else { continue }
                if case .input(let input) = command {
                    if input == .focus(false) { windows.blur(); continue }
                    guard let grant, control.grant == grant else { continue }
                }
                if changing {
                    switch command {
                    case .bring, .returnWindow, .tile, .cascade, .restore: windows.report(error: "Wait for the virtual desktop to finish resizing and try again.")
                    default: break
                    }
                    continue
                }
                guard valid, access.allows() else { invalidate(); return }
                switch command {
                case .bring(let id, let pid): await windows.bring(id: id, pid: pid)
                case .returnWindow(let id, let pid): await windows.restore(only: (id, pid))
                case .tile: await windows.arrange(tiled: true)
                case .cascade: await windows.arrange(tiled: false)
                case .restore: await windows.restore()
                case .input(let input): windows.handle(input, picture: picture(), control: control)
                default: break
                }
            }
        }
        // A display can vanish or the Mac can lock without delivering another
        // frame. Both the display lifetime and the input grant need a bound.
        watcher = Task {
            while !Task.isCancelled {
                try? await Task.sleep(for: .milliseconds(500))
                guard !Task.isCancelled, !changing else { continue }
                guard valid, access.allows() else { invalidate(); return }
                windows.refresh()
                applications.refresh()
            }
        }
    }

    /// Revoke on the stdin thread, before the debounce delay and any pending
    /// display calls. A previous mode can never acknowledge a later resize.
    nonisolated func beginResize(generation: UInt32) -> DesktopReadiness.Stamp {
        let stamp = readiness.resize(generation: generation)
        applicationRequests.clear()
        sink.sendControl(Wire.eventFrame(.input(available: false, reason: "The virtual desktop is resizing.", generation: generation)))
        Task { @MainActor in
            if readiness.current == stamp, readiness.ready == nil {
                windows.blur()
                windows.report()
            }
        }
        return stamp
    }

    nonisolated func presented(_ stamp: DesktopReadiness.Stamp) {
        guard readiness.present(stamp) else { return }
        Task { @MainActor in
            guard readiness.ready == stamp, !ended, valid else { return }
            // The Host suspends both grants as soon as it asks for a resize,
            // even when a coalesced mode change has identical geometry.
            windows.report(forceInput: true)
        }
    }

    /// The stdin reader preserves the order of bring, restore, focus and input.
    /// If the consumer can't keep up, end the capture instead of losing a blur.
    nonisolated func submit(_ command: Command) {
        // Revoke immediately on the stdin thread, ahead of any pending AX
        // calls on the main actor or a text paste on a window's posting queue.
        switch command {
        case .applications(let viewer): return submitApplication(viewer: viewer, id: nil)
        case .openApplication(let viewer, let id): return submitApplication(viewer: viewer, id: id)
        case .forgetApplications(let viewer): return applicationRequests.forget(viewer)
        case .restore: applicationRequests.clear(pendingOnly: true)
        case .input(.focus(let on)): readiness.focus(on)
        default: break
        }
        enqueue(.command(command, control.grant))
    }

    nonisolated private func submitApplication(viewer: UInt64, id: String?) {
        guard let stamp = readiness.ready, let request = applicationRequests.begin(viewer: viewer, id: id, stamp: stamp) else {
            let error = "The virtual desktop isn't ready. Try again."
            if let id { sink.sendControl(Wire.eventFrame(.applicationOpened(viewer: viewer, id: id, error: error))) }
            else { sink.sendControl(Wire.eventFrame(.applications(viewer: viewer, items: [], error: error))) }
            return
        }
        enqueue(.application(request))
    }

    nonisolated private func enqueue(_ pending: Pending) {
        if case .dropped = commands.continuation.yield(pending) {
            control.close()
            applicationRequests.clear()
            Task { @MainActor in invalidate() }
        }
    }

    private func invalidate() {
        control.close()
        applicationRequests.clear()
        ended = true
        lost?()
    }

    func release() async {
        await WindowArrangement.shared.change { await releaseDisplay() }
    }

    private func releaseDisplay() async {
        control.close()
        applicationRequests.clear()
        ended = true
        lost = nil
        watcher?.cancel()
        actions?.cancel()
        commands.continuation.finish()
        await actions?.value
        await windows.restore(ending: true)
        display.onTerminated = nil
        display.destroy()
        await WindowArrangement.shared.removed(identity.id)
        Self.reserved = false
    }
}
