// Adapted from Sill (https://github.com/Saffsanity/sill), Apache-2.0, at commit
// aea35475f28a747dff8265ab416508f0ed1beef6: `Sources/SillHost/WindowSizer.swift` (finding a
// window's Accessibility element; messaging timeouts on every element;
// position, size, position writes) and `Sources/SillHost/VirtualStage.swift` (the window below the
// display's menu bar, waiting for the window list to show a move instead of sleeping, the window
// put back before the display is removed, and a record of the way home for a run that dies).
// Changed for weave-screen: match the owner and window number exactly, one display per capture, sized for the
// Block and placed diagonal to a corner of the person's displays, the
// arrangement watched, and the record kept on disk so a later run can repair a window a killed
// one left behind.

import AppKit
import ApplicationServices
import CoreGraphics
import Foundation
import ScreenCore

/// `capture --virtual-display`: the window moved onto a display of its own, and put back.
///
/// Main actor throughout: the display wants AppKit's loop, and the Accessibility calls are
/// synchronous IPC into the window's app, each with a short timeout.
@MainActor
final class Stage: KeptPlacement {
    nonisolated let displayPause = DisplayPause()

    /// What the capture needs once the window is on the display.
    struct Placed: Equatable {
        var displayID: CGDirectDisplayID
        /// The display's pixels and scale, as they are (macOS may refuse the scale asked for).
        var pixels: VirtualLayout.Size
        var scale: Int
        /// The window's size on it, in points.
        var window: VirtualLayout.Size
        /// It took the size asked for.
        var fitted: Bool

        var event: Wire.Display { .on(id: displayID, pixels: pixels, scale: scale, window: window, fitted: fitted) }
    }

    /// The menu bar's height on a virtual display, once one has been measured.
    private static var measuredMenuBar: Int?

    /// Windows a stage of this process has, until it has put them back.
    private static var staged: Set<CGWindowID> = []

    static func claim(_ id: CGWindowID) -> Bool { staged.insert(id).inserted }
    static func unclaim(_ id: CGWindowID) { staged.remove(id) }

    /// The display's identity: macOS remembers a mode per vendor, product and serial, and a serial
    /// is taken per helper running at once (`freeSerial`).
    nonisolated static let vendorID: UInt32 = 0x5745
    static let productID: UInt32 = 0x5343
    /// Serials this process's stages hold, which a display just made may not show online yet: a
    /// serving helper stages several windows at once.
    private static var serialsHeld: Set<UInt32> = []

    private let windowID: CGWindowID
    private let element: AXUIElement
    private let appName: String
    /// Where the window was, in global points, before it was moved.
    private let original: CGRect
    /// Set only for App Blocks. The serving helper owns this display
    /// independently of any capture and can revoke it from the stdin thread.
    private let assignment: DeliveryPermit?
    private let refreshHz: Double
    /// The way home as written to disk; its `placed` follows the window's size.
    private var record: Repair.Record?
    private var display: VirtualDisplay?
    private var serial: UInt32?
    private var plan: VirtualLayout.Plan
    private var box: PixelSize
    private var menuBar: Int = VirtualLayout.assumedMenuBar
    private var changingMode = false
    private var moved = false
    private var watchingArrangement = false
    private var replaceScheduled = false
    private var released = false
    /// Where the window was last put on the display, which `FrameKeeper` holds it to; nil while
    /// the stage itself is moving it.
    private var kept: CGRect?
    private var frameKeeper: FrameKeeper?
    private var keepScheduled = false
    private var keepTries = 0
    /// An ordinary capture can continue in place. App Blocks revoke the assignment instead.
    var onLost: ((String) -> Void)?

    private init(windowID: CGWindowID, element: AXUIElement, appName: String, original: CGRect, assignment: DeliveryPermit?,
                 refreshHz: Double, box: PixelSize, plan: VirtualLayout.Plan) {
        self.windowID = windowID
        self.element = element
        self.appName = appName
        self.original = original
        self.assignment = assignment
        self.refreshHz = refreshHz
        self.box = box
        self.plan = plan
        if let measured = Self.measuredMenuBar { menuBar = measured }
    }

    // MARK: Staging

