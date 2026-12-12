import Foundation

/// What arrives on stdin during a capture: newline-delimited JSON. Unknown commands, unknown
/// fields and lines that aren't JSON are ignored (nil).
public enum Command: Equatable, Sendable {
    /// Make the next encoded frame a keyframe, re-encoding the last picture if the window is still.
    case keyframe
    /// A new output box, in pixels, and the Block's pixels per point if it said (a virtual
    /// display's scale follows it; otherwise ignored).
    case resize(PixelSize, scale: Double? = nil, generation: UInt32? = nil)
    case stop
    /// A window the person selected for a dedicated virtual desktop.
    case bring(window: UInt32, pid: Int32)
    case applications(viewer: UInt64)
    case openApplication(viewer: UInt64, id: String)
    case forgetApplications(viewer: UInt64)
    case returnWindow(window: UInt32, pid: Int32)
    case tile
    case cascade
    /// Return every window brought to that desktop.
    case restore
    /// Encode the captured frames (`on`), or stop encoding them while only the weave app on this
    /// Mac shows the window, by its surfaces (`--surfaces`).
    case encode(Bool)
    /// Input for the window: a pointer, a scroll, a key, text, or the Block's focus (`Input`).
    case input(Input)

    public static func parse(_ line: some StringProtocol) -> Command? {
        guard let data = String(line).data(using: .utf8),
              let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let type = object["type"] as? String
        else { return nil }
        return parse(object: object, type: type)
    }

    /// A command from a line already read as JSON (a serving helper's, which carries an id too).
    public static func parse(object: [String: Any], type: String) -> Command? {
        switch type {
        case "keyframe": return .keyframe
        case "stop": return .stop
        case "applications", "openApplication", "forgetApplications":
            // A launch is a selection from one viewer's last menu. Never accept
            // an app name, URL, bundle ID, arguments or a substituted path.
            guard let number = object["viewer"] as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
                  !["d", "f"].contains(String(cString: number.objCType)),
                  let viewer = UInt64(number.stringValue), viewer > 0 else { return nil }
            let fields: Set<String> = ["type", "capture", "viewer"]
            if type == "openApplication" {
                guard fields.union(["id"]).isSuperset(of: object.keys),
                      let id = object["id"] as? String, id.utf8.count == 36,
                      let uuid = UUID(uuidString: id), uuid.uuidString.lowercased() == id,
                      uuid.uuid.6 >> 4 == 4, uuid.uuid.8 >> 6 == 2 else { return nil }
                return .openApplication(viewer: viewer, id: id)
            }
            guard fields.isSuperset(of: object.keys) else { return nil }
            return type == "applications" ? .applications(viewer: viewer) : .forgetApplications(viewer: viewer)
        case "bring", "returnWindow":
            guard let window = ServeCommand.id(object["window"]),
                  let pid = ServeCommand.id(object["pid"]), let process = Int32(exactly: pid) else { return nil }
            return type == "bring" ? .bring(window: window, pid: process) : .returnWindow(window: window, pid: process)
        case "tile": return .tile
        case "cascade": return .cascade
        case "restore": return .restore
        case "encode":
            guard let on = object["on"] as? NSNumber, CFGetTypeID(on) == CFBooleanGetTypeID() else { return nil }
            return .encode(on.boolValue)
        case "resize":
            guard let width = positiveInt(object["width"]), let height = positiveInt(object["height"]) else { return nil }
            let generation = ServeCommand.id(object["generation"], allowZero: true)
            if object["generation"] != nil, generation == nil { return nil }
            return .resize(PixelSize(width: width, height: height), scale: scale(object["scale"]), generation: generation)
        default: return Input.parse(type: type, object).map(Command.input)
        }
    }

    /// A JSON number from 1 to 4, not a boolean; anything else is no scale.
    static func scale(_ value: Any?) -> Double? {
        guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID() else { return nil }
        let double = number.doubleValue
        return double.isFinite && double >= 1 && double <= 4 ? double : nil
    }

    /// A JSON number that is a positive whole number (`1280` or `1280.0`), and not a boolean.
    static func positiveInt(_ value: Any?) -> Int? {
        guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID() else { return nil }
        let double = number.doubleValue
        guard double.isFinite, double >= 1, double <= 65_536, double == double.rounded() else { return nil }
        return Int(double)
    }
}
