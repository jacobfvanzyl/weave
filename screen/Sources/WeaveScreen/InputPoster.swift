import AppKit
import ApplicationServices
import CoreGraphics
import Foundation
import ScreenCore

/// Input for the captured window: clicks, drags, scrolls, keys and text, posted to the window's
/// app alone (`CGEvent.postToPid`), never to the system's event stream. The person's pointer
/// doesn't move, the window isn't raised, and the app isn't brought to the front: the person's
/// keyboard stays where it was. The same works on the person's screen, behind other windows and
/// on a display of the window's own.
///
/// What was measured, on macOS 27.2 with a test window, a WebKit view, an `NSTextView` and Chrome:
///
/// - **An event posted to a process reaches no window** unless it names one, and AppKit takes the
///   point in the window from a field of its own, not from the event's location. An event made as
///   an `NSEvent` for the window's number (`NSEvent.mouseEvent(…windowNumber:…)`) and turned into
///   a `CGEvent` carries both, so that is how every event here is made. AppKit turns the location
///   it is given into the window's from the top left, against a height it chooses (the main
///   display's), which `probe` reads back rather than assumes; a conversion that doesn't come out
///   as expected turns input off with a reason, rather than clicking somewhere else.
/// - **Scrolling and keys** reach the window whether or not its app is active. Keys go to the
///   window's first responder.
/// - **A click** reaches only a view that takes the first click of a window that isn't key (a
///   custom view, Chrome's pages); an `NSTextView`, a WebKit view and most of AppKit treat it as
///   the click that makes the window key and drop it, and an app that isn't active has no key
///   window. So before a press the app is told it is active (an `appKitDefined` event,
///   `applicationActivated`, posted to it alone: AppKit's own state, not the window server's, so
///   the front app, the menu bar and the keyboard stay the person's), and the window is made key
///   by a press just outside its frame (`prime`), which no view takes. After that, clicks, double
///   clicks, drags, right clicks and typing all work. The app is told it is inactive again once
///   input stops (`idleAfter`, or the Block losing focus), unless it has become the front app.
/// - **What didn't work:** events without the window's number (dropped); the window-under-pointer
///   fields alone (delivered to the window at its corner); `AXUIElementCopyElementAtPosition` on a
///   covered window (nothing found); SkyLight's make-key record, as window managers use it (the
///   test app quit). Chrome renders nothing while its window is covered, so a scroll there waits
///   until it's shown.
final class InputPoster: @unchecked Sendable {
    /// The window's size in points and the captured picture's in pixels, which fractions are of.
    struct Picture {
        var width: Double
        var height: Double
        var size: PixelSize
    }

    /// How long after the last input the app is told it is inactive again, unless the Block has
    /// focus.
    static let idleAfter: TimeInterval = 5
    /// How long after the Block loses focus. AppKit takes an app's activation ahead of the input
    /// already waiting for it (measured: a key sent just before was handled after), so not at once.
    static let blurAfter: TimeInterval = 0.25

    private let windowID: CGWindowID
    private let pid: pid_t
    private let picture: @Sendable () -> Picture?
    /// On a desktop the target may have moved off it since the event was
    /// routed. Recheck at delivery, including for a deferred key or drag.
    private let permitted: @Sendable () -> Bool
    private let authorized: @Sendable () -> Bool
    private let focus = InputFocus()
    private let engageOnFocus: Bool
    private let report: @Sendable (Bool, String?) -> Void
    private let queue = DispatchQueue(label: "weave-screen.input", qos: .userInteractive)
    private let source = CGEventSource(stateID: .privateState)

    // On `queue`.
    private var held: Set<Input.Button> = []
    private var keys: [UInt16: Input.Modifiers] = [:]
    /// This helper told the app it is active, and hasn't told it otherwise since.
    private var activated = false
    /// The Block has keyboard focus.
    private var focused = false
    private var idle: DispatchWorkItem?
    private var element: AXUIElement?
    private var available: Bool?
    private var permissionChecked = 0.0
    private var eventNumber = 0
    /// Scroll distances under a point, carried to the next scroll.
    private var carry = (x: 0.0, y: 0.0)
    private var finished = false
    /// Buttons whose press was dropped (`inTitleBar`), so their release is too.
    private var swallowed: Set<Input.Button> = []