    /// Moves window `windowID` of process `pid` onto a new virtual display sized for `box` at
    /// `scale`. A failure leaves everything as it was and says why, as a sentence for the person.
    static func prepare(windowID: CGWindowID, pid: pid_t, box: PixelSize, scale: Double?,
                        fps: Int, assignment: DeliveryPermit? = nil) async -> Result<(Stage, Placed), StageFailure> {
        guard !Task.isCancelled else { return .failure(.init("capture cancelled")) }
        if ProcessInfo.processInfo.environment["WEAVE_SCREEN_NO_VIRTUAL_DISPLAY"] == "1" {
            return .failure(.init("virtual displays are turned off (WEAVE_SCREEN_NO_VIRTUAL_DISPLAY); capturing the window where it is"))
        }
        if let why = VirtualDisplay.unavailable() {
            return .failure(.init("this Mac can't make a virtual display (\(why)); capturing the window where it is"))
        }
        guard AXIsProcessTrusted() else {
            return .failure(.init("moving the window onto a virtual display needs the Accessibility permission, which weave doesn't have (System Settings, Privacy & Security, Accessibility); capturing the window where it is"))
        }
        if isLocked() {
            return .failure(.init("the Mac is locked, and no virtual display is made while it is; capturing the window where it is"))
        }
        // A Block that turns its window's display off and on again starts the next stage while
        // the last still puts the window back: the two would move it against each other, and
        // this one would take the display it is leaving for its home.
        let waited = Date().addingTimeInterval(4)
        while assignment == nil, staged.contains(windowID), Date() < waited, !Task.isCancelled {
            try? await Task.sleep(for: .milliseconds(20))
        }
        guard !staged.contains(windowID) else {
            return .failure(.init("the window is still leaving the display it had; capturing it where it is"))
        }
        guard !Task.isCancelled, assignment?.allows() != false, !isLocked(), CGPreflightScreenCaptureAccess() else { return .failure(.init("capture cancelled")) }
        Repair.run()

        guard !Task.isCancelled, let live = Windows.live(windowID), live.pid == pid else { return .failure(.init("the window went away")) }
        guard let element = AX.exactWindow(windowID, pid: pid, whileActive: {
            !Task.isCancelled && assignment?.allows() != false
        }) else {
            return .failure(.init("the window couldn't be found through Accessibility, so it can't be moved; capturing it where it is"))
        }
        AXUIElementSetMessagingTimeout(element, assignment == nil ? 1 : 0.25)
        if AX.bool(element, kAXMinimizedAttribute) {
            return .failure(.init("the window is minimized, and moving it would bring it back onto your screen; capturing it where it is"))
        }
        if AX.bool(element, "AXFullScreen") {
            return .failure(.init("the window is full screen, which can't be moved; capturing it where it is"))
        }
        if NSRunningApplication(processIdentifier: pid)?.isHidden == true {
            return .failure(.init("its app is hidden, and moving the window would show it; capturing it where it is"))
        }
        if !live.onScreen {
            return .failure(.init("the window isn't on a Space you can see, and moving it would bring it onto yours; capturing it where it is"))
        }
        guard AX.settable(element, kAXPositionAttribute) else {
            return .failure(.init("the app doesn't let its window be moved; capturing it where it is"))
        }
        let frame = AX.frame(element)
        if assignment != nil {
            guard let frame, Self.close(frame, live.bounds), live.layer == 0, assignment?.allows() == true else {
                return .failure(.init("the window changed before it could be moved"))
            }
        }
        let original = frame ?? live.bounds
        let scale = VirtualLayout.displayScale(scale)
        let plan = VirtualLayout.plan(box: box, scale: scale, menuBar: measuredMenuBar ?? VirtualLayout.assumedMenuBar)
        let appName = NSRunningApplication(processIdentifier: pid)?.localizedName ?? "the app"
        let stage = Stage(windowID: windowID, element: element, appName: appName, original: original, assignment: assignment,
                          refreshHz: fps > 60 ? 120 : 60, box: box, plan: plan)
        guard !Task.isCancelled, assignment?.allows() != false, claim(windowID) else {
            return .failure(.init("the window is on another display already"))
        }
        return await WindowArrangement.shared.change {
            do throws(StageFailure) {
                let placed = try await stage.stage(pid: pid)
                if assignment != nil { WindowArrangement.shared.register(stage) }
                return .success((stage, placed))
            } catch {
                await stage.releaseDisplay()
                return .failure(error)
            }
        }
    }

    /// Preserve the original AX element across captures. Looking the number
    /// up again would allow a replacement window in the same app to inherit it.
    func target(for key: WindowBinding) -> KeptWindow.Target? {
        guard assignment?.allows() == true, !released, let display, display.isAlive,
              key.window == windowID, key.pid == record?.app, Self.staged.contains(windowID) else { return nil }
        return KeptWindow.Target(key: key, display: display.identity, element: Unchecked(element))
    }

    func stillOwns(_ displayID: CGDirectDisplayID) -> Bool {
        !released && assignment?.allows() == true && Self.staged.contains(windowID)
            && display?.displayID == displayID && display?.isAlive == true && display?.keepsRequestedMode == true
    }

