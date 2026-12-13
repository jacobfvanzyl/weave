// Adapted from Sill (https://github.com/Saffsanity/sill), Apache-2.0, at commit
// aea35475f28a747dff8265ab416508f0ed1beef6: `Sources/SillHost/VirtualDisplay.swift` (the private
// classes looked up through the Objective-C runtime with each method's type encoding checked
// before it is called, the descriptor, the settings with one mode in points and hiDPI, and
// selecting the requested mode with public CoreGraphics). Changed for weave-screen: the mode can
// be changed on a live display, the new display is placed in the arrangement, and the retained
// display's identity is checked before selecting a mode, positioning it or passing on frames.

import AppKit
import ApplicationServices
import CoreGraphics
import Foundation
import ObjectiveC
import ScreenCore

/// A display that exists only in software, made with CoreGraphics' **private** `CGVirtualDisplay`.
///
/// This file fences the private display API and the window identity check for AX. `CGVirtualDisplay`,
/// `CGVirtualDisplayDescriptor`, `CGVirtualDisplaySettings` and `CGVirtualDisplayMode` are in
/// CoreGraphics but in no public header; Apple can change or remove them in any release. Every
/// class and selector is looked up by name and its type encoding checked before the call, so a
/// missing or changed API is a thrown failure. A window can still be captured where it is.
/// A dedicated desktop always stops if this display is unavailable.
///
/// Lifetime: the display exists exactly as long as this object holds the `CGVirtualDisplay`.
/// `destroy()` removes it, and so does the process ending, however it ends.
///
/// Event loop: the owning process must run `NSApplication.shared.run()`. The window server tells
/// a process about new displays and modes through the app's event port, which only AppKit's loop
/// drains: without it this process's CoreGraphics never sees the display's modes, so the HiDPI
/// mode can't be selected (Sill, measured on macOS 27). Create, change and destroy it on the main
/// actor.
@MainActor
final class VirtualDisplay {
    enum Failure: Error, CustomStringConvertible {
        case classMissing(String)
        case selectorMissing(cls: String, selector: String)
        case signatureChanged(cls: String, selector: String, expected: String, found: String)
        case initReturnedNil(String)
        case applySettingsFailed
        case noDisplayID

        var description: String {
            switch self {
            case .classMissing(let c): return "the private class \(c) isn't in CoreGraphics"
            case .selectorMissing(let c, let s): return "the private class \(c) has no \(s)"
            case .signatureChanged(let c, let s, let e, let f): return "\(c) \(s) changed signature: expected \(e), found \(f)"
            case .initReturnedNil(let c): return "\(c) couldn't be made"
            case .applySettingsFailed: return "the window server refused the display's mode"
            case .noDisplayID: return "the virtual display was made without a display id"
            }
        }
    }

    /// Zero once destroyed.
    private(set) var displayID: CGDirectDisplayID = 0
    private let vendor: UInt32
    private let product: UInt32
    private let serial: UInt32
    var identity: DesktopIdentity {
        DesktopIdentity(id: displayID, vendor: vendor, product: product, serial: serial)
    }
    /// The mode asked for last: its size in points and its pixels per point.
    private(set) var points: (width: Int, height: Int)
    private(set) var scale: Int
    let refreshHz: Double
    /// The largest pixel size `apply` may ask for without a new display.
    let maxPixels: (width: Int, height: Int)

    /// The window server removed the display on its own (sleep, display arbitration). Called on
    /// the main actor; not called for `destroy()`.
    var onTerminated: (() -> Void)?

    private var object: AnyObject?
    private let queue = DispatchQueue(label: "weave-screen.virtual-display")

    var isAlive: Bool { object != nil }
    /// In global points, as window frames are.
    var bounds: CGRect { displayID == 0 ? .zero : CGDisplayBounds(displayID) }