    init(windowID: CGWindowID, pid: pid_t, picture: @escaping @Sendable () -> Picture?,
         engageOnFocus: Bool = true,
         authorized: @escaping @Sendable () -> Bool = { true },
         permitted: @escaping @Sendable () -> Bool = { true },
         report: @escaping @Sendable (Bool, String?) -> Void) {
        self.windowID = windowID
        self.pid = pid
        self.picture = picture
        self.engageOnFocus = engageOnFocus
        self.permitted = permitted
        self.authorized = authorized
        self.report = report
    }

    /// Says at the start whether input will reach the window.
    func start() {
        queue.async { _ = self.ready(force: true) }
    }

    /// The Host will only send focus when we've reported that control is
    /// available. Notice grants and revocations even while no input arrives.
    func refreshPermission() {
        queue.async {
            guard !self.finished else { return }
            if !self.ready(force: false), self.focus.grant != nil {
                self.focus.set(false)
                self.focused = false
                self.releaseHeld()
                self.activated = false
            }
        }
    }

    func handle(_ input: Input) {
        let grant: InputFocus.Grant?
        if case .focus(let on) = input {
            grant = focus.set(on)
            if !on {
                queue.async {
                    self.focused = false
                    self.releaseHeld()
                    self.settle(after: Self.blurAfter)
                }
                return
            }
        } else {
            grant = focus.grant
        }
        guard let grant else { return }
        queue.async { self.perform(input, grant: grant) }
    }

    private func releaseHeld() {
        if available == true {
            for button in held {
                if let point = lastPoint { postMouse(upType(button), at: point, button: button, clicks: 1, modifiers: []) }
            }
            for (code, modifiers) in keys { postKey(code, down: false, modifiers: modifiers, isRepeat: false) }
        }
        held.removeAll()
        keys.removeAll()
        swallowed.removeAll()
        carry = (0, 0)
    }

    /// Release even when focus is lost between a press and its corresponding
    /// release. The target and permissions are still checked at delivery.
    func finish(waitForApp: Bool = true) {
        focus.close()
        queue.sync {
            guard !finished else { return }
            releaseHeld()
            // Behind the input already sent (`blurAfter`).
            if activated && waitForApp { usleep(useconds_t(Self.blurAfter * 1_000_000)) }
            deactivate()
            finished = true
        }
    }

    // MARK: Commands

    private var lastPoint: PictureMap.Point?
    /// AX calls may take long enough for a blur, resize or ownership
    /// change to arrive. Check the original grant again at the post itself.
    private var performing: InputFocus.Grant?

    private func mayPost(release: Bool = false) -> Bool {
        guard permitted() else { return false }
        if release { return true }
        guard let performing else { return false }
        return focus.grant == performing && authorized()
    }