    private func stage(pid: pid_t) async throws(StageFailure) -> Placed {
        let t0 = Date()
        func lap(_ what: String) { if ProcessInfo.processInfo.environment["WEAVE_SCREEN_DEBUG_STAGE"] == "1" { log("stage +\(Int(Date().timeIntervalSince(t0) * 1000)) ms: \(what)") } }
        defer { lap("done") }
        let display = try makeDisplay()
        lap("display made")
        self.display = display
        display.onTerminated = { [weak self] in self?.lost("macOS removed the virtual display") }
        guard await display.waitUntilOnline(timeout: 3), await display.placeAtCorner(),
              !Task.isCancelled, !released, display.hasRequestedMode, display.identity.permitsDesktop else {
            throw StageFailure("the virtual display couldn't be sized and placed safely; capturing the window where it is")
        }
        lap("placed")
        try await measureMenuBar()
        lap("menu bar measured")
        guard !Task.isCancelled, !released, assignment?.allows() != false else { throw StageFailure("capture cancelled") }
        startWatchingArrangement()

        // The way home goes on disk before the window moves, for a run that is killed meanwhile.
        let record = Repair.Record(helper: getpid(), window: windowID, app: pid, original: original,
                                   placed: CGSize(width: plan.window.width, height: plan.window.height))
        self.record = record
        Repair.save(record)
        let size = try await fitWindow()
        lap("window moved")
        frameKeeper = FrameKeeper(pid: pid, element: element) { [weak self] in self?.frameChanged() }
        return placed(size)
    }

    // MARK: Keeping the frame

    /// The window moved or changed size on the display without the stage doing it: a double
    /// click on its title bar zooms it, a drag there moves it, an app resizes itself. The Block
    /// gives the window its size, so it is put back, a moment after the last change, and a few
    /// times at most for an app that insists.
    private func frameChanged() {
        guard kept != nil, !released, !keepScheduled else { return }
        keepScheduled = true
        Task { @MainActor [weak self] in
            try? await Task.sleep(for: .milliseconds(150))
            guard let self else { return }
            self.keepScheduled = false
            guard !self.displayPause.active, let kept = self.kept, let now = AX.frame(self.element), self.canMove,
                  self.display?.bounds.contains(kept) == true else { return }
            if self.assignment != nil, self.display?.bounds.contains(now) != true {
                self.lost("The App window left its display.")
                return
            }
            if Self.close(now, kept) { self.keepTries = 0; return }
            guard self.keepTries < 3 else { return }
            self.keepTries += 1
            log("\(self.appName)'s window went to \(now) on its display; putting it back at \(kept)")
            let resizable = AX.settable(self.element, kAXSizeAttribute)
            guard self.canMove else { return }
            let error = resizable ? AX.move(self.element, to: kept, whileActive: { self.canMove }) : AX.move(self.element, toPosition: kept.origin)
            if error != .success { log("it wasn't put back: \(AX.name(error))") }
        }
    }

    /// A new box: the display and the window follow it. Nil when the display is gone.
    func resize(box: PixelSize, scale: Double?) async -> Placed? {
        let result: Placed? = await WindowArrangement.shared.change(except: self) {
            guard display != nil, !released, !Task.isCancelled else { return nil }
            self.box = box
            let scale = scale.map { VirtualLayout.displayScale($0) } ?? plan.scale
            do {
                try await apply(VirtualLayout.plan(box: box, scale: scale, menuBar: menuBar))
                return placed(try await fitWindow())
            } catch {
                log("virtual display resize: \(error)")
                return nil
            }
        }
        if result == nil { await fallback("The window's own display couldn't be resized. Sharing the original window instead.") }
        return result
    }

    private func placed(_ size: CGSize) -> Placed {
        let id = display?.displayID ?? 0
        let mode = id == 0 ? nil : CGDisplayCopyDisplayMode(id)
        let pixels = VirtualLayout.Size(width: mode?.pixelWidth ?? plan.displayPixels.width, height: mode?.pixelHeight ?? plan.displayPixels.height)
        let scale = mode.map { $0.width > 0 ? Int((Double($0.pixelWidth) / Double($0.width)).rounded()) : plan.scale } ?? plan.scale
        let window = VirtualLayout.Size(width: Int(size.width.rounded()), height: Int(size.height.rounded()))
        let fitted = !plan.limited && abs(window.width - plan.window.width) <= 1 && abs(window.height - plan.window.height) <= 1
            && scale == plan.scale
        return Placed(displayID: id, pixels: pixels, scale: scale, window: window, fitted: fitted)
    }

    // MARK: The display

