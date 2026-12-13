import Foundation

/// `weave-screen serve`: one process that lists windows and runs any number of captures for the
/// Host, so no helper process ever exits while another captures (macOS ties a ScreenCaptureKit
/// connection to the program's file, and interrupts every stream of that file when any process
/// running it exits). See `AGENTS.md`, "Serving".
///
/// Stdout carries capture mode's frames, each after the 4-byte big-endian id of the capture it
/// belongs to; two kinds are added: END, a capture's end with the status its own process would
/// have exited with, and REPLY, the answer to a request, whose id is the request's. Stdin carries
/// capture mode's commands, each with the capture's id, and requests for the helper.
public enum Serve {
    /// The wire version of serving, which `--version` prints beside capture mode's.
    public static let version = 1

    /// The id before each frame.
    public static let idLength = 4
    /// The id, then capture mode's five bytes.
    public static let headerLength = idLength + Wire.headerLength

    /// END: JSON `{"code"}`, the capture's exit status (`0` done, `1` failed, `2` a `start` that
    /// didn't parse, `3` no Screen Recording, `4` no such window). Nothing follows for that id.
    public static let end: UInt8 = 0x04
    /// REPLY: JSON, the answer to the request whose id the frame carries.
    public static let reply: UInt8 = 0x05

    /// The id, as it goes before a frame.
    public static func prefix(_ id: UInt32) -> Data {
        var out = Data(capacity: idLength)
        Wire.appendBigEndian(id, to: &out)
        return out
    }

    /// One whole frame for `id`: the id, then capture mode's frame.
    public static func frame(_ id: UInt32, _ kind: UInt8, payload: Data) -> Data {
        var out = prefix(id)
        out.append(kind)
        Wire.appendBigEndian(UInt32(payload.count), to: &out)
        out.append(payload)
        return out
    }

    public static func endFrame(_ id: UInt32, code: Int32) -> Data {
        struct End: Encodable { let code: Int32 }
        return frame(id, end, payload: Wire.json(End(code: code)))
    }

    /// One frame read back: its id, kind and payload.
    public struct Parsed: Equatable, Sendable {
        public var id: UInt32
        public var kind: UInt8
        public var payload: Data
    }

    /// Every frame in `data`, in order.
    public static func parse(_ data: Data) throws -> [Parsed] {
        let bytes = [UInt8](data)
        var frames: [Parsed] = []
        var offset = 0
        while offset < bytes.count {
            guard bytes.count - offset >= headerLength else { throw Wire.ParseError.truncated(offset: offset) }
            let id = Wire.readBigEndian(bytes, at: offset, as: UInt32.self)
            let kind = bytes[offset + idLength]
            let length = Int(Wire.readBigEndian(bytes, at: offset + idLength + 1, as: UInt32.self))
            let start = offset + headerLength
            guard bytes.count - start >= length else { throw Wire.ParseError.truncated(offset: offset) }
            frames.append(Parsed(id: id, kind: kind, payload: Data(bytes[start..<start + length])))
            offset = start + length
        }
        return frames
    }
}

/// The Host gives each assignment a fresh, opaque name. A window number
/// alone can be recycled, even within one application's lifetime.
public struct WindowBinding: Equatable, Sendable {
    public let window: UInt32
    public let pid: Int32
    public let binding: String

    public init?(window: UInt32, pid: Int32, binding: String) {
        guard window > 0, pid > 0, binding.utf8.count == 32,
              binding.utf8.allSatisfy({ (48...57).contains($0) || (97...102).contains($0) }) else { return nil }
        self.window = window
        self.pid = pid
        self.binding = binding
    }
}

/// A line on a serving helper's stdin. Lines that aren't JSON, carry no id or name an unknown
/// command are ignored (nil); a `start` that doesn't parse is `refused`, so the capture can end
/// with status 2.
public enum ServeCommand: Equatable, Sendable {
    /// Read the responsible process's permissions. Only the local CLI may ask the Host to request them.
    case permissions(request: UInt32, allowPrompt: Bool)
    /// `{"type":"list","request"}`: reply with `list`'s output, or `{"code","error"}`.
    case list(request: UInt32)
    case keepWindow(request: UInt32, WindowBinding)
    case releaseWindow(request: UInt32, WindowBinding)
    case invalidRequest(request: UInt32)
    /// `{"type":"start","capture","window",…}`: a capture with capture mode's options, as
    /// `width`, `height`, `codec`, `fps`, `bitrate`, `stats`, `virtualDisplay`, `scale`,
    /// `surfaces` and `encode`.
    case start(capture: UInt32, CaptureOptions)
    case refused(capture: UInt32, UsageError)
    /// Any of capture mode's commands, with `"capture"`.
    case capture(UInt32, Command)