    private func perform(_ input: Input, grant: InputFocus.Grant) {
        guard !finished, focus.grant == grant, authorized(), ready(force: false), permitted() else { return }
        performing = grant
        defer { performing = nil }
        switch input {
        case .pointer(let pointer):
            guard let point = point(pointer.x, pointer.y) else { return }
            lastPoint = point
            switch pointer.action {
            case .down:
                if inTitleBar(point) {
                    // A press there starts a drag of the window, which its app follows with the
                    // person's real pointer: the window would jump to wherever that is, off its
                    // own display too. The Block places the window, so the press is dropped.
                    swallowed.insert(pointer.button)
                    return
                }
                engage()
                held.insert(pointer.button)
                postMouse(downType(pointer.button), at: point, button: pointer.button, clicks: pointer.clicks, modifiers: pointer.modifiers)
            case .up:
                if swallowed.remove(pointer.button) != nil { return }
                held.remove(pointer.button)
                postMouse(upType(pointer.button), at: point, button: pointer.button, clicks: pointer.clicks, modifiers: pointer.modifiers)
            case .move:
                let type: NSEvent.EventType = held.contains(.left) ? .leftMouseDragged
                    : held.contains(.right) ? .rightMouseDragged
                    : held.contains(.middle) ? .otherMouseDragged : .mouseMoved
                let button: Input.Button = held.contains(.left) ? .left : held.contains(.right) ? .right : held.contains(.middle) ? .middle : .left
                postMouse(type, at: point, button: button, clicks: 1, modifiers: pointer.modifiers)
            }
        case .scroll(let scroll):
            guard let point = point(scroll.x, scroll.y) else { return }
            postScroll(scroll, at: point)
        case .key(let key):
            // Modifier keys alone change no text: they travel as each event's flags.
            guard !KeyCodes.isModifier(key.keyCode) else { return }
            engage()
            if key.action != .up {
                keys[key.keyCode] = key.modifiers
                postKey(key.keyCode, down: true, modifiers: key.modifiers, isRepeat: key.isRepeat)
            }
            if key.action != .down, keys.removeValue(forKey: key.keyCode) != nil {
                postKey(key.keyCode, down: false, modifiers: key.modifiers, isRepeat: false)
            }
        case .text(let text):
            engage()
            postText(text, grant: grant)
        case .focus(let on):
            focused = on
            if on && engageOnFocus { engage() }
        }
        settle(after: input == .focus(false) ? Self.blurAfter : Self.idleAfter)
    }

    /// Whether a point of the window is in its title bar, measured from its close, minimize or
    /// zoom button, which sits in the middle of it. A window with none has no title bar to drag.
    private func inTitleBar(_ point: PictureMap.Point) -> Bool {
        _ = focusedWindowIsThis()
        guard let element, let frame = AX.frame(element) else { return false }
        for name in [kAXCloseButtonAttribute, kAXMinimizeButtonAttribute, kAXZoomButtonAttribute] {
            var value: CFTypeRef?
            guard AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success,
                  let value, CFGetTypeID(value) == AXUIElementGetTypeID(),
                  let button = AX.frame(unsafeDowncast(value, to: AXUIElement.self)) else { continue }
            let height = min(80, max(22, 2 * (button.midY - frame.minY)))
            return point.y < height
        }
        return false
    }

    /// The window's point at a fraction of the picture.
    private func point(_ fx: Double, _ fy: Double) -> PictureMap.Point? {
        guard let picture = picture() else { return nil }
        return PictureMap.windowPoint(fx: fx, fy: fy, width: picture.width, height: picture.height, picture: picture.size)
    }

    // MARK: Permission

    /// Whether events may be posted, checked at most every two seconds; a change is reported.
    private func ready(force: Bool) -> Bool {
        let now = ProcessInfo.processInfo.systemUptime
        if !force, let available, now - permissionChecked < 2 { return available }
        permissionChecked = now
        if AXIsProcessTrusted() && CGPreflightPostEventAccess() {
            if available != true {
                available = true
                report(true, nil)
            }
            return true
        }
        if available != false {
            available = false
            report(false, "Accessibility isn't allowed for weave-screen, so it can't click or type in the window; "
                + "allow the app that runs the weave Host in System Settings, Privacy & Security, Accessibility")
        }
        return false
    }

    private func refuse(_ reason: String) {
        log(reason)
        if available != false {
            available = false
            report(false, reason)
        }
    }

    // MARK: Activation