    private func makeDisplay() throws(StageFailure) -> VirtualDisplay {
        var last = ""
        for serial in Self.freeSerials().prefix(4) {
            guard !Task.isCancelled, assignment?.allows() != false, !Self.isLocked(), CGPreflightScreenCaptureAccess() else { throw StageFailure("capture cancelled") }
            do {
                let max = VirtualLayout.maxDisplayPixels
                let made = try VirtualDisplay(name: "weave-screen \(serial)", points: (plan.display.width, plan.display.height),
                                              scale: plan.scale, refreshHz: refreshHz, maxPixels: (max, max),
                                              vendorID: Self.vendorID, productID: Self.productID, serialNum: serial)
                self.serial = serial
                Self.serialsHeld.insert(serial)
                return made
            } catch {
                last = "\(error)"
            }
        }
        throw StageFailure("the virtual display couldn't be made (\(last)); capturing the window where it is")
    }

    /// Serials neither online now nor held by this process, lowest first: one per display.
    private static func freeSerials() -> [UInt32] {
        let taken = Set(onlineDisplays().filter { CGDisplayVendorNumber($0) == vendorID && CGDisplayModelNumber($0) == productID }
            .map { CGDisplaySerialNumber($0) }).union(serialsHeld)
        return (1...64).map(UInt32.init).filter { !taken.contains($0) }
    }

    /// A new plan: the display's mode changes in place if its size does, and it is placed again.
    private func apply(_ next: VirtualLayout.Plan, restoring: Bool = false) async throws(StageFailure) {
        guard let display, !released, !Task.isCancelled, assignment?.allows() != false, display.identity.permitsDesktop else {
            throw StageFailure("the virtual display is gone")
        }
        let changed = restoring || next.display != plan.display || next.scale != plan.scale
        plan = next
        guard changed else {
            guard display.keepsRequestedMode else { throw StageFailure("the virtual display changed size") }
            return
        }
        kept = nil
        changingMode = true
        defer { changingMode = false }
        do {
            try display.apply(points: (next.display.width, next.display.height), scale: next.scale)
        } catch {
            throw StageFailure("the virtual display couldn't take \(next.display) points at \(next.scale)x (\(error))")
        }
        guard await display.waitUntilOnline(timeout: 3), await display.placeAtCorner(),
              !Task.isCancelled, !released, display.hasRequestedMode, display.identity.permitsDesktop else {
            throw StageFailure("the virtual display couldn't be sized and placed safely")
        }
    }

    /// The height of the menu bar macOS draws on the display, from AppKit, which learns the new
    /// screen through its loop. The display grows if the window wouldn't fit under it.
    private func measureMenuBar() async throws(StageFailure) {
        // Measured once in this process: waiting for AppKit to learn the screen, and the change
        // of mode when it isn't what was assumed, are most of a second for every window after.
        guard let display, Self.measuredMenuBar == nil else { return }
        let deadline = Date().addingTimeInterval(1)
        var screen = Self.screen(display.displayID)
        while screen == nil, Date() < deadline, !Task.isCancelled {
            try? await Task.sleep(for: .milliseconds(20))
            screen = Self.screen(display.displayID)
        }
        guard let screen else { return }
        let measured = Int((screen.frame.maxY - screen.visibleFrame.maxY).rounded(.up))
        Self.measuredMenuBar = measured
        guard measured != menuBar else { return }
        menuBar = measured
        // Taller than the window and its menu bar leaves room the window zooms into (a double
        // click on its title bar); shorter doesn't hold it.
        if plan.display.height != plan.window.height + measured {
            try await apply(VirtualLayout.plan(box: box, scale: plan.scale, menuBar: measured))
        }
    }

    static func screen(_ id: CGDirectDisplayID) -> NSScreen? {
        NSScreen.screens.first { ($0.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)?.uint32Value == id }
    }

    nonisolated static func onlineDisplays() -> [CGDirectDisplayID] {
        var count: UInt32 = 0
        guard CGGetOnlineDisplayList(0, nil, &count) == .success, count > 0 else { return [] }
        var ids = [CGDirectDisplayID](repeating: 0, count: Int(count))
        guard CGGetOnlineDisplayList(count, &ids, &count) == .success else { return [] }
        return Array(ids.prefix(Int(count)))
    }

    /// The login session's screen is locked. A display made then joins the lock screen's set and
    /// outlived its process (measured on macOS 27.2), so none is made.
    nonisolated static func isLocked() -> Bool {
        guard let session = CGSessionCopyCurrentDictionary() as? [String: Any],
              session[kCGSessionOnConsoleKey as String] as? Bool == true,
              session[kCGSessionLoginDoneKey as String] as? Bool == true else { return true }
        return session["CGSSessionScreenIsLocked"] as? Bool == true
    }

