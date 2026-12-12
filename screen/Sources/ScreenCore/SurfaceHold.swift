import Foundation

/// The local path's rules that need no system (WVE-236): the Mach service's name, and which
/// captured frames the helper keeps alive after handing them to the weave app.
///
/// A frame's surface comes from ScreenCaptureKit's pool, which writes the next frame into a
/// surface it gets back. The app shows the newest surface in a layer, and the window server may
/// still be compositing the one before it for a refresh, so the helper keeps the last `count`
/// frames it sent until newer ones replace them. The pool is sized for that.
public struct SurfaceHold<Frame> {
    public let count: Int
    public private(set) var frames: [Frame] = []

    public init(count: Int) { self.count = max(1, count) }

    /// Keeps `frame`, the newest; gives back what no longer needs keeping, oldest first.
    public mutating func keep(_ frame: Frame) -> [Frame] {
        frames.append(frame)
        let over = max(0, frames.count - count)
        let released = Array(frames.prefix(over))
        frames.removeFirst(over)
        return released
    }

    /// The newest frame kept, which a new subscriber is sent at once: a still window sends no
    /// other.
    public var newest: Frame? { frames.last }

    /// Gives back everything.
    public mutating func clear() -> [Frame] {
        defer { frames = [] }
        return frames
    }
}

public enum SurfaceService {
    /// The service a capture checks in: one per process, and in a serving helper one per capture
    /// too, so several captures never share one.
    public static func name(pid: Int32, capture: UInt32? = nil) -> String {
        let base = "com.veezee.weave.screen.surfaces.\(pid)"
        let prefix = capture.map { "\(base).\($0)" } ?? base
        // Possession of this unguessable name lets the local app subscribe.
        return prefix + "." + UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased()
    }

    /// How many frames the helper keeps after sending them.
    public static let held = 2

    /// ScreenCaptureKit's pool for a capture: the encoder holds up to three surfaces, the local
    /// path `held`, and the pool keeps two free to deliver into. 8 is the most it takes.
    public static func queueDepth(encoding: Bool, surfaces: Bool) -> Int {
        min(8, 2 + (encoding ? 3 : 0) + (surfaces ? held : 0))
    }
}