    /// Before a press, a key or text: the app told it is active and the window made key, once
    /// until the app is told otherwise. When the app is the person's front app, it is active for
    /// real, and the window is made key only if another of the app's windows is.
    ///
    /// Accessibility can't say whether a window is key in an app that only AppKit thinks active:
    /// the window's `AXFocused` stays false, and the app's `AXFocusedWindow` names the window it
    /// last had whether or not it is key now (measured). So the window is made key once after each
    /// activation, and a press that comes later never makes another (which would close a menu the
    /// last one opened).
    private func engage() {
        if frontPID() == pid {
            activated = false
            if focusedWindowIsThis() != true { prime() }
            return
        }
        guard !activated else { return }
        postApp(.applicationActivated)
        activated = true
        prime()
    }

    /// After input: unless the Block holds focus, the app is told it is inactive once input has
    /// stopped for a while.
    private func settle(after delay: TimeInterval) {
        idle?.cancel()
        guard activated, !focused else { return }
        let work = DispatchWorkItem { [weak self] in self?.deactivate() }
        idle = work
        queue.asyncAfter(deadline: .now() + delay, execute: work)
    }

    private func deactivate() {
        idle?.cancel()
        idle = nil
        guard activated else { return }
        activated = false
        // The person made it the front app meanwhile: it's theirs, and active for real.
        if frontPID() == pid { return }
        postApp(.applicationDeactivated)
    }

    private func postApp(_ subtype: NSEvent.EventSubtype) {
        guard let event = NSEvent.otherEvent(with: .appKitDefined, location: .zero, modifierFlags: [],
                                             timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: Int(windowID),
                                             context: nil, subtype: subtype.rawValue, data1: 0, data2: 0)?.cgEvent else { return }
        if mayPost(release: subtype == .applicationDeactivated) { event.postToPid(pid) }
    }

    /// A press and release just outside the window's frame, which makes it key and reaches no
    /// view in it.
    private func prime() {
        let outside = PictureMap.Point(x: -40, y: -40)
        postMouse(.leftMouseDown, at: outside, button: .left, clicks: 1, modifiers: [])
        postMouse(.leftMouseUp, at: outside, button: .left, clicks: 1, modifiers: [])
    }

    /// Whether the app's focused window, by Accessibility, is this one, which in the front app
    /// is its key window; nil when that can't be said.
    private func focusedWindowIsThis() -> Bool? {
        guard AXIsProcessTrusted() else { return nil }
        let app = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(app, 0.25)
        if element == nil { element = AX.exactWindow(windowID, pid: pid) }
        guard let element else { return nil }
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(app, kAXFocusedWindowAttribute as CFString, &value) == .success,
              let value, CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
        return CFEqual(value, element)
    }

    /// The front app's process, from the process manager, which answers for now; the workspace's
    /// answer is kept up to date only by a run loop this process may not run.
    private func frontPID() -> pid_t {
        typealias FrontProcess = @convention(c) (UnsafeMutableRawPointer) -> OSStatus
        typealias ProcessPID = @convention(c) (UnsafeRawPointer, UnsafeMutablePointer<pid_t>) -> OSStatus
        let here = UnsafeMutableRawPointer(bitPattern: -2)
        if let front = dlsym(here, "GetFrontProcess"), let forPID = dlsym(here, "GetProcessPID") {
            var psn = (UInt32(0), UInt32(0))
            var pid: pid_t = 0
            let ok = withUnsafeMutablePointer(to: &psn) { psnPointer -> Bool in
                unsafeBitCast(front, to: FrontProcess.self)(UnsafeMutableRawPointer(psnPointer)) == noErr
                    && unsafeBitCast(forPID, to: ProcessPID.self)(UnsafeRawPointer(psnPointer), &pid) == noErr
            }
            if ok { return pid }
        }
        return NSWorkspace.shared.frontmostApplication?.processIdentifier ?? 0
    }

    // MARK: Events

    private func downType(_ button: Input.Button) -> NSEvent.EventType {
        switch button {
        case .left: .leftMouseDown
        case .right: .rightMouseDown
        case .middle: .otherMouseDown
        }
    }

    private func upType(_ button: Input.Button) -> NSEvent.EventType {
        switch button {
        case .left: .leftMouseUp
        case .right: .rightMouseUp
        case .middle: .otherMouseUp
        }
    }