    /// - Parameters:
    ///   - points: the size windows see.
    ///   - scale: 2 for HiDPI (a backing store of twice the points each way), else 1.
    ///   - maxPixels: the largest backing store a later `apply` may ask for.
    ///   - vendorID, productID, serialNum: the display's identity. macOS remembers an arrangement
    ///     and a mode per identity, so they are kept stable from run to run.
    init(name: String, points: (width: Int, height: Int), scale: Int, refreshHz: Double,
         maxPixels: (width: Int, height: Int), vendorID: UInt32, productID: UInt32, serialNum: UInt32) throws {
        self.points = points
        self.vendor = vendorID
        self.product = productID
        self.serial = serialNum
        self.scale = scale
        self.refreshHz = refreshHz
        self.maxPixels = maxPixels

        let descriptor = try Runtime.newObject("CGVirtualDisplayDescriptor")
        try Runtime.setObject(descriptor, "setName:", name as NSString)
        try Runtime.setUInt32(descriptor, "setMaxPixelsWide:", UInt32(maxPixels.width))
        try Runtime.setUInt32(descriptor, "setMaxPixelsHigh:", UInt32(maxPixels.height))
        // The physical size sets the DPI macOS reports; about 110 points an inch, as Apple's own
        // Retina panels have, keeps its choice of default mode sensible.
        let mm = CGSize(width: Double(points.width) / 110 * 25.4, height: Double(points.height) / 110 * 25.4)
        try Runtime.setSize(descriptor, "setSizeInMillimeters:", mm)
        try Runtime.setUInt32(descriptor, "setVendorID:", vendorID)
        try Runtime.setUInt32(descriptor, "setProductID:", productID)
        try Runtime.setUInt32(descriptor, "setSerialNum:", serialNum)
        // sRGB-like primaries (Chromium's); without them some releases make a degenerate profile.
        try? Runtime.setPoint(descriptor, "setRedPrimary:", CGPoint(x: 0.6797, y: 0.3203))
        try? Runtime.setPoint(descriptor, "setGreenPrimary:", CGPoint(x: 0.2559, y: 0.6983))
        try? Runtime.setPoint(descriptor, "setBluePrimary:", CGPoint(x: 0.1494, y: 0.0557))
        try? Runtime.setPoint(descriptor, "setWhitePoint:", CGPoint(x: 0.3125, y: 0.3291))
        do {
            try Runtime.setObject(descriptor, "setQueue:", queue)
        } catch {
            try Runtime.setObject(descriptor, "setDispatchQueue:", queue)
        }
        // Believed to be ^(id, CGVirtualDisplay *); taken as raw pointers so another arity can't
        // cause a bad retain.
        let terminated: @convention(block) (UnsafeRawPointer?, UnsafeRawPointer?) -> Void = { [weak self] _, _ in
            Task { @MainActor in
                guard let self, self.object != nil else { return }
                self.onTerminated?()
            }
        }
        try Runtime.setBlock(descriptor, "setTerminationHandler:", terminated)

        let existing = Stage.onlineDisplays()
        guard !Task.isCancelled, !Stage.isLocked(), !existing.isEmpty else { throw Failure.noDisplayID }
        let display = try Runtime.allocInit("CGVirtualDisplay", "initWithDescriptor:", descriptor)
        guard !Task.isCancelled, !Stage.isLocked() else { throw Failure.noDisplayID }
        guard try Self.apply(points: points, scale: scale, refreshHz: refreshHz, to: display) else { throw Failure.applySettingsFailed }
        let id = try Runtime.getUInt32(display, "displayID")
        guard id != 0, !existing.contains(id) else { throw Failure.noDisplayID }
        self.object = display
        self.displayID = id
    }

    // `destroy()` is the way to remove it; a display left to deinit goes with its last reference.

    /// Releases the display: it disappears, and the window server moves what was on it to a real
    /// display. Safe to call twice.
    func destroy() {
        object = nil
        displayID = 0
    }

    /// One mode, given in points; with hiDPI macOS derives it at 1x and at 2x from it.
    private static func apply(points: (width: Int, height: Int), scale: Int, refreshHz: Double, to display: AnyObject) throws -> Bool {
        let mode = try Runtime.newMode(width: UInt32(points.width), height: UInt32(points.height), refreshRate: refreshHz)
        let settings = try Runtime.newObject("CGVirtualDisplaySettings")
        try Runtime.setUInt32(settings, "setHiDPI:", scale == 2 ? 1 : 0)
        try Runtime.setObject(settings, "setModes:", [mode] as NSArray)
        let (fn, sel) = try Runtime.imp(display, "applySettings:", "B@:@", as: Runtime.ApplyFn.self)
        return fn(display, sel, settings).boolValue
    }

    /// A new mode on the live display, within `maxPixels`. The display keeps its id and place.
    func apply(points: (width: Int, height: Int), scale: Int) throws {
        guard let object, !Task.isCancelled, identity.permitsDesktop else { throw Failure.noDisplayID }
        guard try Self.apply(points: points, scale: scale, refreshHz: refreshHz, to: object) else { throw Failure.applySettingsFailed }
        self.points = points
        self.scale = scale
    }