    // MARK: The window

    /// Recheck on the main actor immediately before each forward write.
    /// Cleanup must still restore a window that was moved before a stop.
    private var canMove: Bool {
        guard !released, !Task.isCancelled, assignment?.allows() != false, let record, let display,
              display.isAlive, display.keepsRequestedMode, display.identity.permitsDesktop,
              CGPreflightScreenCaptureAccess(), AXIsProcessTrusted(),
              let live = Windows.live(windowID), live.pid == record.app,
              assignment == nil || (live.layer == 0 && live.onScreen),
              VirtualDisplay.windowID(element, pid: record.app) == windowID else { return false }
        return !Task.isCancelled && assignment?.allows() != false
    }

    /// Measure the minimum on both the first move and later resizes. Give
    /// the app one larger mode, then verify the window actually fits.
    private func fitWindow() async throws(StageFailure) -> CGSize {
        let size = try await moveWindow(measuring: true)
        guard size.width > CGFloat(plan.window.width) + 1 || size.height > CGFloat(plan.window.height) + 1 else { return size }
        let maxPoints = CGFloat(VirtualLayout.maxDisplayPixels / plan.scale)
        guard size.width <= maxPoints, size.height <= maxPoints - CGFloat(menuBar) else {
            throw StageFailure("the window's minimum size exceeds the virtual display limit")
        }
        let at = VirtualLayout.Size(width: Int(size.width.rounded(.up)), height: Int(size.height.rounded(.up)))
        try await apply(VirtualLayout.plan(box: box, scale: plan.scale, menuBar: menuBar, windowAtLeast: at))
        return try await moveWindow(measuring: false)
    }

    /// Moves the window under the display's menu bar at the plan's size, and waits for the window
    /// server to show it there (or to stop changing, for an app that holds its own size). Returns
    /// the size it took. On failure the caller releases the stage, which
    /// restores the window and waits for the move before removing the display.
    private func moveWindow(measuring: Bool) async throws(StageFailure) -> CGSize {
        guard let display, canMove else { throw StageFailure("the virtual display is gone") }
        kept = nil
        keepTries = 0
        let bounds = display.bounds
        let target = CGRect(x: bounds.minX, y: bounds.minY + CGFloat(menuBar),
                            width: CGFloat(plan.window.width), height: CGFloat(plan.window.height))
        // A window of a fixed size goes onto the display as it is, and is captured at its size.
        let resizable = AX.settable(element, kAXSizeAttribute)
        guard canMove, display.bounds == bounds else { throw StageFailure("the virtual display changed") }
        moved = true
        let error = resizable ? AX.move(element, to: target, whileActive: { self.canMove && display.bounds == bounds })
                              : AX.move(element, toPosition: target.origin)
        guard error == .success || error == .cannotComplete else {
            throw StageFailure("the app refused to move its window (\(AX.name(error))); capturing it where it is")
        }
        func accepted(_ frame: CGRect) -> Bool {
            VirtualLayout.landed(frame, target: target, display: bounds, measuring: measuring)
        }
        var last = Windows.live(windowID)?.bounds
        var same = 0
        let deadline = Date().addingTimeInterval(1)
        while Date() < deadline, !Task.isCancelled, !released {
            try? await Task.sleep(for: .milliseconds(20))
            guard let now = Windows.live(windowID)?.bounds else { break }
            if Self.close(now, target) { last = now; break }
            same = now == last ? same + 1 : 0
            last = now
            if same >= 5, accepted(now) { break }
        }
        guard canMove, display.bounds == bounds, let landed = last, accepted(landed) else {
            throw StageFailure("the window didn't move onto the virtual display (the app held it where it was); capturing it where it is")
        }
        if !Self.close(landed, target) {
            log("\(appName)'s window took \(landed) for \(target)")
        }
        if var record, record.placed != landed.size {
            record.placed = landed.size
            self.record = record
            Repair.save(record)
        }
        // What AX reports, which is what `frameChanged` compares with; the window server's for
        // a window whose element stopped answering.
        kept = AX.frame(element) ?? landed
        return landed.size
    }

    static func close(_ a: CGRect, _ b: CGRect) -> Bool {
        abs(a.minX - b.minX) <= 2 && abs(a.minY - b.minY) <= 2 && abs(a.width - b.width) <= 2 && abs(a.height - b.height) <= 2
    }

