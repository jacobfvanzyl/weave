import ApplicationServices
import CoreGraphics
import Foundation
import Security

/// Only window numbers and owning processes are retained. Never match on a
/// title, a frontmost application, the first visible window or its position.
struct ApplicationWindow {
    let id: CGWindowID
    let pid: pid_t
    let element: AXUIElement
    let frame: CGRect
    let resizable: Bool

    struct Snapshot: Sendable {
        let ids: Set<CGWindowID>
        let owners: Set<pid_t>
        let visible: [CGWindowID]

        static func read(for pid: pid_t? = nil) -> Snapshot? {
            guard let list = CGWindowListCopyWindowInfo(.excludeDesktopElements, kCGNullWindowID) as? [[String: Any]],
                  !list.isEmpty else { return nil }
            var ids: Set<CGWindowID> = []
            var owners: Set<pid_t> = []
            var visible: [CGWindowID] = []
            for row in list {
                guard let owner = (row[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value,
                      let id = (row[kCGWindowNumber as String] as? NSNumber)?.uint32Value else { return nil }
                if let pid {
                    if owner == pid, (row[kCGWindowLayer as String] as? NSNumber)?.intValue == 0,
                       (row[kCGWindowIsOnscreen as String] as? NSNumber)?.boolValue == true {
                        visible.append(id)
                    }
                } else {
                    ids.insert(id)
                    owners.insert(owner)
                }
            }
            return Snapshot(ids: ids, owners: owners, visible: visible)
        }
    }

    /// Seeing several windows at any point, a recycled number, or a different
    /// main window while the app settles makes an automatic move ambiguous.
    struct Selection {
        enum Outcome: Equatable { case wait, reject, ready(CGWindowID) }
        let previous: Snapshot
        private var candidate: CGWindowID?
        private var confirmed = false

        init(previous: Snapshot) { self.previous = previous }

        mutating func observe(_ visible: [CGWindowID], main: CGWindowID?) -> Outcome {
            guard visible.count <= 1 else { return .reject }
            guard let id = visible.first else { return candidate == nil ? .wait : .reject }
            guard id != kCGNullWindowID, !previous.ids.contains(id), candidate == nil || candidate == id else { return .reject }
            candidate = id
            guard let main else { return confirmed ? .reject : .wait }
            guard main == id else { return .reject }
            if confirmed { return .ready(id) }
            confirmed = true
            return .wait
        }
    }

    enum Probe: Sendable {
        case wait
        case reject
        case ready(Unchecked<ApplicationWindow>)
    }

    /// Run away from the main actor. A hung app never holds up the desktop's
    /// input, command reader, or teardown. Each AX call has a short timeout.
    static func probe(pid: pid_t, expected: CGWindowID) -> Probe {
        let app = AXUIElementCreateApplication(pid)
        guard AXUIElementSetMessagingTimeout(app, 0.1) == .success else { return .reject }
        var windows: CFTypeRef?
        guard AXUIElementCopyAttributeValue(app, kAXWindowsAttribute as CFString, &windows) == .success,
              let elements = windows as? [AXUIElement], let element = elements.first else { return .wait }
        guard elements.count == 1 else { return .reject }
        guard AXUIElementSetMessagingTimeout(element, 0.1) == .success else { return .reject }
        var main: CFTypeRef?
        var subrole: CFTypeRef?
        guard AXUIElementCopyAttributeValue(app, kAXMainWindowAttribute as CFString, &main) == .success,
              let main, CFEqual(main, element),
              AXUIElementCopyAttributeValue(element, kAXSubroleAttribute as CFString, &subrole) == .success,
              subrole as? String == kAXStandardWindowSubrole,
              let id = VirtualDisplay.windowID(element, pid: pid) else { return .wait }
        guard id == expected else { return .reject }
        guard AX.settable(element, kAXPositionAttribute), let frame = AX.frame(element),
              !AX.bool(element, kAXMinimizedAttribute), !AX.bool(element, "AXFullScreen") else { return .wait }
        return .ready(Unchecked(ApplicationWindow(id: id, pid: pid, element: element, frame: frame,
                                                 resizable: AX.settable(element, kAXSizeAttribute))))
    }

    /// Verify the process returned by Launch Services against the same code
    /// directory hash we inspected, in addition to the bundle and binary URLs.
    static func signedProcess(_ pid: pid_t, matches application: LocalApplication) -> Bool {
        var code: SecCode?
        var executable: SecStaticCode?
        var signing: CFDictionary?
        let attributes = [kSecGuestAttributePid as String: NSNumber(value: pid)]
        guard SecCodeCopyGuestWithAttributes(nil, attributes as CFDictionary, [], &code) == errSecSuccess, let code,
              SecCodeCheckValidity(code, .noNetworkAccess, nil) == errSecSuccess,
              SecCodeCopyStaticCode(code, [], &executable) == errSecSuccess, let executable,
              SecCodeCopySigningInformation(executable, [], &signing) == errSecSuccess,
              let info = signing as? [String: Any] else { return false }
        return info[kSecCodeInfoUnique as String] as? Data == application.signature
            && info[kSecCodeInfoIdentifier as String] as? String == application.bundleId
    }
}
