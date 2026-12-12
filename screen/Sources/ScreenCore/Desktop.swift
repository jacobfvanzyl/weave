import CoreGraphics
import Foundation

/// Decisions shared by capture, input and mode changes. The operating system can
/// recycle a display number. A matching number alone never authorizes a stream.
public struct DesktopIdentity: Equatable, Sendable {
    public let id: UInt32
    public let vendor: UInt32
    public let product: UInt32
    public let serial: UInt32

    public init(id: UInt32, vendor: UInt32, product: UInt32, serial: UInt32) {
        self.id = id
        self.vendor = vendor
        self.product = product
        self.serial = serial
    }

    public func permits(_ current: Self, online: Bool, mirrored: Bool, main: Bool, unlocked: Bool) -> Bool {
        id != 0 && current == self && online && !mirrored && !main && unlocked
    }

    public func isNew(among previous: [UInt32]) -> Bool {
        id != 0 && !previous.isEmpty && !previous.contains(id)
    }
}

public enum DesktopLayout {
    /// A whole display, including its menu bar. Keep the Block's proportions
    /// when a small phone asks for a size below a usable desktop mode.
    public static func points(box: PixelSize, scale: Int) -> VirtualLayout.Size {
        let width = Double(max(box.width, 2)) / Double(scale == 2 ? 2 : 1)
        let height = Double(max(box.height, 2)) / Double(scale == 2 ? 2 : 1)
        let minimum = VirtualLayout.minDisplayPoints
        let maximum = VirtualLayout.maxDisplayPixels / (scale == 2 ? 2 : 1)
        let up = max(1, Double(minimum.width) / width, Double(minimum.height) / height)
        let factor = min(up, Double(maximum) / max(width, height))
        return .init(width: max(minimum.width, Int((factor * width).rounded())),
                     height: max(minimum.height, Int((factor * height).rounded())))
    }

    /// A balanced grid in the display's visible area, with a full last row. A nil
    /// size can be resized. Try different column counts before giving up on a
    /// fixed-size window, and never move it across the edge of its cell.
    public static func tiles(visible: CGRect, fixed: [CGSize?]) -> [CGRect]? {
        guard !visible.isEmpty, !visible.isInfinite else { return nil }
        let n = fixed.count
        guard n > 0 else { return [] }
        let gap: CGFloat = 10
        var best: [CGRect]?
        var score = CGFloat.infinity
        for columns in 1...n {
            let rows = (n + columns - 1) / columns
            let height = ((visible.height - gap) / CGFloat(rows)).rounded(.down)
            let width = ((visible.width - gap) / CGFloat(columns)).rounded(.down)
            guard width > gap, height > gap else { continue }
            // Favor landscape cells and avoid a nearly empty final row.
            let unused = CGFloat(rows * columns - n) / CGFloat(n)
            let cost = abs(log((width - gap) / (height - gap) / 1.4)) + unused
            guard cost < score else { continue }
            var frames: [CGRect] = []
            for (index, size) in fixed.enumerated() {
                let row = index / columns
                let across = min(columns, n - row * columns)
                let step = ((visible.width - gap) / CGFloat(across)).rounded(.down)
                let cell = CGRect(x: visible.minX + gap + CGFloat(index % columns) * step,
                                  y: visible.minY + gap + CGFloat(row) * height,
                                  width: step - gap, height: height - gap)
                guard let size else { frames.append(cell); continue }
                guard size.width > 0, size.height > 0, size.width <= cell.width, size.height <= cell.height else { break }
                frames.append(CGRect(x: cell.minX + ((cell.width - size.width) / 2).rounded(.down),
                                     y: cell.minY + ((cell.height - size.height) / 2).rounded(.down),
                                     width: size.width, height: size.height))
            }
            if frames.count == n {
                best = frames
                score = cost
            }
        }
        return best
    }

    /// A newly brought window keeps its size when possible. Leave the title
    /// bars of earlier windows reachable, even on a narrow display.
    public static func placement(original: CGRect, visible: CGRect, index: Int) -> CGRect {
        let inset = CGFloat(12 + (index % 6) * 24)
        let width = min(original.width, visible.width - inset - 12)
        let height = min(original.height, visible.height - inset - 12)
        guard width > 0, height > 0 else { return .zero }
        return CGRect(x: visible.minX + inset, y: visible.minY + inset, width: width, height: height)
    }
}

