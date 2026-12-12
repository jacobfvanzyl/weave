import Foundation

public struct PixelSize: Equatable, Hashable, Sendable, CustomStringConvertible {
    public var width: Int
    public var height: Int

    public init(width: Int, height: Int) {
        self.width = width
        self.height = height
    }

    public var pixels: Int { width * height }
    public var description: String { "\(width)x\(height)" }
}

public enum Codec: String, Sendable, CaseIterable {
    case hevc
    case h264
}

public enum Sizing {
    /// The size ScreenCaptureKit is asked to deliver and the encoder encodes: the window's own
    /// pixels (points times its display's scale), fitted inside `box` with the aspect ratio kept
    /// and never scaled up, then rounded down to even sides (4:2:0 needs them). A side of the box
    /// that is 0 doesn't bound that side.
    public static func outputSize(pointsWidth: Double, pointsHeight: Double, scale: Double, box: PixelSize?) -> PixelSize {
        let sourceWidth = max(1, (pointsWidth * scale).rounded())
        let sourceHeight = max(1, (pointsHeight * scale).rounded())
        var factor = 1.0
        if let box {
            if box.width > 0 { factor = min(factor, Double(box.width) / sourceWidth) }
            if box.height > 0 { factor = min(factor, Double(box.height) / sourceHeight) }
        }
        // A hair over the exact product, so 1440 * (720 / 1440) is never 719.999… floored to 718.
        let width = Int((sourceWidth * factor + 1e-6).rounded(.down))
        let height = Int((sourceHeight * factor + 1e-6).rounded(.down))
        return PixelSize(width: even(width), height: even(height))
    }

    static func even(_ value: Int) -> Int { max(2, value & ~1) }

    /// The average bitrate when `--bitrate` isn't given, in bits per second:
    /// `pixels × fps × bitsPerPixel`, where bitsPerPixel is 0.06 for HEVC and 0.09 for H.264,
    /// held between 1 Mb/s and 40 Mb/s (50 Mb/s for H.264). A still window sends nothing, so
    /// this is what motion costs; screen text needs more than camera video of the same size.
    public static func defaultBitrate(size: PixelSize, fps: Int, codec: Codec) -> Int {
        let bitsPerPixel = codec == .hevc ? 0.06 : 0.09
        let ceiling = codec == .hevc ? 40_000_000.0 : 50_000_000.0
        let raw = Double(size.pixels) * Double(max(1, fps)) * bitsPerPixel
        return Int(min(ceiling, max(1_000_000, raw)))
    }
}