    /// A mouse event for the window at `point`, in its points from its top left; nil (and input
    /// turned off) when AppKit doesn't convert it as measured.
    private func mouseEvent(_ type: NSEvent.EventType, at point: PictureMap.Point, clicks: Int, modifiers: Input.Modifiers) -> CGEvent? {
        let now = ProcessInfo.processInfo.systemUptime
        // Where AppKit puts a window's origin when it makes the event.
        guard let probe = NSEvent.mouseEvent(with: .mouseMoved, location: .zero, modifierFlags: [], timestamp: now,
                                             windowNumber: Int(windowID), context: nil, eventNumber: 0, clickCount: 0,
                                             pressure: 0)?.cgEvent?.location else { return nil }
        let location = NSPoint(x: point.x - probe.x, y: probe.y - point.y)
        let pressed = [.leftMouseDown, .rightMouseDown, .otherMouseDown, .leftMouseDragged, .rightMouseDragged, .otherMouseDragged].contains(type)
        eventNumber += 1
        guard let event = NSEvent.mouseEvent(with: type, location: location, modifierFlags: Self.flags(modifiers), timestamp: now,
                                             windowNumber: Int(windowID), context: nil, eventNumber: eventNumber,
                                             clickCount: clicks, pressure: pressed ? 1 : 0)?.cgEvent else { return nil }
        guard abs(event.location.x - point.x) < 0.01, abs(event.location.y - point.y) < 0.01 else {
            refuse("this Mac makes input events differently than weave-screen expects, so input is off "
                + "(asked for \(point.x),\(point.y) in the window, made \(event.location))")
            return nil
        }
        event.flags = Self.cgFlags(modifiers)
        return event
    }

    private func postMouse(_ type: NSEvent.EventType, at point: PictureMap.Point, button: Input.Button, clicks: Int, modifiers: Input.Modifiers) {
        guard let event = mouseEvent(type, at: point, clicks: clicks, modifiers: modifiers) else { return }
        event.setIntegerValueField(.mouseEventClickState, value: Int64(clicks))
        if button == .middle { event.setIntegerValueField(.mouseEventButtonNumber, value: 2) }
        let releasing = type == .leftMouseUp || type == .rightMouseUp || type == .otherMouseUp
        if mayPost(release: releasing) { event.postToPid(pid) }
    }

    /// A scroll is a mouse event at the point, which carries the window's number and the point
    /// in it, turned into a scroll wheel event, as there is no `NSEvent` maker for one.
    private func postScroll(_ scroll: Input.Scroll, at point: PictureMap.Point) {
        guard let picture = picture(),
              let distance = PictureMap.windowDistance(dx: scroll.dx, dy: scroll.dy, width: picture.width, height: picture.height, picture: picture.size),
              let event = mouseEvent(.mouseMoved, at: point, clicks: 0, modifiers: scroll.modifiers) else { return }
        // A page's wheel scrolls down for a positive distance; a Mac's scroll event for a negative.
        let x = -distance.x + carry.x
        let y = -distance.y + carry.y
        let wholeX = x.rounded(.towardZero)
        let wholeY = y.rounded(.towardZero)
        carry = (x - wholeX, y - wholeY)
        if scroll.phase == .ended { carry = (0, 0) }
        event.type = .scrollWheel
        event.setIntegerValueField(.scrollWheelEventIsContinuous, value: 1)
        event.setIntegerValueField(.scrollWheelEventPointDeltaAxis1, value: Int64(wholeY))
        event.setIntegerValueField(.scrollWheelEventPointDeltaAxis2, value: Int64(wholeX))
        event.setDoubleValueField(.scrollWheelEventFixedPtDeltaAxis1, value: wholeY)
        event.setDoubleValueField(.scrollWheelEventFixedPtDeltaAxis2, value: wholeX)
        event.setIntegerValueField(.scrollWheelEventDeltaAxis1, value: Int64((wholeY / 10).rounded()))
        event.setIntegerValueField(.scrollWheelEventDeltaAxis2, value: Int64((wholeX / 10).rounded()))
        if let phase = scroll.phase {
            // kCGScrollPhaseBegan, Changed, Ended.
            let value: Int64 = switch phase {
            case .began: 1
            case .changed: 2
            case .ended: 4
            }
            event.setIntegerValueField(.scrollWheelEventScrollPhase, value: value)
        }
        if mayPost() { event.postToPid(pid) }
    }