    /// Puts the window back where and as it was.
    private func restoreWindow() {
        guard moved, let record, VirtualDisplay.windowID(element, pid: record.app) == windowID else { return }
        if assignment != nil {
            WindowReturn(id: windowID, pid: record.app, original: original, element: element).retry()
            return
        }
        let error = AX.move(element, to: original)
        if error != .success, error != .invalidUIElement {
            log("couldn't put \(appName)'s window back at \(original): \(AX.name(error))")
        } else {
            moved = false
        }
    }

    // MARK: Losing and releasing

    /// Puts the window back, then removes the display once the window server shows the window off
    /// it (at most half a second), so the window goes exactly where it was and not wherever macOS
    /// would put it. Safe to call twice.
    @discardableResult
    func release() async -> Bool {
        await WindowArrangement.shared.change(except: self) { await releaseDisplay() }
    }

    @discardableResult
    private func releaseDisplay() async -> Bool {
        guard !released else { return true }
        WindowArrangement.shared.forget(self)
        released = true
        assignment?.revoke()
        kept = nil
        frameKeeper?.stop()
        frameKeeper = nil
        stopWatchingArrangement()
        var restored = true
        if let display, display.isAlive {
            let stageBounds = display.bounds
            let wasMoved = moved
            restoreWindow()
            if wasMoved, let record {
                let window = WindowReturn(id: windowID, pid: record.app, original: original, element: element)
                _ = await WindowReturn.settle([window], from: stageBounds)
                if assignment != nil, let live = Windows.live(windowID), live.pid == record.app {
                    restored = Self.close(live.bounds, original)
                }
            }
            let removed = display.displayID
            display.destroy()
            await WindowArrangement.shared.removed(removed)
        } else if display != nil {
            restoreWindow()
        }
        display = nil
        freeSerial()
        if record != nil { Repair.forget(window: windowID) }
        Self.staged.remove(windowID)
        return restored
    }

    private func fallback(_ message: String) async {
        guard !released else { return }
        if let assignment {
            assignment.revoke()
            onLost?("The App window's display is unavailable.")
            return
        }
        await release()
        onLost?(message)
    }

    /// The window server removed the display (sleep, a display arriving or leaving, or another
    /// reason of its own). The window is on a real display by now, wherever macOS put it: put it
    /// back where it was, and tell the capture, which goes on where the window is.
    private func lost(_ reason: String) {
        guard !released else { return }
        if let assignment {
            assignment.revoke()
            onLost?(reason)
            return
        }
        released = true
        kept = nil
        frameKeeper?.stop()
        frameKeeper = nil
        stopWatchingArrangement()
        display?.destroy()
        display = nil
        freeSerial()
        restoreWindow()
        if record != nil { Repair.forget(window: windowID) }
        Self.staged.remove(windowID)
        onLost?("\(reason); the window is back where it was, and captured there")
    }

    private func freeSerial() {
        if let serial { Self.serialsHeld.remove(serial) }
        serial = nil
    }

    // MARK: The arrangement

    /// Only an in-process change to a sibling may invoke this. WindowServer
    /// sometimes restores the old mode and AX frame as a pair, sometimes in
    /// two steps. Keep the original display, window and AX element throughout.
    func recheckPlacement() async {
        guard !released, assignment?.allows() == true else { return }
        guard displayPause.active, let display, let record, let kept,
              display.isAlive, display.identity.permitsCapture, !Self.isLocked(),
              CGPreflightScreenCaptureAccess(), AXIsProcessTrusted(),
              let live = Windows.live(windowID), live.pid == record.app, live.layer == 0, live.onScreen,
              VirtualDisplay.windowID(element, pid: record.app) == windowID,
              display.bounds.contains(live.bounds.origin) else {
            lost("The App window left its display.")
            return
        }
        if display.keepsRequestedMode && display.identity.permitsDesktop
            && display.bounds.contains(live.bounds) && Self.close(kept, live.bounds) { return }
        do {
            guard await display.placeAtCorner() else { throw StageFailure("The corner is unavailable.") }
            if !display.keepsRequestedMode { try await apply(plan, restoring: true) }
            _ = try await moveWindow(measuring: false)
            guard canMove, let current = Windows.live(windowID), display.bounds.contains(current.bounds) else {
                throw StageFailure("The App window no longer fits.")
            }
        } catch {
            lost("The App window couldn't be verified after the display arrangement changed.")
        }
    }

    /// If a topology change moves the stage or leaves a shared edge, return
    /// its window home. Never change the person's display arrangement.
    private func startWatchingArrangement() {
        guard !watchingArrangement else { return }
        watchingArrangement = true
        CGDisplayRegisterReconfigurationCallback(arrangementChanged, Unmanaged.passUnretained(self).toOpaque())
    }

