import Foundation

/// The framed stream `weave-screen capture` writes on stdout (and `--out` to a file).
///
/// Each frame is `kind: u8`, `length: u32` big-endian, then `length` bytes of payload. Kinds:
/// FORMAT (JSON), FRAME (`flags: u8`, `timestamp: u64` big-endian microseconds, one access unit
/// with 4-byte length-prefixed NAL units) and EVENT (JSON). See `AGENTS.md`.
public enum Wire {
    /// The wire version `--version` prints. A change to the framing or to a payload's shape is a
    /// new version.
    public static let version = 1

    public enum Kind: UInt8, Sendable {
        case format = 0x01
        case frame = 0x02
        case event = 0x03
    }

    /// The five bytes before a payload.
    public static let headerLength = 5
    /// The nine bytes a FRAME's payload starts with: flags, then the timestamp.
    public static let frameHeaderLength = 9
    /// FRAME flags, bit 0.
    public static let keyframeFlag: UInt8 = 0x01

    /// One frame, header and payload, as the single buffer that is written at once.
    public static func frame(_ kind: Kind, payload: Data) -> Data {
        var out = Data(capacity: headerLength + payload.count)
        out.append(kind.rawValue)
        appendBigEndian(UInt32(payload.count), to: &out)
        out.append(payload)
        return out
    }

    /// A FRAME, header included: the flags, the timestamp and the access unit after them.
    public static func videoFrame(keyframe: Bool, timestampMicros: UInt64, accessUnit: Data) -> Data {
        var out = videoFrameHeader(keyframe: keyframe, timestampMicros: timestampMicros, accessUnitLength: accessUnit.count)
        out.append(accessUnit)
        return out
    }

    /// The 14 bytes before a FRAME's access unit, with room reserved for the unit, so the encoder
    /// copies the unit once, straight after them.
    public static func videoFrameHeader(keyframe: Bool, timestampMicros: UInt64, accessUnitLength: Int) -> Data {
        let payloadLength = frameHeaderLength + accessUnitLength
        var out = Data(capacity: headerLength + payloadLength)
        out.append(Kind.frame.rawValue)
        appendBigEndian(UInt32(payloadLength), to: &out)
        out.append(keyframe ? keyframeFlag : 0)
        appendBigEndian(timestampMicros, to: &out)
        return out
    }

    /// FORMAT's payload.
    public struct Format: Codable, Equatable, Sendable {
        /// The WebCodecs codec string, from the parameter sets.
        public var codec: String
        /// The coded size, in pixels.
        public var width: Int
        public var height: Int
        /// Base64 of the `hvcC` or `avcC` box's contents: WebCodecs' `description`.
        public var description: String

        public init(codec: String, width: Int, height: Int, description: String) {
            self.codec = codec
            self.width = width
            self.height = height
            self.description = description
        }
    }

    /// One viewer's temporary choice. Local paths never cross the pipe.
    public struct Application: Encodable, Equatable, Sendable {
        public let id: String
        public let name: String
        public let bundleId: String

        public init(id: String, name: String, bundleId: String) {
            self.id = id
            self.name = name
            self.bundleId = bundleId
        }
    }

    /// EVENT's payload.
    public enum Event: Equatable, Sendable {
        /// The window's title, its size in points, and its display's scale.
        case window(title: String, width: Double, height: Double, scale: Double)
        /// The window went away; the program exits 0 after sending this.
        case closed
        case error(message: String)
        /// Where the window is captured: on a virtual display of its own, or (`--virtual-display`
        /// asked for and not possible, or the display was lost) where it is, and why.
        case display(Display)
        /// IDs of the windows currently managed on a dedicated desktop. A failed action
        /// leaves the stream open and explains why it couldn't be carried out.
        case desktop(windows: [UInt32], error: String? = nil, canOpenApps: Bool? = nil, generation: UInt32? = nil)
        case applications(viewer: UInt64, items: [Application], error: String? = nil)
        case applicationOpened(viewer: UInt64, id: String, error: String? = nil)
        /// Only the controller that made this selection may receive its outcome.
        case keyboard(selection: UInt32, ready: Bool)
        /// `--surfaces`: the Mach service the weave app on this Mac subscribes to for the
        /// window's surfaces, or why there is none.
        case surfaces(service: String?, error: String?)
        /// Whether input reaches the window (`available`), at the start and when that changes;
        /// when not, `reason` is a sentence for the person. The capture goes on either way.
        case input(available: Bool, reason: String?, generation: UInt32? = nil)
    }

    /// `display` EVENT's payload. With `virtual` true: the display's id, its size in pixels, its
    /// scale, the window's size on it in points, and whether the window took the size asked for
    /// (`fitted`; false when the app held it to another size, or the box was over the limits).
    /// With `virtual` false: `reason`, a sentence for the person.
    public struct Display: Codable, Equatable, Sendable {
        public var type = "display"
        public var virtual: Bool
        public var id: UInt32?
        public var width: Int?
        public var height: Int?
        public var scale: Int?
        public var windowWidth: Int?
        public var windowHeight: Int?
        public var fitted: Bool?
        public var reason: String?

        public static func on(id: UInt32, pixels: VirtualLayout.Size, scale: Int, window: VirtualLayout.Size, fitted: Bool) -> Display {
            Display(virtual: true, id: id, width: pixels.width, height: pixels.height, scale: scale,
                    windowWidth: window.width, windowHeight: window.height, fitted: fitted)
        }

        public static func off(_ reason: String) -> Display { Display(virtual: false, reason: reason) }
    }

