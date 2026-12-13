import AppKit
import ApplicationServices
import CoreGraphics
import Foundation
import ScreenCore

/// Windows the person explicitly brought to a dedicated desktop. An AX
/// element is held from the first move to the last restore. A new window
/// with the same title or a recycled WindowServer ID never inherits it.
@MainActor
final class DesktopWindows {
    private struct Moved {
        let id: CGWindowID
        let pid: pid_t
        let element: AXUIElement
        let original: CGRect
        let resizable: Bool

        var matches: Bool {
            Windows.live(id)?.pid == pid && VirtualDisplay.windowID(element, pid: pid) == id
        }

        func move(to frame: CGRect, whileActive: () -> Bool = { true }) -> AXError {
            guard whileActive() else { return .failure }
            return resizable ? AX.move(element, to: frame, whileActive: whileActive) : AX.move(element, toPosition: frame.origin)
        }
    }

    private let display: VirtualDisplay
    private let sink: Sink
    private let readiness: DesktopReadiness
    private var moved: [Moved] = []
    private var routing = DesktopInput()
    private var keyboard: (window: CGWindowID, selection: UInt32)?
    private var posters: [CGWindowID: InputPoster] = [:]
    private var availability: Wire.Event?
    private var advertisedApps = false
    private var tiled = false
    private(set) var adjusting = false

    init(display: VirtualDisplay, sink: Sink, readiness: DesktopReadiness) {
        self.display = display
        self.sink = sink
        self.readiness = readiness
    }

    func report(error: String? = nil, forceInput: Bool = false) {
        let stamp = readiness.current
        advertisedApps = canOpenApps && readiness.ready == stamp
        sink.sendControl(Wire.eventFrame(.desktop(windows: moved.map(\.id), error: error,
                                                  canOpenApps: advertisedApps, generation: stamp.generation)))
        reportInput(force: forceInput)
    }

    /// Unlike input, opening an app can be available on an empty desktop.
    var canOpenApps: Bool {
        readiness.ready != nil && canMove && VirtualDisplay.windowNumberSymbol != nil
    }

    func refreshApplications() {
        if advertisedApps != canOpenApps { report() }
    }

    private var allowed: Bool { AXIsProcessTrusted() && CGPreflightPostEventAccess() }

    private var canMove: Bool {
        !Task.isCancelled && display.hasRequestedMode && display.identity.permitsDesktop
            && CGPreflightScreenCaptureAccess() && AXIsProcessTrusted()
    }

    func reportInput(force: Bool = false) {
        guard let picture = readiness.ready else { return }
        let reason: String?
        if moved.isEmpty {
            reason = "Bring a window here to control it."
        } else if !allowed {
            reason = "Allow Accessibility on the Mac to control a window."
        } else {
            let area = display.bounds
            let visible = moved.contains { window in
                guard let live = Windows.live(window.id), live.pid == window.pid, live.onScreen else { return false }
                return live.layer == 0 && area.contains(live.bounds)
            }
            reason = visible ? nil : "Show a managed window fully on the desktop to control it."
        }
        let event = Wire.Event.input(available: reason == nil, reason: reason, generation: picture.generation)
        guard readiness.ready == picture, force || event != availability else { return }
        availability = event
        sink.sendControl(Wire.eventFrame(event))
        if reason != nil {
            readiness.focus(false)
            blur()
        }
    }

    private var visible: CGRect {
        let b = display.bounds
        guard let screen = Stage.screen(display.displayID) else {
            return b.insetBy(dx: 0, dy: CGFloat(VirtualLayout.assumedMenuBar))
        }
        // NSScreen is bottom-up, while AX and the display bounds are top-down.
        let f = screen.visibleFrame
        return b.intersection(CGRect(x: b.minX + f.minX - screen.frame.minX, y: b.minY + screen.frame.maxY - f.maxY,
                                     width: f.width, height: f.height))
    }

    private func target(_ window: Moved, index: Int) -> CGRect? {
        let area = visible
        let fit = DesktopLayout.placement(original: window.original, visible: area, index: index)
        let frame = window.resizable ? fit : CGRect(origin: fit.origin, size: window.original.size)
        return !frame.isEmpty && area.contains(frame) ? frame : nil
    }