    private func stopWatchingArrangement() {
        guard watchingArrangement else { return }
        watchingArrangement = false
        CGDisplayRemoveReconfigurationCallback(arrangementChanged, Unmanaged.passUnretained(self).toOpaque())
    }

    fileprivate func displayChanged(_ id: CGDirectDisplayID, _ flags: CGDisplayChangeSummaryFlags) {
        guard display != nil, !replaceScheduled else { return }
        let relevant: CGDisplayChangeSummaryFlags = [.movedFlag, .addFlag, .removeFlag, .setModeFlag, .enabledFlag, .disabledFlag, .mirrorFlag, .unMirrorFlag]
        guard !flags.intersection(relevant).isEmpty else { return }
        replaceScheduled = true
        Task { @MainActor [weak self] in
            try? await Task.sleep(for: .milliseconds(200))
            guard let self else { return }
            self.replaceScheduled = false
            guard !self.released, !self.changingMode, !self.displayPause.active, let display = self.display else { return }
            if !display.keepsRequestedMode || !display.identity.permitsDesktop
                || self.kept.map({ !display.bounds.contains($0) }) == true {
                await self.fallback("The display arrangement changed. Sharing the original window instead.")
            }
        }
    }
}

/// CoreGraphics calls this on the main thread, from AppKit's loop.
private func arrangementChanged(_ id: CGDirectDisplayID, _ flags: CGDisplayChangeSummaryFlags, _ info: UnsafeMutableRawPointer?) {
    guard let info, !flags.contains(.beginConfigurationFlag) else { return }
    let stage = Unmanaged<Stage>.fromOpaque(info).takeUnretainedValue()
    MainActor.assumeIsolated { stage.displayChanged(id, flags) }
}

struct StageFailure: Error, CustomStringConvertible {
    let description: String
    init(_ description: String) { self.description = description }
}

// MARK: - The window's frame

/// Hears from the window's app when the window moves or changes size, through an Accessibility
/// observer: nothing runs while the window stays as it is.
@MainActor
private final class FrameKeeper {
    private var observer: AXObserver?
    private let element: AXUIElement
    private let changed: () -> Void
    private static let notifications = [kAXMovedNotification, kAXResizedNotification]

    init?(pid: pid_t, element: AXUIElement, changed: @escaping () -> Void) {
        self.element = element
        self.changed = changed
        var made: AXObserver?
        guard AXObserverCreate(pid, frameKeeperHeard, &made) == .success, let made else {
            log("the window's moves can't be watched; it keeps whatever size it takes")
            return nil
        }
        observer = made
        let me = Unmanaged.passUnretained(self).toOpaque()
        for name in Self.notifications { AXObserverAddNotification(made, element, name as CFString, me) }
        CFRunLoopAddSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(made), .commonModes)
    }

    func stop() {
        guard let observer else { return }
        for name in Self.notifications { AXObserverRemoveNotification(observer, element, name as CFString) }
        CFRunLoopRemoveSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(observer), .commonModes)
        self.observer = nil
    }

    fileprivate func heard() { changed() }
}

/// Accessibility calls this on the main run loop.
private func frameKeeperHeard(_ observer: AXObserver, _ element: AXUIElement, _ name: CFString, _ info: UnsafeMutableRawPointer?) {
    guard let info else { return }
    let keeper = Unmanaged<FrameKeeper>.fromOpaque(info).takeUnretainedValue()
    MainActor.assumeIsolated { keeper.heard() }
}

// MARK: - Accessibility

enum AX {
    static func exactWindow(_ id: CGWindowID, pid: pid_t, whileActive: () -> Bool = { true }) -> AXUIElement? {
        guard whileActive() else { return nil }
        let app = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(app, 0.25)
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(app, kAXWindowsAttribute as CFString, &value) == .success,
              let candidates = value as? [AXUIElement] else { return nil }
        for candidate in candidates {
            guard whileActive() else { return nil }
            AXUIElementSetMessagingTimeout(candidate, 0.25)
            if VirtualDisplay.windowID(candidate, pid: pid) == id { return candidate }
        }
        return nil
    }

    static func frame(_ element: AXUIElement) -> CGRect? {
        var origin = CGPoint.zero
        var size = CGSize.zero
        guard let p = value(element, kAXPositionAttribute), AXValueGetValue(p, .cgPoint, &origin),
              let s = value(element, kAXSizeAttribute), AXValueGetValue(s, .cgSize, &size) else { return nil }
        return CGRect(origin: origin, size: size)
    }

    static func move(_ element: AXUIElement, toPosition origin: CGPoint) -> AXError {
        set(element, position: origin)
    }