    public static func formatFrame(_ format: Format) -> Data {
        frame(.format, payload: json(format))
    }

    public static func eventFrame(_ event: Event) -> Data {
        frame(.event, payload: eventJSON(event))
    }

    public static func eventJSON(_ event: Event) -> Data {
        switch event {
        case .window(let title, let width, let height, let scale):
            struct Window: Encodable { let type = "window"; let title: String; let width: Double; let height: Double; let scale: Double }
            return json(Window(title: title, width: width, height: height, scale: scale))
        case .closed:
            struct Closed: Encodable { let type = "closed" }
            return json(Closed())
        case .error(let message):
            struct Failure: Encodable { let type = "error"; let message: String }
            return json(Failure(message: message))
        case .display(let display):
            return json(display)
        case .keyboard(let selection, let ready):
            struct Keyboard: Encodable { let type = "keyboard"; let selection: UInt32; let ready: Bool }
            return json(Keyboard(selection: selection, ready: ready))
        case .desktop(let windows, let error, let canOpenApps, let generation):
            struct Desktop: Encodable {
                let type = "desktop"
                let windows: [UInt32]
                let error: String?
                let canOpenApps: Bool?
                let generation: UInt32?
            }
            return json(Desktop(windows: windows, error: error, canOpenApps: canOpenApps, generation: generation))
        case .applications(let viewer, let items, let error):
            struct Menu: Encodable {
                let type = "applications"
                let viewer: UInt64
                let items: [Application]
                let error: String?
            }
            return json(Menu(viewer: viewer, items: items, error: error))
        case .applicationOpened(let viewer, let id, let error):
            struct Opened: Encodable {
                let type = "applicationOpened"
                let viewer: UInt64
                let id: String
                let error: String?
            }
            return json(Opened(viewer: viewer, id: id, error: error))
        case .surfaces(let service, let error):
            struct Surfaces: Encodable { let type = "surfaces"; let service: String?; let error: String? }
            return json(Surfaces(service: service, error: error))
        case .input(let available, let reason, let generation):
            struct Input: Encodable { let type = "input"; let available: Bool; let reason: String?; let generation: UInt32? }
            return json(Input(available: available, reason: reason, generation: generation))
        }
    }

    /// Compact JSON with keys sorted and slashes left alone (base64 has them).
    public static func json<T: Encodable>(_ value: T) -> Data {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        // Every type encoded here is plain strings and numbers, which cannot fail.
        return (try? encoder.encode(value)) ?? Data("{}".utf8)
    }

    static func appendBigEndian<T: FixedWidthInteger>(_ value: T, to data: inout Data) {
        withUnsafeBytes(of: value.bigEndian) { data.append(contentsOf: $0) }
    }

    /// One frame read back.
    public struct Parsed: Equatable, Sendable {
        public var kind: UInt8
        public var payload: Data
    }

    /// A FRAME's payload, read back.
    public struct Video: Equatable, Sendable {
        public var keyframe: Bool
        public var timestampMicros: UInt64
        public var accessUnit: Data
    }

    public enum ParseError: Error, Equatable {
        /// The input ended inside a frame.
        case truncated(offset: Int)
        /// A FRAME payload shorter than its own header.
        case shortVideo
    }

    /// Every frame in `data`, in order. Unknown kinds are returned, not rejected: a reader skips
    /// what it doesn't know.
    public static func parse(_ data: Data) throws -> [Parsed] {
        let bytes = [UInt8](data)
        var frames: [Parsed] = []
        var offset = 0
        while offset < bytes.count {
            guard bytes.count - offset >= headerLength else { throw ParseError.truncated(offset: offset) }
            let kind = bytes[offset]
            let length = Int(readBigEndian(bytes, at: offset + 1, as: UInt32.self))
            let start = offset + headerLength
            guard bytes.count - start >= length else { throw ParseError.truncated(offset: offset) }
            frames.append(Parsed(kind: kind, payload: Data(bytes[start..<start + length])))
            offset = start + length
        }
        return frames
    }

    public static func parseVideo(_ payload: Data) throws -> Video {
        let bytes = [UInt8](payload)
        guard bytes.count >= frameHeaderLength else { throw ParseError.shortVideo }
        return Video(keyframe: bytes[0] & keyframeFlag != 0,
                     timestampMicros: readBigEndian(bytes, at: 1, as: UInt64.self),
                     accessUnit: Data(bytes[frameHeaderLength...]))
    }

    static func readBigEndian<T: FixedWidthInteger>(_ bytes: [UInt8], at offset: Int, as: T.Type) -> T {
        var value: T = 0
        for i in 0..<MemoryLayout<T>.size { value = value << 8 | T(bytes[offset + i]) }
        return value
    }

    /// The NAL units of an access unit in length-prefixed form (4-byte lengths), or nil when the
    /// lengths don't add up to the whole unit exactly.
    public static func nalUnits(_ accessUnit: Data, lengthSize: Int = 4) -> [Data]? {
        let bytes = [UInt8](accessUnit)
        var units: [Data] = []
        var offset = 0
        while offset < bytes.count {
            guard bytes.count - offset >= lengthSize else { return nil }
            var length = 0
            for i in 0..<lengthSize { length = length << 8 | Int(bytes[offset + i]) }
            let start = offset + lengthSize
            guard length > 0, bytes.count - start >= length else { return nil }
            units.append(Data(bytes[start..<start + length]))
            offset = start + length
        }
        return units.isEmpty ? nil : units
    }
}