    /// Creation and mode changes require a positive Core Graphics report.
    var hasRequestedMode: Bool { checkMode(established: false) }

    /// Adding a sibling display can make CGDisplayCopyDisplayMode return nil
    /// for an existing one. AppKit can still verify the same screen's actual
    /// point and backing sizes. Never override a contradictory report.
    var keepsRequestedMode: Bool { checkMode(established: true) }

    private func checkMode(established: Bool) -> Bool {
        guard displayID != 0 else { return false }
        let mode = CGDisplayCopyDisplayMode(displayID).map {
            (VirtualLayout.Size(width: $0.width, height: $0.height),
             VirtualLayout.Size(width: $0.pixelWidth, height: $0.pixelHeight))
        }
        return Self.matchesMode(requested: .init(width: points.width, height: points.height),
                                scale: scale, bounds: bounds.size, reported: mode) {
            guard established, let screen = Stage.screen(displayID) else { return nil }
            let size = screen.frame.size
            return (size, screen.convertRectToBacking(CGRect(origin: .zero, size: size)).size)
        }
    }

    nonisolated static func matchesMode(requested: VirtualLayout.Size, scale: Int, bounds: CGSize,
                                        reported: (VirtualLayout.Size, VirtualLayout.Size)?,
                                        backing: () -> (CGSize, CGSize)?) -> Bool {
        guard bounds == CGSize(width: requested.width, height: requested.height) else { return false }
        if let (points, pixels) = reported {
            return VirtualLayout.matchesMode(requested: requested, scale: scale, points: points, pixels: pixels)
        }
        guard let (frame, backing) = backing(), frame == bounds,
              let width = Int(exactly: backing.width), let height = Int(exactly: backing.height) else { return false }
        return VirtualLayout.matchesMode(requested: requested, scale: scale, points: requested,
                                         pixels: .init(width: width, height: height))
    }

    /// The current mode's size in points and pixels, for the log.
    var currentMode: String {
        guard displayID != 0, let mode = CGDisplayCopyDisplayMode(displayID) else { return "no mode" }
        return "\(mode.width)x\(mode.height) pt, \(mode.pixelWidth)x\(mode.pixelHeight) px"
    }

    /// Waits until the display is online at the mode asked for, selecting it with public API if
    /// macOS brought it up at the other one hiDPI derives. False on timeout.
    func waitUntilOnline(timeout: TimeInterval = 3) async -> Bool {
        let deadline = Date().addingTimeInterval(timeout)
        var nextSelect = Date()
        while Date() < deadline {
            if Task.isCancelled || Stage.isLocked() || !isAlive { return false }
            if hasRequestedMode && identity.permitsCapture { return true }
            if bounds.width > 0, Date() >= nextSelect {
                selectRequestedMode()
                nextSelect = Date().addingTimeInterval(0.1)
            }
            try? await Task.sleep(for: .milliseconds(20))
        }
        return hasRequestedMode && identity.permitsCapture
    }

    @discardableResult
    private func selectRequestedMode() -> Bool {
        guard identity.permitsCapture else { return false }
        let options = [kCGDisplayShowDuplicateLowResolutionModes: kCFBooleanTrue] as CFDictionary
        guard let modes = CGDisplayCopyAllDisplayModes(displayID, options) as? [CGDisplayMode],
              let want = modes.first(where: {
                  $0.width == points.width && $0.height == points.height
                    && $0.pixelWidth == points.width * scale && $0.pixelHeight == points.height * scale
              })
        else { return false }
        return configure { config in CGConfigureDisplayWithDisplayMode(config, displayID, want, nil) }
    }

    /// Both window stages and whole desktops must actually be diagonal.
    /// A successful configuration call alone doesn't mean macOS placed it
    /// there. Allow the arrangement to settle, then check the observed bounds.
    func placeAtCorner() async -> Bool {
        guard isAlive, !Task.isCancelled, identity.permitsCapture else { return false }
        if identity.permitsDesktop { return true }
        let others = Stage.onlineDisplays().filter { $0 != displayID }
        let anchors = others.filter { CGDisplayVendorNumber($0) != Stage.vendorID }
        guard !anchors.isEmpty,
              let corner = VirtualLayout.corner(size: bounds.size, anchors: anchors.map(CGDisplayBounds),
                                                obstacles: others.map(CGDisplayBounds), main: CGDisplayBounds(CGMainDisplayID())),
              move(to: corner.origin) else { return false }
        let deadline = Date().addingTimeInterval(0.5)
        while !Task.isCancelled, Date() < deadline, isAlive, identity.permitsCapture {
            if bounds.origin == corner.origin, identity.permitsDesktop { return true }
            try? await Task.sleep(for: .milliseconds(20))
        }
        return false
    }