    /// Position, size, position: an app that holds the size may shift the origin.
    @discardableResult
    static func move(_ element: AXUIElement, to frame: CGRect, whileActive: () -> Bool = { true }) -> AXError {
        var first = AXError.success
        func note(_ e: AXError) { if first == .success, e != .success { first = e } }
        guard whileActive() else { return .failure }
        note(set(element, position: frame.origin))
        guard whileActive() else { return .failure }
        note(set(element, size: frame.size))
        guard whileActive() else { return .failure }
        note(set(element, position: frame.origin))
        return first
    }

    static func bool(_ element: AXUIElement, _ attribute: String) -> Bool {
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, attribute as CFString, &value) == .success else { return false }
        return (value as? Bool) ?? false
    }

    static func settable(_ element: AXUIElement, _ attribute: String) -> Bool {
        var settable: DarwinBoolean = false
        return AXUIElementIsAttributeSettable(element, attribute as CFString, &settable) == .success && settable.boolValue
    }

    static func name(_ e: AXError) -> String {
        switch e {
        case .success: return "success"
        case .apiDisabled: return "Accessibility isn't granted"
        case .cannotComplete: return "no answer in time"
        case .attributeUnsupported: return "not supported"
        case .illegalArgument: return "illegal argument"
        case .invalidUIElement: return "the window is gone"
        case .notImplemented: return "not implemented"
        default: return "AXError \(e.rawValue)"
        }
    }

    private static func value(_ element: AXUIElement, _ attribute: String) -> AXValue? {
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, attribute as CFString, &value) == .success,
              let value, CFGetTypeID(value) == AXValueGetTypeID() else { return nil }
        return unsafeDowncast(value, to: AXValue.self)
    }

    private static func set(_ element: AXUIElement, position: CGPoint) -> AXError {
        var point = position
        guard let value = AXValueCreate(.cgPoint, &point) else { return .failure }
        return AXUIElementSetAttributeValue(element, kAXPositionAttribute as CFString, value)
    }

    private static func set(_ element: AXUIElement, size: CGSize) -> AXError {
        var s = size
        guard let value = AXValueCreate(.cgSize, &s) else { return .failure }
        return AXUIElementSetAttributeValue(element, kAXSizeAttribute as CFString, value)
    }
}

// MARK: - Repair after a killed run

/// A run that is killed (SIGKILL, a crash) can't put its window back: macOS removes the display
/// with the process and moves the window to a real display at its virtual size. Each staging
/// writes the way home to `$TMPDIR/weave-screen/staged-<window>.json` before the window moves and
/// removes it once the window is back; the next `--virtual-display` run puts back any window whose
/// record's helper is dead and which still has the size it was given, then removes the record.
enum Repair {
    struct Record: Codable {
        var helper: Int32
        var window: UInt32
        var app: Int32
        var original: CGRect
        var placed: CGSize
    }

    static var directory: URL { FileManager.default.temporaryDirectory.appendingPathComponent("weave-screen", isDirectory: true) }

    static func path(window: UInt32) -> URL { directory.appendingPathComponent("staged-\(window).json") }

    static func save(_ record: Record) {
        do {
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
            try JSONEncoder().encode(record).write(to: path(window: record.window), options: .atomic)
        } catch {
            log("couldn't record the window's way home: \(error.localizedDescription)")
        }
    }

    static func forget(window: UInt32) {
        try? FileManager.default.removeItem(at: path(window: window))
    }

    /// Puts back what killed runs left behind.
    @MainActor
    static func run() {
        guard let files = try? FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil) else { return }
        for file in files where file.lastPathComponent.hasPrefix("staged-") {
            guard !Task.isCancelled else { return }
            guard let data = try? Data(contentsOf: file), let record = try? JSONDecoder().decode(Record.self, from: data) else {
                try? FileManager.default.removeItem(at: file)
                continue
            }
            // Its helper is running: that run will put the window back itself.
            if kill(record.helper, 0) == 0 || errno == EPERM { continue }
            defer { if !Task.isCancelled { try? FileManager.default.removeItem(at: file) } }
            guard let live = Windows.live(record.window), live.pid == record.app else { continue }
            // Moved or sized by the person since: theirs now.
            guard abs(live.bounds.width - record.placed.width) <= 2, abs(live.bounds.height - record.placed.height) <= 2 else { continue }
            guard let element = AX.exactWindow(record.window, pid: record.app) else { continue }
            AXUIElementSetMessagingTimeout(element, 1)
            guard !Task.isCancelled, !Stage.isLocked(), CGPreflightScreenCaptureAccess() else { return }
            let error = AX.move(element, to: record.original)
            log("put back window \(record.window), which an earlier run (pid \(record.helper)) left at \(live.bounds): \(AX.name(error))")
        }
    }
}