/// Resolves an input event in the display's *current* geometry. A visible window
/// above a managed one eats the click, even if it belongs to the same app.
/// No path here produces an event for the system or for the display itself.
public struct DesktopInput: Sendable {
    public struct Window: Equatable, Sendable {
        public let id: UInt32
        public let pid: Int32
        public let frame: CGRect

        public init(id: UInt32, pid: Int32, frame: CGRect) {
            self.id = id
            self.pid = pid
            self.frame = frame
        }
    }

    public struct Routed: Equatable, Sendable {
        public let target: Window
        public let event: Input
    }

    public init() {}

    public private(set) var focused = false
    private var selected: UInt32?
    private var pressed: UInt32?
    private var dragPoint: PictureMap.Point?
    private var held: Set<Input.Button> = []

    public mutating func focus(_ value: Bool) {
        focused = value
        if !value { selected = nil; pressed = nil; dragPoint = nil; held.removeAll() }
    }

    public mutating func forget(_ id: UInt32) {
        if selected == id { selected = nil }
        if pressed == id { pressed = nil; dragPoint = nil; held.removeAll() }
    }

    /// The caller supplies the window server's front-to-back order, including
    /// obstructions. Only a fully contained, positively identified managed
    /// window may receive input. Keys require a click in the current focus.
    public mutating func route(_ event: Input, display: CGRect, picture: PixelSize,
                               windows: [Window], managed: [UInt32: Int32]) -> Routed? {
        guard focused, !display.isEmpty else { return nil }
        func eligible(_ w: Window) -> Bool {
            w.id > 0 && w.pid > 0 && managed[w.id] == w.pid && !w.frame.isEmpty && display.contains(w.frame)
        }
        func at(_ x: Double, _ y: Double) -> (Window, Double, Double)? {
            guard let mapped = PictureMap.windowPoint(fx: x, fy: y, width: display.width, height: display.height, picture: picture) else { return nil }
            let point = CGPoint(x: display.minX + mapped.x, y: display.minY + mapped.y)
            guard let top = windows.first(where: { $0.frame.contains(point) }), eligible(top) else { return nil }
            return (top, (point.x - top.frame.minX) / top.frame.width, (point.y - top.frame.minY) / top.frame.height)
        }
        switch event {
        case .focus: return nil
        case .key, .text:
            guard let selected, let target = windows.first(where: { $0.id == selected }), eligible(target) else { return nil }
            return Routed(target: target, event: event)
        case .pointer(var p):
            if p.action == .down { selected = nil }
            guard let (window, x, y) = at(p.x, p.y), pressed == nil || pressed == window.id else {
                // A drag ending outside its original window must release there,
                // never on a different app's window.
                if p.action == .up, let pressed, let dragPoint, held.remove(p.button) != nil {
                    if held.isEmpty { self.pressed = nil; self.dragPoint = nil }
                    guard let target = windows.first(where: { $0.id == pressed }), eligible(target) else { return nil }
                    p.x = dragPoint.x; p.y = dragPoint.y
                    return Routed(target: target, event: .pointer(p))
                }
                return nil
            }
            switch p.action {
            case .down:
                selected = window.id
                pressed = window.id
                held.insert(p.button)
            case .up:
                guard held.remove(p.button) != nil else { return nil }
                if held.isEmpty { pressed = nil }
            case .move: break
            }
            dragPoint = pressed == nil ? nil : .init(x: x, y: y)
            p.x = x; p.y = y
            return Routed(target: window, event: .pointer(p))
        case .scroll(var s):
            guard let (window, x, y) = at(s.x, s.y),
                  let distance = PictureMap.windowDistance(dx: s.dx, dy: s.dy, width: display.width,
                                                           height: display.height, picture: picture) else { return nil }
            s.x = x; s.y = y
            s.dx = distance.x / window.frame.width
            s.dy = distance.y / window.frame.height
            return Routed(target: window, event: .scroll(s))
        }
    }
}