    /// A launch has a private result. Only publish the managed window numbers
    /// to the other viewers, never a selection or its failure.
    @discardableResult
    func bring(id: CGWindowID, pid: pid_t, prepared: ApplicationWindow? = nil,
               permitted: () -> Bool = { true }) async -> Bool {
        func failure(_ message: String) -> Bool {
            if prepared == nil { report(error: message) }
            return false
        }
        guard !adjusting, permitted(), display.identity.permitsDesktop, CGPreflightScreenCaptureAccess() else {
            return failure("The virtual desktop is unavailable.")
        }
        guard AXIsProcessTrusted() else { return failure("Allow Accessibility on the Mac to move a window.") }
        guard id != kCGNullWindowID, pid > 0, pid != getpid(),
              let app = NSRunningApplication(processIdentifier: pid), app.activationPolicy == .regular,
              let bundle = app.bundleIdentifier, !Windows.isWeave(bundle: bundle), !Windows.systemBundles.contains(bundle),
              !app.isHidden, !app.isTerminated, let live = Windows.live(id), live.pid == pid, live.layer == 0, live.onScreen,
              live.bounds.width >= Windows.minimumSide, live.bounds.height >= Windows.minimumSide else {
            return failure("Choose a visible application window on this Mac.")
        }
        if moved.contains(where: { $0.id == id && $0.pid == pid }) {
            if prepared != nil { return false }
            report()
            return true
        }
        let item: Moved
        if let prepared {
            guard prepared.id == id, prepared.pid == pid, prepared.frame == live.bounds else { return false }
            item = Moved(id: id, pid: pid, element: prepared.element, original: prepared.frame, resizable: prepared.resizable)
        } else {
            guard let element = AX.exactWindow(id, pid: pid), let original = AX.frame(element),
                  AX.settable(element, kAXPositionAttribute), !AX.bool(element, kAXMinimizedAttribute),
                  !AX.bool(element, "AXFullScreen") else {
                return failure("This window couldn't be identified or moved. Choose another window.")
            }
            item = Moved(id: id, pid: pid, element: element, original: original, resizable: AX.settable(element, kAXSizeAttribute))
        }
        guard let frame = target(item, index: moved.count), !display.bounds.intersects(item.original) else {
            return failure("This window is already here or won't fit on the desktop.")
        }
        guard item.matches, canMove, permitted(), display.bounds.contains(frame), Stage.claim(id) else {
            return failure("This window is no longer available or belongs to another Block.")
        }
        adjusting = true
        defer { adjusting = false }
        moved.append(item)
        let error = item.move(to: frame) { permitted() && self.canMove && self.display.bounds.contains(frame) }
        if error == .success || error == .cannotComplete {
            // Some apps acknowledge AX writes before WindowServer has applied them.
            for _ in 0..<25 {
                guard canMove, permitted() else { break }
                if let current = Windows.live(id), current.pid == pid, current.onScreen, display.bounds.contains(current.bounds) {
                    tiled = false
                    report()
                    return true
                }
                try? await Task.sleep(for: .milliseconds(20))
            }
        }
        await returnHome([item])
        if prepared != nil { report() }
        return failure("The window didn't move onto the virtual desktop. Check the window on your Mac.")
    }

    /// Rearrange only identified, visible windows that still belong to the desktop.
    /// The fixed-size windows must all fit before any window is moved.
    func arrange(tiled: Bool) async {
        refresh()
        guard canMove, !adjusting else { return report(error: "Allow Accessibility on the Mac to arrange windows.") }
        guard !moved.isEmpty else { return report(error: "Bring a window here first.") }
        guard moved.allSatisfy({ window in
            guard let live = Windows.live(window.id), live.pid == window.pid, live.onScreen, window.matches else { return false }
            return display.bounds.contains(live.bounds)
        }) else { return report(error: "Show all the managed windows on the desktop before arranging them.") }
        guard let frames = targets(tiled: tiled) else {
            return report(error: "The windows won't fit in that layout. Enlarge the desktop or return a window first.")
        }
        blur()
        self.tiled = false
        if await apply(frames, arranging: true) {
            self.tiled = tiled
            report()
        } else {
            report(error: "An app couldn't use the requested size or position. Try a larger desktop or a different layout.")
        }
    }

