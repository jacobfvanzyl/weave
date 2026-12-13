import Foundation

/// The command line, parsed without touching the system.
public enum Invocation: Equatable, Sendable {
    case version
    case permissions(request: Bool)
    case list
    case serve
    case capture(CaptureOptions)
    case verify(path: String)
    case help
}

public struct CaptureOptions: Equatable, Sendable {
    public var window: UInt32
    /// A positive window's owner when selected by the person. Recheck next
    /// to the SCWindow lookup in case WindowServer reused its number.
    public var pid: Int32?
    /// Only `serve` can borrow a window already on its own display.
    public var binding: WindowBinding?
    /// kCGNullWindowID is reserved for a desktop this helper makes. A bare zero is invalid.
    public var desktop: Bool { window == 0 && virtualDisplay }
    /// The output box in pixels; a side of 0 is unbounded.
    public var box: PixelSize?
    public var codec: Codec = .hevc
    public var fps: Int = 60
    /// Bits per second; nil chooses from the output size (`Sizing.defaultBitrate`).
    public var bitrate: Int?
    public var stats = false
    /// Developer use: write the stream to this file instead of stdout.
    public var out: String?
    /// Developer use: stop after this many seconds.
    public var seconds: Double?
    /// Move the window onto a display of its own, sized for the box (`VirtualLayout`).
    public var virtualDisplay = false
    /// The Block's pixels per point, for the virtual display's scale; nil is 2.
    public var scale: Double?
    /// Offer each captured surface to the weave app on this Mac, without a codec (`Surfaces`).
    public var surfaces = false
    /// Start without encoding, until an `encode` command turns it on: only with `surfaces`.
    public var encode = true

    public init(window: UInt32) { self.window = window }
}

public struct UsageError: Error, Equatable, Sendable, CustomStringConvertible {
    public var description: String
    public init(_ description: String) { self.description = description }
}

public enum Options {
    public static let usage = """
        usage: weave-screen --version
               weave-screen permissions [--request]
               weave-screen list
               weave-screen serve
               weave-screen capture --window <id> [--width <px>] [--height <px>] [--codec hevc|h264]
                                    [--fps <n>] [--bitrate <bits/s>] [--stats]
                                    [--virtual-display --width <px> --height <px> [--scale <n>]]
                                    [--surfaces [--no-encode]]
               weave-screen verify <file>
        """

    public static func parse(_ arguments: [String]) throws(UsageError) -> Invocation {
        guard let first = arguments.first else { throw UsageError("no command") }
        let rest = Array(arguments.dropFirst())
        switch first {
        case "--version", "version":
            try noMore(rest)
            return .version
        case "-h", "--help", "help":
            return .help
        case "permissions":
            switch rest {
            case []: return .permissions(request: false)
            case ["--request"]: return .permissions(request: true)
            default: throw UsageError("permissions takes only --request")
            }
        case "list":
            try noMore(rest)
            return .list
        case "serve":
            try noMore(rest)
            return .serve
        case "verify":
            guard rest.count == 1, let path = rest.first, !path.hasPrefix("-") else { throw UsageError("verify takes one file") }
            return .verify(path: path)
        case "capture":
            return .capture(try captureOptions(rest))
        default:
            throw UsageError("unknown command \(first)")
        }
    }

    static func noMore(_ rest: [String]) throws(UsageError) {
        if let extra = rest.first { throw UsageError("unexpected \(extra)") }
    }

    static func captureOptions(_ arguments: [String]) throws(UsageError) -> CaptureOptions {
        var window: UInt32?
        var width = 0
        var height = 0
        var codec = Codec.hevc
        var fps = 60
        var bitrate: Int?
        var stats = false
        var out: String?
        var seconds: Double?
        var virtualDisplay = false
        var scale: Double?
        var surfaces = false
        var encode = true

        var i = 0
        func value(_ flag: String) throws(UsageError) -> String {
            i += 1
            guard i < arguments.count else { throw UsageError("\(flag) needs a value") }
            return arguments[i]
        }
        func integer(_ flag: String, in range: ClosedRange<Int>) throws(UsageError) -> Int {
            let text = try value(flag)
            guard let n = Int(text), range.contains(n) else { throw UsageError("\(flag) takes a whole number in \(range), not \(text)") }
            return n
        }
        while i < arguments.count {
            let flag = arguments[i]
            switch flag {
            case "--window":
                let text = try value(flag)
                guard let id = UInt32(text), id > 0 else { throw UsageError("--window takes a window id, not \(text)") }
                window = id
            case "--width": width = try integer(flag, in: 2...16_384)
            case "--height": height = try integer(flag, in: 2...16_384)
            case "--codec":
                let text = try value(flag)
                guard let c = Codec(rawValue: text) else { throw UsageError("--codec is hevc or h264, not \(text)") }
                codec = c
            case "--fps": fps = try integer(flag, in: 1...240)
            case "--bitrate": bitrate = try integer(flag, in: 100_000...1_000_000_000)
            case "--stats": stats = true
            case "--out": out = try value(flag)
            case "--seconds":
                let text = try value(flag)
                guard let s = Double(text), s > 0, s.isFinite else { throw UsageError("--seconds takes a positive number, not \(text)") }
                seconds = s
            case "--virtual-display": virtualDisplay = true
            case "--surfaces": surfaces = true
            case "--no-encode": encode = false
            case "--scale":
                let text = try value(flag)
                guard let s = Double(text), s.isFinite, s >= 1, s <= 4 else { throw UsageError("--scale takes a number from 1 to 4, not \(text)") }
                scale = s
            default:
                throw UsageError("unknown option \(flag)")
            }
            i += 1
        }
        guard let window else { throw UsageError("capture needs --window <id>") }
        var options = CaptureOptions(window: window)
        if width > 0 || height > 0 { options.box = PixelSize(width: width, height: height) }
        options.codec = codec
        options.fps = fps
        options.bitrate = bitrate
        options.stats = stats
        options.out = out
        options.seconds = seconds
        options.virtualDisplay = virtualDisplay
        options.scale = scale
        options.surfaces = surfaces
        options.encode = encode
        try options.check()
        return options
    }
}

extension CaptureOptions {
    /// What no single option says alone: a virtual display needs both sides of the box, a scale
    /// is for a virtual display, and starting without encoding is for surfaces.
    func check() throws(UsageError) {
        if window == 0, !virtualDisplay { throw UsageError("a desktop requires a dedicated virtual display") }
        if virtualDisplay, (box?.width ?? 0) == 0 || (box?.height ?? 0) == 0 { throw UsageError("--virtual-display needs both --width and --height") }
        if scale != nil, !virtualDisplay { throw UsageError("--scale is for --virtual-display") }
        if !encode, !surfaces { throw UsageError("--no-encode is for --surfaces") }
    }
}