    /// A key by its code: the characters it types under the person's keyboard layout come from a
    /// key event made for that code, then the event is made again for the window.
    private func postKey(_ keyCode: UInt16, down: Bool, modifiers: Input.Modifiers, isRepeat: Bool) {
        guard let typed = CGEvent(keyboardEventSource: source, virtualKey: keyCode, keyDown: down) else { return }
        typed.flags = Self.cgFlags(modifiers)
        let characters = NSEvent(cgEvent: typed)
        postKeyEvent(keyCode, down: down, characters: characters?.characters ?? "",
                     ignoringModifiers: characters?.charactersIgnoringModifiers ?? "", modifiers: modifiers, isRepeat: isRepeat)
    }

    /// Text, a character at a time, each a key down and up that carries it. A character a US
    /// keyboard types comes with that key (shift too where it takes one), so an app that reads the
    /// key, as a terminal does, sees the one that types it; any other comes with no key's code
    /// but its own. A line break is Return and a tab Tab.
    private func postText(_ text: String, grant: InputFocus.Grant) {
        for character in text {
            guard focus.grant == grant, authorized(), permitted() else { return }
            let typing = KeyCodes.typing(character)
            if let typing, typing.keyCode == KeyCodes.returnKey || typing.keyCode == KeyCodes.tab {
                postKey(typing.keyCode, down: true, modifiers: [], isRepeat: false)
                postKey(typing.keyCode, down: false, modifiers: [], isRepeat: false)
                continue
            }
            let string = String(character)
            let modifiers: Input.Modifiers = typing?.shift == true ? [.shift] : []
            for down in [true, false] {
                postKeyEvent(typing?.keyCode ?? 0, down: down, characters: string, ignoringModifiers: string,
                             modifiers: modifiers, isRepeat: false)
            }
        }
    }

    private func postKeyEvent(_ keyCode: UInt16, down: Bool, characters: String, ignoringModifiers: String,
                              modifiers: Input.Modifiers, isRepeat: Bool) {
        guard let event = NSEvent.keyEvent(with: down ? .keyDown : .keyUp, location: .zero, modifierFlags: Self.flags(modifiers),
                                           timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: Int(windowID),
                                           context: nil, characters: characters, charactersIgnoringModifiers: ignoringModifiers,
                                           isARepeat: isRepeat, keyCode: keyCode)?.cgEvent else { return }
        event.flags = Self.cgFlags(modifiers)
        if mayPost(release: !down) { event.postToPid(pid) }
    }

    static func flags(_ modifiers: Input.Modifiers) -> NSEvent.ModifierFlags {
        var flags: NSEvent.ModifierFlags = []
        if modifiers.contains(.shift) { flags.insert(.shift) }
        if modifiers.contains(.control) { flags.insert(.control) }
        if modifiers.contains(.option) { flags.insert(.option) }
        if modifiers.contains(.command) { flags.insert(.command) }
        return flags
    }

    static func cgFlags(_ modifiers: Input.Modifiers) -> CGEventFlags {
        var flags: CGEventFlags = []
        if modifiers.contains(.shift) { flags.insert(.maskShift) }
        if modifiers.contains(.control) { flags.insert(.maskControl) }
        if modifiers.contains(.option) { flags.insert(.maskAlternate) }
        if modifiers.contains(.command) { flags.insert(.maskCommand) }
        return flags
    }
}