    public static func parse(_ line: some StringProtocol) -> ServeCommand? {
        guard let data = String(line).data(using: .utf8),
              let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let type = object["type"] as? String
        else { return nil }
        switch type {
        case "permissions":
            guard let request = id(object["request"]) else { return nil }
            let ask = (object["allowPrompt"] as? NSNumber).map { CFGetTypeID($0) == CFBooleanGetTypeID() && $0.boolValue }
            return .permissions(request: request, allowPrompt: ask == true)
        case "list":
            guard let request = id(object["request"]) else { return nil }
            return .list(request: request)
        case "keepWindow", "releaseWindow":
            guard let request = id(object["request"]) else { return nil }
            guard object.count == 5, let binding = binding(object) else { return .invalidRequest(request: request) }
            return type == "keepWindow" ? .keepWindow(request: request, binding) : .releaseWindow(request: request, binding)
        case "start":
            guard let capture = id(object["capture"]) else { return nil }
            do {
                return .start(capture: capture, try options(object))
            } catch {
                return .refused(capture: capture, error)
            }
        default:
            guard let capture = id(object["capture"]), let command = Command.parse(object: object, type: type) else { return nil }
            return .capture(capture, command)
        }
    }

    private static func binding(_ object: [String: Any]) -> WindowBinding? {
        // A fractional JSON number must not round to a different window
        // or owner when Foundation converts it to a Double.
        func integer(_ name: String) -> UInt32? {
            guard let number = object[name] as? NSNumber, !["d", "f"].contains(String(cString: number.objCType)) else { return nil }
            return id(number)
        }
        guard let window = integer("window"), let owner = integer("pid"), let pid = Int32(exactly: owner),
              let token = object["binding"] as? String else { return nil }
        return WindowBinding(window: window, pid: pid, binding: token)
    }

    /// A positive whole number that fits in 32 bits.
    static func id(_ value: Any?, allowZero: Bool = false) -> UInt32? {
        guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID() else { return nil }
        let double = number.doubleValue
        guard double.isFinite, double >= (allowZero ? 0 : 1), double <= Double(UInt32.max), double == double.rounded() else { return nil }
        return UInt32(double)
    }

    static func options(_ object: [String: Any]) throws(UsageError) -> CaptureOptions {
        guard let window = id(object["window"], allowZero: true) else { throw UsageError("start needs a window id") }
        var options = CaptureOptions(window: window)
        if let owner = object["pid"], !(owner is NSNull) {
            guard window > 0, let positive = id(owner), let pid = Int32(exactly: positive) else {
                throw UsageError("pid must name the application that owns the selected window")
            }
            options.pid = pid
        }
        func integer(_ name: String, in range: ClosedRange<Int>) throws(UsageError) -> Int? {
            guard let value = object[name], !(value is NSNull) else { return nil }
            guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
                  number.doubleValue == number.doubleValue.rounded(), range.contains(number.intValue)
            else { throw UsageError("\(name) takes a whole number in \(range)") }
            return number.intValue
        }
        func flag(_ name: String) throws(UsageError) -> Bool? {
            guard let value = object[name], !(value is NSNull) else { return nil }
            guard let number = value as? NSNumber, CFGetTypeID(number) == CFBooleanGetTypeID() else { throw UsageError("\(name) is true or false") }
            return number.boolValue
        }
        let width = try integer("width", in: 2...16_384) ?? 0
        let height = try integer("height", in: 2...16_384) ?? 0
        if width > 0 || height > 0 { options.box = PixelSize(width: width, height: height) }
        if let text = object["codec"] as? String {
            guard let codec = Codec(rawValue: text) else { throw UsageError("codec is hevc or h264, not \(text)") }
            options.codec = codec
        } else if object["codec"] != nil, !(object["codec"] is NSNull) {
            throw UsageError("codec is hevc or h264")
        }
        options.fps = try integer("fps", in: 1...240) ?? options.fps
        options.bitrate = try integer("bitrate", in: 100_000...1_000_000_000)
        options.stats = try flag("stats") ?? false
        options.virtualDisplay = try flag("virtualDisplay") ?? false
        if object["binding"] != nil {
            guard let binding = binding(object), options.virtualDisplay else {
                throw UsageError("An App Block needs its window, owner, binding and virtual display.")
            }
            options.binding = binding
        }
        options.surfaces = try flag("surfaces") ?? false
        options.encode = try flag("encode") ?? true
        if let value = object["scale"], !(value is NSNull) {
            guard let scale = Command.scale(value) else { throw UsageError("scale is a number from 1 to 4") }
            options.scale = scale
        }
        try options.check()
        return options
    }
}