    /// Puts the display's top-left corner at `origin` in the arrangement, for this login session
    /// only (never saved in the person's display preferences).
    @discardableResult
    private func move(to origin: CGPoint) -> Bool {
        guard identity.permitsCapture, let x = Int32(exactly: origin.x), let y = Int32(exactly: origin.y) else { return false }
        return configure { config in CGConfigureDisplayOrigin(config, displayID, x, y) }
    }

    /// Only configure this display. Never change the system-wide fade or
    /// configure another display, including a recycled display number.
    private func configure(_ body: (CGDisplayConfigRef?) -> CGError) -> Bool {
        var config: CGDisplayConfigRef?
        guard CGBeginDisplayConfiguration(&config) == .success else { return false }
        guard !Task.isCancelled, identity.permitsCapture, body(config) == .success,
              !Task.isCancelled, identity.permitsCapture else {
            CGCancelDisplayConfiguration(config)
            return false
        }
        return CGCompleteDisplayConfiguration(config, .forSession) == .success
    }

    /// Why a virtual display can't be made on this Mac, or nil when every private class and
    /// method is there with the signature this file calls it with. Creates nothing.
    static func unavailable() -> String? {
        let problems = surface.compactMap { entry -> String? in
            let problem = methodProblem(cls: entry.cls, selector: entry.selector, encoding: entry.encoding)
            guard problem != nil, entry.selector == "setQueue:" else { return problem }
            return methodProblem(cls: entry.cls, selector: "setDispatchQueue:", encoding: entry.encoding)
        }
        return problems.isEmpty ? nil : problems.joined(separator: "; ")
    }

    /// Looking up the symbol does not instantiate an AX element or request access.
    nonisolated static var windowNumberSymbol: UnsafeMutableRawPointer? {
        dlsym(UnsafeMutableRawPointer(bitPattern: -2), "_AXUIElementGetWindow")
    }

    /// There is no public AX API for the WindowServer number. Never guess by
    /// title or frame when a person specifically asked to move a window.
    nonisolated static func windowID(_ element: AXUIElement, pid: pid_t) -> CGWindowID? {
        var owner: pid_t = 0
        guard pid > 0, AXUIElementGetPid(element, &owner) == .success, owner == pid,
              let symbol = windowNumberSymbol else { return nil }
        typealias GetNumber = @convention(c) (AXUIElement, UnsafeMutablePointer<CGWindowID>) -> AXError
        var number = kCGNullWindowID
        guard unsafeBitCast(symbol, to: GetNumber.self)(element, &number) == .success,
              number != kCGNullWindowID else { return nil }
        return number
    }

    /// Every private class, selector and type encoding called here (offsets stripped). A `BOOL`
    /// return is spelled "B" or "c" depending on how CoreGraphics was built (Sill saw both).
    private static let surface: [(cls: String, selector: String, encoding: String)] = [
        ("CGVirtualDisplayDescriptor", "init", "@@:"),
        ("CGVirtualDisplayDescriptor", "setName:", "v@:@"),
        ("CGVirtualDisplayDescriptor", "setMaxPixelsWide:", "v@:I"),
        ("CGVirtualDisplayDescriptor", "setMaxPixelsHigh:", "v@:I"),
        ("CGVirtualDisplayDescriptor", "setSizeInMillimeters:", "v@:{CGSize=dd}"),
        ("CGVirtualDisplayDescriptor", "setVendorID:", "v@:I"),
        ("CGVirtualDisplayDescriptor", "setProductID:", "v@:I"),
        ("CGVirtualDisplayDescriptor", "setSerialNum:", "v@:I"),
        ("CGVirtualDisplayDescriptor", "setQueue:", "v@:@"),
        ("CGVirtualDisplayDescriptor", "setTerminationHandler:", "v@:@?"),
        ("CGVirtualDisplay", "initWithDescriptor:", "@@:@"),
        ("CGVirtualDisplay", "applySettings:", "B@:@"),
        ("CGVirtualDisplay", "displayID", "I@:"),
        ("CGVirtualDisplayMode", "initWithWidth:height:refreshRate:", "@@:IId"),
        ("CGVirtualDisplaySettings", "init", "@@:"),
        ("CGVirtualDisplaySettings", "setHiDPI:", "v@:I"),
        ("CGVirtualDisplaySettings", "setModes:", "v@:@"),
    ]

