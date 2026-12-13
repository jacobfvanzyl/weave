import CoreGraphics
import Foundation

/// The arithmetic of `capture --virtual-display`: how big the display and the window on it are,
/// and where the display goes among the person's displays. Pure; the program does the rest.
public enum VirtualLayout {
    /// A width and height in whole points.
    public struct Size: Equatable, Sendable, CustomStringConvertible {
        public var width: Int
        public var height: Int
        public init(width: Int, height: Int) {
            self.width = width
            self.height = height
        }
        public var description: String { "\(width)x\(height)" }
    }

    /// macOS calls a mode under 800×600 points unusable for the desktop and brings such a display
    /// up at 1x whatever was asked (measured on macOS 27.2: 640×400 at 2x came up 1280×800 at
    /// 1x; 1000×700 at 2x came up at 2x). A smaller Block gets a display this size, with the
    /// window at the Block's size in its top left.
    public static let minDisplayPoints = Size(width: 800, height: 600)
    /// The most pixels a side of the display's backing store has: what the hardware HEVC encoder
    /// takes, and the virtual display's own ceiling in the open projects that use it.
    public static let maxDisplayPixels = 8192
    /// The least a side of the window is asked to be, in points; apps hold their own minimums too.
    public static let minWindowPoints = 100
    /// The menu bar's height, in points, before the display has been measured.
    public static let assumedMenuBar = 40

    /// The display's scale for a Block's scale: 2 (HiDPI) for 1.5 and over, and when none is
    /// given (every device weave has is at least 2x); 1 below. A 3x device gets 2x: the window is
    /// then drawn one pixel per Block pixel, at two thirds of the size the device would draw it.
    public static func displayScale(_ requested: Double?) -> Int {
        guard let requested, requested.isFinite, requested > 0 else { return 2 }
        return requested >= 1.5 ? 2 : 1
    }

    public struct Plan: Equatable, Sendable {
        /// Pixels per point.
        public var scale: Int
        /// The window's size, in points.
        public var window: Size
        /// The display's size, in points: the window's below a band for the menu bar, and never
        /// under `minDisplayPoints`.
        public var display: Size
        /// The window is smaller than the box asked for, held by `maxDisplayPixels`.
        public var limited: Bool

        /// The display's backing store, in pixels.
        public var displayPixels: Size { Size(width: display.width * scale, height: display.height * scale) }
        /// The window's pixels: what is captured, the box when nothing held it.
        public var windowPixels: Size { Size(width: window.width * scale, height: window.height * scale) }
    }

    /// The display and window for an output box of `box` pixels at `scale`, with `menuBar` points
    /// at the top of the display. The window is the box in points, rounded down (an odd pixel side
    /// at 2x loses its last pixel; the box is already even), at least `minWindowPoints`, and at
    /// least `windowAtLeast` (the size an app held its window to, so the display grows to hold
    /// it). Each side of the display is held to `maxDisplayPixels`, and the window with it.
    public static func plan(box: PixelSize, scale: Int, menuBar: Int, windowAtLeast: Size? = nil) -> Plan {
        let scale = scale == 1 ? 1 : 2
        let menuBar = max(0, menuBar)
        let maxPoints = maxDisplayPixels / scale
        var width = max(minWindowPoints, box.width / scale)
        var height = max(minWindowPoints, box.height / scale)
        if let at = windowAtLeast {
            width = max(width, at.width)
            height = max(height, at.height)
        }
        let heldWidth = min(width, maxPoints)
        let heldHeight = min(height, maxPoints - menuBar)
        let limited = heldWidth < box.width / scale || heldHeight < box.height / scale
        let window = Size(width: heldWidth, height: heldHeight)
        let display = Size(width: max(minDisplayPoints.width, window.width),
                           height: max(minDisplayPoints.height, window.height + menuBar))
        return Plan(scale: scale, window: window, display: display, limited: limited)
    }

    // MARK: Where the display goes

    /// A place for the display that touches the person's displays at one point only.
    public struct Corner: Equatable, Sendable {
        /// The display's top-left corner, in global points.
        public var origin: CGPoint
        /// The one point it shares with a real display.
        public var contact: CGPoint
        /// Where a pointer found on the display is put back: just inside the real display, at
        /// the contact.
        public var home: CGPoint
    }