    private func targets(tiled: Bool) -> [CGRect]? {
        if tiled {
            return DesktopLayout.tiles(visible: visible, fixed: moved.map { $0.resizable ? nil : $0.original.size })
        }
        var frames: [CGRect] = []
        for (index, window) in moved.enumerated() {
            guard let frame = target(window, index: index) else { return nil }
            frames.append(frame)
        }
        return frames
    }

    /// A mode switch can change both the size and origin of the display.
    func fit() async {
        guard canMove, !adjusting else { return }
        if tiled, let frames = targets(tiled: true), await apply(frames, arranging: false) { return }
        tiled = false
        // A fixed-size window may no longer fit. Keep the others reachable.
        let frames = moved.enumerated().map { target($0.element, index: $0.offset) ?? .zero }
        _ = await apply(frames, arranging: false)
    }

    private func apply(_ frames: [CGRect], arranging: Bool) async -> Bool {
        guard canMove, frames.count == moved.count else { return false }
        adjusting = true
        defer { adjusting = false }
        for (window, frame) in zip(moved, frames) {
            guard !frame.isEmpty, window.matches, canMove else { continue }
            if arranging {
                guard let live = Windows.live(window.id), live.pid == window.pid,
                      live.onScreen, display.bounds.contains(live.bounds) else { continue }
            }
            _ = window.move(to: frame) { self.canMove && self.display.bounds.contains(frame) }
        }
        // AX can acknowledge a move ahead of WindowServer, or an app can refuse
        // to shrink. Avoid reporting success for overlapping or offscreen tiles.
        let deadline = Date().addingTimeInterval(0.5)
        while Date() < deadline, canMove {
            let settled = zip(moved, frames).allSatisfy { window, frame in
                guard let live = Windows.live(window.id), live.pid == window.pid else { return false }
                return display.bounds.contains(live.bounds)
                    && (!arranging || frame.insetBy(dx: -2, dy: -2).contains(live.bounds))
            }
            if settled { return true }
            try? await Task.sleep(for: .milliseconds(20))
        }
        return false
    }

    /// Failed Bring, failed launch, Return and disconnect share one rule.
    /// A successful AX call doesn't prove the window left the display. Keep
    /// the original geometry and the claim until WindowServer confirms it.
    private func returnHome(_ previous: [Moved]) async {
        let area = display.bounds
        for window in previous where AXIsProcessTrusted() && window.matches {
            _ = window.move(to: window.original)
        }
        let retained = await Self.waitForReturns(previous.map { ($0.id, $0.pid) }, from: area, live: Windows.live)
        for window in previous where !retained.contains(window.id) { forget(window.id) }
    }

    static func waitForReturns(_ windows: [(id: CGWindowID, pid: pid_t)], from area: CGRect,
                               live: (CGWindowID) -> Windows.Live?) async -> Set<CGWindowID> {
        let deadline = ContinuousClock.now + .milliseconds(500)
        while true {
            let retained = Set(windows.compactMap { window -> CGWindowID? in
                guard let now = live(window.id), now.pid == window.pid, now.bounds.intersects(area) else { return nil }
                return window.id
            })
            if retained.isEmpty || ContinuousClock.now >= deadline { return retained }
            // A stop cancels the capture task. Its cleanup still needs time
            // for the move before macOS chooses where to put the window.
            await Task { try? await Task.sleep(for: .milliseconds(20)) }.value
        }
    }

    func restore(only: (id: CGWindowID, pid: pid_t)? = nil, ending: Bool = false) async {
        if display.identity.permitsDesktop { refresh() }
        let previous: [Moved]
        if let only {
            guard let window = moved.first(where: { $0.id == only.id && $0.pid == only.pid }), window.matches else {
                return report(error: "This window no longer belongs to the desktop.")
            }
            previous = [window]
        } else {
            previous = moved
        }
        adjusting = true
        defer { adjusting = false }
        blur()
        await returnHome(previous)
        if ending {
            for window in moved { Stage.unclaim(window.id) }
            moved.removeAll()
        } else {
            let failed = previous.contains { item in moved.contains { $0.id == item.id } }
            report(error: failed ? "A window couldn't be returned. Check Accessibility and try again." : nil)
        }
    }