    private static func methodProblem(cls: String, selector: String, encoding: String) -> String? {
        do {
            _ = try Runtime.method(Runtime.cls(cls), selector, encoding)
            return nil
        } catch {
            return "\(error)"
        }
    }
}

extension DesktopIdentity {
    /// Delivery and control both fail closed when a monitor is attached,
    /// removed or rearranged into an edge contact with our display.
    var permitsDesktop: Bool {
        guard permitsCapture else { return false }
        let ids = Stage.onlineDisplays()
        guard ids.contains(id) else { return false }
        let others = ids.filter { $0 != id }
        let anchors = others.filter { CGDisplayVendorNumber($0) != Stage.vendorID }
        return VirtualLayout.isDiagonal(CGDisplayBounds(id), anchors: anchors.map(CGDisplayBounds),
                                        obstacles: others.map(CGDisplayBounds))
    }

    /// Re-evaluate at delivery time, including on the capture queue. A mode
    /// change, lock or loss must never retarget a display stream to the Mac.
    var permitsCapture: Bool {
        guard id != 0 else { return false }
        let current = Self(id: id, vendor: CGDisplayVendorNumber(id), product: CGDisplayModelNumber(id),
                           serial: CGDisplaySerialNumber(id))
        return permits(current, online: CGDisplayIsOnline(id) != 0 && CGDisplayIsActive(id) != 0,
                       mirrored: CGDisplayIsInMirrorSet(id) != 0 || CGDisplayIsInHWMirrorSet(id) != 0
                          || CGDisplayMirrorsDisplay(id) != kCGNullDirectDisplay,
                       main: id == CGMainDisplayID() || CGDisplayIsMain(id) != 0 || CGDisplayIsBuiltin(id) != 0,
                       unlocked: !Stage.isLocked())
    }
}

// MARK: - Objective-C runtime access

/// Private classes and methods looked up by name, each method's type encoding checked against
/// what this code was written for before its implementation is called.
private enum Runtime {
    static func cls(_ name: String) throws -> AnyClass {
        guard let c = NSClassFromString(name) else { throw VirtualDisplay.Failure.classMissing(name) }
        return c
    }

    /// `v24@0:8@16` → `v@:@`: offsets vary by architecture; the types are what matter.
    static func normalized(_ encoding: String) -> String { String(encoding.filter { !$0.isNumber }) }

    static func accepted(_ expected: String) -> [String] {
        expected.first == "B" ? [expected, "c" + expected.dropFirst()] : [expected]
    }

    static func method(_ c: AnyClass, _ selector: String, _ encoding: String) throws -> (IMP, Selector) {
        let sel = NSSelectorFromString(selector)
        guard let method = class_getInstanceMethod(c, sel) else {
            throw VirtualDisplay.Failure.selectorMissing(cls: NSStringFromClass(c), selector: selector)
        }
        let found = method_getTypeEncoding(method).map { normalized(String(cString: $0)) } ?? "?"
        let ok = accepted(encoding)
        guard ok.contains(found) else {
            throw VirtualDisplay.Failure.signatureChanged(cls: NSStringFromClass(c), selector: selector,
                                                         expected: ok.joined(separator: " or "), found: found)
        }
        return (method_getImplementation(method), sel)
    }

    static func imp<F>(_ target: AnyObject, _ selector: String, _ encoding: String, as: F.Type) throws -> (F, Selector) {
        guard let c = object_getClass(target) else { throw VirtualDisplay.Failure.classMissing("(class of an object)") }
        let (imp, sel) = try method(c, selector, encoding)
        return (unsafeBitCast(imp, to: F.self), sel)
    }

    static func newObject(_ className: String) throws -> NSObject {
        guard let type = try cls(className) as? NSObject.Type else {
            throw VirtualDisplay.Failure.classMissing("\(className) (not an NSObject)")
        }
        _ = try method(type, "init", "@@:")
        return type.init()
    }