    /// Where a display of `size` points goes so that the pointer can reach it only through a
    /// single point: diagonal to a corner of one of `anchors` (the real displays), overlapping
    /// none of `obstacles` (every display but this one, the real ones among them) and sharing no
    /// edge with any. macOS snaps a display that touches nothing back against the others
    /// (measured: (6000, 6000) became a corner of the nearest display), so one point is the
    /// least contact there is.
    ///
    /// Bottom corners come first, since the top ones are where the menu bar's ends are aimed at;
    /// then the corner farthest from the main display's centre, out of the way. Nil when no corner
    /// is free, which a sane arrangement never has.
    public static func corner(size: CGSize, anchors: [CGRect], obstacles: [CGRect], main: CGRect) -> Corner? {
        var candidates: [(corner: Corner, bottom: Bool, distance: Double)] = []
        for d in anchors {
            let options: [(origin: CGPoint, contact: CGPoint, inward: CGPoint, bottom: Bool)] = [
                (CGPoint(x: d.maxX, y: d.maxY), CGPoint(x: d.maxX, y: d.maxY), CGPoint(x: -1, y: -1), true),
                (CGPoint(x: d.minX - size.width, y: d.maxY), CGPoint(x: d.minX, y: d.maxY), CGPoint(x: 1, y: -1), true),
                (CGPoint(x: d.maxX, y: d.minY - size.height), CGPoint(x: d.maxX, y: d.minY), CGPoint(x: -1, y: 1), false),
                (CGPoint(x: d.minX - size.width, y: d.minY - size.height), CGPoint(x: d.minX, y: d.minY), CGPoint(x: 1, y: 1), false),
            ]
            for option in options {
                let rect = CGRect(origin: option.origin, size: size)
                guard obstacles.allSatisfy({ !overlaps(rect, $0) && !sharesEdge(rect, $0) }) else { continue }
                let home = CGPoint(x: option.contact.x + option.inward.x * 2, y: option.contact.y + option.inward.y * 2)
                let distance = hypot(option.contact.x - main.midX, option.contact.y - main.midY)
                candidates.append((Corner(origin: option.origin, contact: option.contact, home: home), option.bottom, distance))
            }
        }
        return candidates.sorted { a, b in
            if a.bottom != b.bottom { return a.bottom }
            if a.distance != b.distance { return a.distance > b.distance }
            return (a.corner.origin.x, a.corner.origin.y) < (b.corner.origin.x, b.corner.origin.y)
        }.first?.corner
    }

    /// Whether `rect` touches `others` at points only: overlapping none and sharing no edge.
    public static func touchesOnlyAtPoints(_ rect: CGRect, _ others: [CGRect]) -> Bool {
        others.allSatisfy { !overlaps(rect, $0) && !sharesEdge(rect, $0) }
    }

    /// Check the *observed* arrangement. Disconnected rectangles also pass
    /// touchesOnlyAtPoints, so require a real corner contact with an anchor.
    public static func isDiagonal(_ rect: CGRect, anchors: [CGRect], obstacles: [CGRect]) -> Bool {
        guard !rect.isEmpty, !obstacles.isEmpty, obstacles.allSatisfy({ !$0.isEmpty }),
              touchesOnlyAtPoints(rect, obstacles) else { return false }
        return anchors.contains { other in
            obstacles.contains(other)
                && (rect.minX == other.maxX || rect.maxX == other.minX)
                && (rect.minY == other.maxY || rect.maxY == other.minY)
        }
    }

    public static func matchesMode(requested: Size, scale: Int, points: Size, pixels: Size) -> Bool {
        (scale == 1 || scale == 2) && requested == points && points.width > 0 && points.height > 0
            && points.width <= maxDisplayPixels / scale && points.height <= maxDisplayPixels / scale
            && pixels.width == points.width * scale && pixels.height == points.height * scale
    }

    /// The interiors meet.
    static func overlaps(_ a: CGRect, _ b: CGRect) -> Bool {
        a.minX < b.maxX && b.minX < a.maxX && a.minY < b.maxY && b.minY < a.maxY
    }

    /// They share a stretch of edge longer than a point, which a pointer crosses.
    static func sharesEdge(_ a: CGRect, _ b: CGRect) -> Bool {
        let xOverlap = min(a.maxX, b.maxX) - max(a.minX, b.minX)
        let yOverlap = min(a.maxY, b.maxY) - max(a.minY, b.minY)
        if a.maxX == b.minX || a.minX == b.maxX { return yOverlap > 0 }
        if a.maxY == b.minY || a.minY == b.maxY { return xOverlap > 0 }
        return false
    }

    /// A first move can reveal an app's minimum size. Allow an overhang only
    /// for that measurement, with the window at the requested origin. Once the
    /// display has grown, the usual containment check always applies.
    public static func landed(_ frame: CGRect, target: CGRect, display: CGRect, measuring: Bool) -> Bool {
        guard !frame.isEmpty, !frame.isInfinite, frame.width.isFinite, frame.height.isFinite,
              display.contains(target) else { return false }
        if fraction(of: frame, inside: display) >= 0.9 { return true }
        return measuring && (frame.width > target.width + 1 || frame.height > target.height + 1)
            && abs(frame.minX - target.minX) <= 2 && abs(frame.minY - target.minY) <= 2
    }

    /// The fraction of `rect`'s area inside `area`.
    public static func fraction(of rect: CGRect, inside area: CGRect) -> Double {
        let i = rect.intersection(area)
        guard !i.isNull, rect.width > 0, rect.height > 0 else { return 0 }
        return Double(i.width * i.height) / Double(rect.width * rect.height)
    }
}