    private func deselect(_ id: CGWindowID) {
        routing.forget(id)
        posters.removeValue(forKey: id)?.finish(waitForApp: false)
        if let keyboard, keyboard.window == id {
            self.keyboard = nil
            sink.sendControl(Wire.eventFrame(.keyboard(selection: keyboard.selection, ready: false)))
        }
    }

    private func forget(_ id: CGWindowID) {
        deselect(id)
        moved.removeAll { $0.id == id }
        if moved.count < 2 { tiled = false }
        Stage.unclaim(id)
    }

    /// A window the person took back no longer belongs to this desktop.
    func refresh() {
        guard !adjusting else { return }
        let before = moved.count
        let area = display.bounds
        for window in moved {
            guard let current = Windows.live(window.id), current.pid == window.pid else { forget(window.id); continue }
            if current.onScreen, !area.intersects(current.bounds) {
                forget(window.id)
            } else if keyboard?.window == window.id,
                      !current.onScreen || current.layer != 0 || !area.contains(current.bounds) || !window.matches {
                deselect(window.id)
            }
        }
        if moved.count != before { report() } else { reportInput() }
    }

    func blur() {
        keyboard = nil
        routing.focus(false)
        for poster in posters.values { poster.finish(waitForApp: false) }
        posters.removeAll()
    }

    func handle(_ input: Input, picture: PixelSize, control: InputFocus) {
        guard let current = readiness.ready, let grant = control.grant, !adjusting, allowed, !moved.isEmpty,
              display.identity.permitsDesktop else { blur(); return }
        if case .focus(let on) = input {
            if on { routing.focus(true) } else { blur() }
            return
        }
        guard routing.focused else { return }
        // Reply after resolving the actual hit, including a click on empty space.
        // An old press cannot enable the keyboard on a different viewer.
        var serial: UInt32?
        if case .pointer(let pointer) = input, pointer.action == .down {
            serial = pointer.selection
            keyboard = nil
        }
        defer {
            if let serial {
                sink.sendControl(Wire.eventFrame(.keyboard(selection: serial, ready: keyboard != nil)))
            }
        }
        let area = display.bounds
        let managed = Dictionary(uniqueKeysWithValues: moved.map { ($0.id, $0.pid) })
        guard let route = routing.route(input, display: area, picture: picture, windows: Windows.frontToBack(on: area), managed: managed),
              let window = moved.first(where: { $0.id == route.target.id && $0.pid == route.target.pid }), window.matches else { return }
        let id = window.id
        if let serial { keyboard = (id, serial) }
        if case .pointer(let pointer) = route.event, pointer.action == .down {
            for other in Array(posters.keys) where other != id {
                posters.removeValue(forKey: other)?.finish(waitForApp: false)
            }
        }
        if posters[id] == nil {
            let pid = window.pid
            let identity = display.identity
            let poster = InputPoster(windowID: id, pid: pid, picture: {
                guard let live = Windows.live(id), live.pid == pid else { return nil }
                let size = live.bounds.size
                return InputPoster.Picture(width: size.width, height: size.height,
                                           size: PixelSize(width: Int(size.width), height: Int(size.height)))
            }, engageOnFocus: false, authorized: { control.grant == grant }, permitted: {
                guard identity.permitsDesktop, CGPreflightScreenCaptureAccess(), AXIsProcessTrusted(), CGPreflightPostEventAccess(),
                      let live = Windows.live(id), live.pid == pid, live.layer == 0, live.onScreen else { return false }
                return CGDisplayBounds(identity.id).contains(live.bounds)
            }, report: { [sink, readiness] available, reason in
                if !available, readiness.ready == current {
                    sink.sendControl(Wire.eventFrame(.input(available: false, reason: reason, generation: current.generation)))
                }
            })
            posters[id] = poster
            poster.start()
            poster.handle(.focus(true))
        }
        posters[id]?.handle(route.event)
    }
}