    typealias AllocFn = @convention(c) (AnyClass, Selector) -> UnsafeMutableRawPointer?
    typealias InitObjFn = @convention(c) (UnsafeMutableRawPointer, Selector, AnyObject) -> UnsafeMutableRawPointer?
    typealias InitModeFn = @convention(c) (UnsafeMutableRawPointer, Selector, UInt32, UInt32, Double) -> UnsafeMutableRawPointer?
    typealias SetObjFn = @convention(c) (AnyObject, Selector, AnyObject) -> Void
    typealias SetUIntFn = @convention(c) (AnyObject, Selector, UInt32) -> Void
    typealias SetSizeFn = @convention(c) (AnyObject, Selector, CGSize) -> Void
    typealias SetPointFn = @convention(c) (AnyObject, Selector, CGPoint) -> Void
    typealias SetBlockFn = @convention(c) (AnyObject, Selector, @convention(block) (UnsafeRawPointer?, UnsafeRawPointer?) -> Void) -> Void
    typealias GetUIntFn = @convention(c) (AnyObject, Selector) -> UInt32
    typealias ApplyFn = @convention(c) (AnyObject, Selector, AnyObject) -> ObjCBool

    /// `[[Class alloc] <initSelector>:arg]`: alloc returns +1, init consumes it and returns +1.
    static func allocInit(_ className: String, _ initSelector: String, _ arg: AnyObject) throws -> AnyObject {
        let c: AnyClass = try cls(className)
        let (initFn, sel) = try classIMP(c, initSelector, "@@:@", as: InitObjFn.self)
        let raw = try alloc(c)
        guard let obj = initFn(raw, sel, arg) else { throw VirtualDisplay.Failure.initReturnedNil(className) }
        return Unmanaged<AnyObject>.fromOpaque(obj).takeRetainedValue()
    }

    static func newMode(width: UInt32, height: UInt32, refreshRate: Double) throws -> AnyObject {
        let name = "CGVirtualDisplayMode"
        let c: AnyClass = try cls(name)
        let (initFn, sel) = try classIMP(c, "initWithWidth:height:refreshRate:", "@@:IId", as: InitModeFn.self)
        let raw = try alloc(c)
        guard let obj = initFn(raw, sel, width, height, refreshRate) else { throw VirtualDisplay.Failure.initReturnedNil(name) }
        return Unmanaged<AnyObject>.fromOpaque(obj).takeRetainedValue()
    }

    private static func alloc(_ c: AnyClass) throws -> UnsafeMutableRawPointer {
        let sel = NSSelectorFromString("alloc")
        guard let method = class_getClassMethod(c, sel) else {
            throw VirtualDisplay.Failure.selectorMissing(cls: NSStringFromClass(c), selector: "+alloc")
        }
        let fn = unsafeBitCast(method_getImplementation(method), to: AllocFn.self)
        guard let raw = fn(c, sel) else { throw VirtualDisplay.Failure.initReturnedNil(NSStringFromClass(c)) }
        return raw
    }

    private static func classIMP<F>(_ c: AnyClass, _ selector: String, _ encoding: String, as: F.Type) throws -> (F, Selector) {
        let (imp, sel) = try method(c, selector, encoding)
        return (unsafeBitCast(imp, to: F.self), sel)
    }

    static func setObject(_ target: AnyObject, _ selector: String, _ value: AnyObject) throws {
        let (fn, sel) = try imp(target, selector, "v@:@", as: SetObjFn.self)
        fn(target, sel, value)
    }

    static func setUInt32(_ target: AnyObject, _ selector: String, _ value: UInt32) throws {
        let (fn, sel) = try imp(target, selector, "v@:I", as: SetUIntFn.self)
        fn(target, sel, value)
    }

    static func setSize(_ target: AnyObject, _ selector: String, _ value: CGSize) throws {
        let (fn, sel) = try imp(target, selector, "v@:{CGSize=dd}", as: SetSizeFn.self)
        fn(target, sel, value)
    }

    static func setPoint(_ target: AnyObject, _ selector: String, _ value: CGPoint) throws {
        let (fn, sel) = try imp(target, selector, "v@:{CGPoint=dd}", as: SetPointFn.self)
        fn(target, sel, value)
    }

    static func setBlock(_ target: AnyObject, _ selector: String,
                         _ block: @escaping @convention(block) (UnsafeRawPointer?, UnsafeRawPointer?) -> Void) throws {
        let (fn, sel) = try imp(target, selector, "v@:@?", as: SetBlockFn.self)
        fn(target, sel, block)
    }

    static func getUInt32(_ target: AnyObject, _ selector: String) throws -> UInt32 {
        let (fn, sel) = try imp(target, selector, "I@:", as: GetUIntFn.self)
        return fn(target, sel)
    }
}
