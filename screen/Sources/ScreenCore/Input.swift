import Foundation

/// Input for the captured window, from stdin (`Command.input`). Positions are fractions of the
/// captured picture, 0 to 1 from its top left, so a client needs to know nothing of the window's
/// size; scroll distances are fractions of the picture too, so the window's content moves as far
/// across the picture as the client's finger or wheel moved across the Block.
public enum Input: Equatable, Sendable {
    case pointer(Pointer)
    case scroll(Scroll)
    case key(Key)
    /// Typed as characters, each a key down and up carrying it, whatever the keyboard layout.
    case text(String)
    /// The client's Block has keyboard focus (true), or lost it.
    case focus(Bool)

    public enum Button: String, Equatable, Sendable, CaseIterable {
        case left
        case right
        case middle
    }

    public struct Modifiers: OptionSet, Equatable, Hashable, Sendable {
        public let rawValue: Int
        public init(rawValue: Int) { self.rawValue = rawValue }

        public static let shift = Modifiers(rawValue: 1 << 0)
        public static let control = Modifiers(rawValue: 1 << 1)
        public static let option = Modifiers(rawValue: 1 << 2)
        public static let command = Modifiers(rawValue: 1 << 3)

        static let names: [(String, Modifiers)] = [("shift", .shift), ("control", .control), ("option", .option), ("command", .command)]

        /// An array of names; names it doesn't know are ignored.
        static func parse(_ value: Any?) -> Modifiers {
            guard let names = value as? [Any] else { return [] }
            var modifiers: Modifiers = []
            for name in names {
                guard let name = name as? String, let found = Self.names.first(where: { $0.0 == name }) else { continue }
                modifiers.insert(found.1)
            }
            return modifiers
        }
    }

    public struct Pointer: Equatable, Sendable {
        public enum Action: String, Equatable, Sendable {
            case down
            case up
            /// A move, which is a drag while a button the helper was told is down stays down.
            case move
        }

        public var action: Action
        public var x: Double
        public var y: Double
        public var button: Button
        /// 1 for a click, 2 for the second of a double click, and so on.
        public var clicks: Int
        public var modifiers: Modifiers
        /// A desktop press's Host-assigned serial. Never a target chosen by the viewer.
        public var selection: UInt32?

        public init(action: Action, x: Double, y: Double, button: Button = .left, clicks: Int = 1, modifiers: Modifiers = []) {
            self.action = action
            self.x = x
            self.y = y
            self.button = button
            self.clicks = clicks
            self.modifiers = modifiers
        }
    }

    public struct Scroll: Equatable, Sendable {
        /// A trackpad's or a touch's gesture, which apps that animate scrolling want; none for a
        /// wheel.
        public enum Phase: String, Equatable, Sendable {
            case began
            case changed
            case ended
        }

        public var x: Double
        public var y: Double
        /// As a web page's wheel event has them: positive `dy` scrolls down, to what is below.
        public var dx: Double
        public var dy: Double
        public var phase: Phase?
        public var modifiers: Modifiers

        public init(x: Double, y: Double, dx: Double, dy: Double, phase: Phase? = nil, modifiers: Modifiers = []) {
            self.x = x
            self.y = y
            self.dx = dx
            self.dy = dy
            self.phase = phase
            self.modifiers = modifiers
        }
    }

    public struct Key: Equatable, Sendable {
        public enum Action: String, Equatable, Sendable {
            case down
            case up
            /// Down then up.
            case press
        }

        public var action: Action
        /// The Mac's virtual key code: from `code` (a web page's `KeyboardEvent.code`, the key's
        /// place on the keyboard), or given as `keyCode`.
        public var keyCode: UInt16
        public var modifiers: Modifiers
        /// A key held down, repeating.
        public var isRepeat: Bool

        public init(action: Action, keyCode: UInt16, modifiers: Modifiers = [], isRepeat: Bool = false) {
            self.action = action
            self.keyCode = keyCode
            self.modifiers = modifiers
            self.isRepeat = isRepeat
        }
    }

    /// The most characters one `text` command types.
    public static let maxText = 4096

    /// The input command `type` names, from its JSON object; nil for one that isn't one, or is
    /// malformed.
    public static func parse(type: String, _ object: [String: Any]) -> Input? {
        switch type {
        case "pointer":
            guard let raw = object["action"] as? String, let action = Pointer.Action(rawValue: raw),
                  let x = fraction(object["x"]), let y = fraction(object["y"]) else { return nil }
            let button = (object["button"] as? String).flatMap(Button.init(rawValue:)) ?? .left
            let clicks = Command.positiveInt(object["clicks"]).map { min($0, 3) } ?? 1
            var pointer = Pointer(action: action, x: x, y: y, button: button, clicks: clicks,
                                  modifiers: Modifiers.parse(object["modifiers"]))
            if action == .down { pointer.selection = ServeCommand.id(object["selection"]) }
            return .pointer(pointer)
        case "scroll":
            guard let x = fraction(object["x"]), let y = fraction(object["y"]) else { return nil }
            let dx = number(object["dx"]) ?? 0
            let dy = number(object["dy"]) ?? 0
            // Several pictures' worth in one event is no scroll anyone made.
            guard abs(dx) <= 10, abs(dy) <= 10, dx != 0 || dy != 0 || object["phase"] != nil else { return nil }
            return .scroll(Scroll(x: x, y: y, dx: dx, dy: dy, phase: (object["phase"] as? String).flatMap(Scroll.Phase.init(rawValue:)),
                                  modifiers: Modifiers.parse(object["modifiers"])))
        case "key":
            guard let raw = object["action"] as? String, let action = Key.Action(rawValue: raw) else { return nil }
            let keyCode: UInt16
            if let code = object["code"] as? String {
                guard let found = KeyCodes.code(code) else { return nil }
                keyCode = found
            } else if let number = object["keyCode"] as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
                      number.doubleValue >= 0, number.doubleValue < 128, number.doubleValue == number.doubleValue.rounded() {
                keyCode = number.uint16Value
            } else {
                return nil
            }
            let isRepeat = (object["repeat"] as? NSNumber).map { CFGetTypeID($0) == CFBooleanGetTypeID() && $0.boolValue } ?? false
            return .key(Key(action: action, keyCode: keyCode, modifiers: Modifiers.parse(object["modifiers"]), isRepeat: isRepeat))
        case "text":
            guard let text = object["text"] as? String, !text.isEmpty, text.count <= maxText else { return nil }
            return .text(text)
        case "focus":
            guard let focused = object["focused"] as? NSNumber, CFGetTypeID(focused) == CFBooleanGetTypeID() else { return nil }
            return .focus(focused.boolValue)
        default:
            return nil
        }
    }

    /// A finite JSON number, not a boolean.
    static func number(_ value: Any?) -> Double? {
        guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID() else { return nil }
        let double = number.doubleValue
        return double.isFinite ? double : nil
    }

    /// A position: a number held between 0 and 1; a little outside (a drag that leaves the Block)
    /// is the edge, and far outside is no position.
    static func fraction(_ value: Any?) -> Double? {
        guard let double = number(value), double >= -1, double <= 2 else { return nil }
        return min(1, max(0, double))
    }
}

/// Where in the window a fraction of the captured picture is.
public enum PictureMap {
    public struct Point: Equatable, Sendable {
        public var x: Double
        public var y: Double

        public init(x: Double, y: Double) {
            self.x = x
            self.y = y
        }
    }

    /// The point in the window, in points from its top left, shown at (`fx`, `fy`) of the
    /// captured picture, which is `picture` pixels with the window (`width` × `height` points)
    /// fitted inside it, aspect kept and centred (ScreenCaptureKit's `scalesToFit` with
    /// `preservesAspectRatio`), so a picture whose sides were rounded to even numbers has a
    /// pixel's letterbox at most. A point in the letterbox is the window's nearest edge.
    ///
    /// On a display of the window's own the picture is still of the window alone, so the same
    /// holds there; where the display is in the arrangement never matters, as events are given
    /// the window's own coordinates.
    public static func windowPoint(fx: Double, fy: Double, width: Double, height: Double, picture: PixelSize) -> Point? {
        guard width > 0, height > 0, picture.width > 0, picture.height > 0 else { return nil }
        let scale = min(Double(picture.width) / width, Double(picture.height) / height)
        let offsetX = (Double(picture.width) - width * scale) / 2
        let offsetY = (Double(picture.height) - height * scale) / 2
        let x = (fx * Double(picture.width) - offsetX) / scale
        let y = (fy * Double(picture.height) - offsetY) / scale
        return Point(x: min(width, max(0, x)), y: min(height, max(0, y)))
    }

    /// A distance across the picture, as fractions of its sides, in the window's points.
    public static func windowDistance(dx: Double, dy: Double, width: Double, height: Double, picture: PixelSize) -> Point? {
        guard width > 0, height > 0, picture.width > 0, picture.height > 0 else { return nil }
        let scale = min(Double(picture.width) / width, Double(picture.height) / height)
        return Point(x: dx * Double(picture.width) / scale, y: dy * Double(picture.height) / scale)
    }
}

/// The Mac's virtual key codes, which name a key's place on the keyboard as a web page's
/// `KeyboardEvent.code` does (ANSI layout; `HIToolbox/Events.h`).
public enum KeyCodes {
    public static let returnKey: UInt16 = 0x24
    public static let tab: UInt16 = 0x30

    static let table: [String: UInt16] = [
        "KeyA": 0x00, "KeyS": 0x01, "KeyD": 0x02, "KeyF": 0x03, "KeyH": 0x04, "KeyG": 0x05, "KeyZ": 0x06,
        "KeyX": 0x07, "KeyC": 0x08, "KeyV": 0x09, "IntlBackslash": 0x0A, "KeyB": 0x0B, "KeyQ": 0x0C,
        "KeyW": 0x0D, "KeyE": 0x0E, "KeyR": 0x0F, "KeyY": 0x10, "KeyT": 0x11, "Digit1": 0x12,
        "Digit2": 0x13, "Digit3": 0x14, "Digit4": 0x15, "Digit6": 0x16, "Digit5": 0x17, "Equal": 0x18,
        "Digit9": 0x19, "Digit7": 0x1A, "Minus": 0x1B, "Digit8": 0x1C, "Digit0": 0x1D,
        "BracketRight": 0x1E, "KeyO": 0x1F, "KeyU": 0x20, "BracketLeft": 0x21, "KeyI": 0x22, "KeyP": 0x23,
        "Enter": 0x24, "KeyL": 0x25, "KeyJ": 0x26, "Quote": 0x27, "KeyK": 0x28, "Semicolon": 0x29,
        "Backslash": 0x2A, "Comma": 0x2B, "Slash": 0x2C, "KeyN": 0x2D, "KeyM": 0x2E, "Period": 0x2F,
        "Tab": 0x30, "Space": 0x31, "Backquote": 0x32, "Backspace": 0x33, "Escape": 0x35,
        "MetaRight": 0x36, "MetaLeft": 0x37, "ShiftLeft": 0x38, "CapsLock": 0x39, "AltLeft": 0x3A,
        "ControlLeft": 0x3B, "ShiftRight": 0x3C, "AltRight": 0x3D, "ControlRight": 0x3E, "Fn": 0x3F,
        "F17": 0x40, "NumpadDecimal": 0x41, "NumpadMultiply": 0x43, "NumpadAdd": 0x45, "NumLock": 0x47,
        "AudioVolumeUp": 0x48, "AudioVolumeDown": 0x49, "AudioVolumeMute": 0x4A, "NumpadDivide": 0x4B,
        "NumpadEnter": 0x4C, "NumpadSubtract": 0x4E, "F18": 0x4F, "F19": 0x50, "NumpadEqual": 0x51,
        "Numpad0": 0x52, "Numpad1": 0x53, "Numpad2": 0x54, "Numpad3": 0x55, "Numpad4": 0x56,
        "Numpad5": 0x57, "Numpad6": 0x58, "Numpad7": 0x59, "F20": 0x5A, "Numpad8": 0x5B, "Numpad9": 0x5C,
        "IntlYen": 0x5D, "IntlRo": 0x5E, "NumpadComma": 0x5F, "F5": 0x60, "F6": 0x61, "F7": 0x62,
        "F3": 0x63, "F8": 0x64, "F9": 0x65, "Lang2": 0x66, "F11": 0x67, "Lang1": 0x68, "F13": 0x69,
        "F16": 0x6A, "F14": 0x6B, "F10": 0x6D, "ContextMenu": 0x6E, "F12": 0x6F, "F15": 0x71,
        "Help": 0x72, "Insert": 0x72, "Home": 0x73, "PageUp": 0x74, "Delete": 0x75, "F4": 0x76, "End": 0x77,
        "F2": 0x78, "PageDown": 0x79, "F1": 0x7A, "ArrowLeft": 0x7B, "ArrowRight": 0x7C,
        "ArrowDown": 0x7D, "ArrowUp": 0x7E,
    ]

    /// The key code for a `KeyboardEvent.code`, or nil for a key the Mac has no code for.
    public static func code(_ name: String) -> UInt16? { table[name] }

    /// Keys that only change the modifiers, which arrive as flag changes, not key downs.
    public static func isModifier(_ keyCode: UInt16) -> Bool { (0x36...0x3F).contains(keyCode) }

    /// The key that types a character on a US keyboard, and whether with shift, for typed text:
    /// apps that read the key as well as the character (terminals) then see the key that types it
    /// there. Nil for any other character, which is typed by its character alone.
    public static func typing(_ character: Character) -> (keyCode: UInt16, shift: Bool)? {
        if character == "\n" || character == "\r" || character == "\r\n" { return (returnKey, false) }
        if character == "\t" { return (tab, false) }
        guard let scalar = character.unicodeScalars.first, character.unicodeScalars.count == 1, scalar.isASCII else { return nil }
        let c = Character(scalar)
        if c.isLetter {
            guard let code = table["Key" + String(c).uppercased()] else { return nil }
            return (code, c.isUppercase)
        }
        if c.isNumber, let code = table["Digit" + String(c)] { return (code, false) }
        if let unshifted = punctuation[c], let code = table[unshifted] { return (code, false) }
        if let shifted = shiftedPunctuation[c], let code = table[shifted] { return (code, true) }
        if c == " " { return (0x31, false) }
        return nil
    }

    static let punctuation: [Character: String] = [
        "-": "Minus", "=": "Equal", "[": "BracketLeft", "]": "BracketRight", "\\": "Backslash",
        ";": "Semicolon", "'": "Quote", ",": "Comma", ".": "Period", "/": "Slash", "`": "Backquote",
    ]
    static let shiftedPunctuation: [Character: String] = [
        "!": "Digit1", "@": "Digit2", "#": "Digit3", "$": "Digit4", "%": "Digit5", "^": "Digit6",
        "&": "Digit7", "*": "Digit8", "(": "Digit9", ")": "Digit0", "_": "Minus", "+": "Equal",
        "{": "BracketLeft", "}": "BracketRight", "|": "Backslash", ":": "Semicolon", "\"": "Quote",
        "<": "Comma", ">": "Period", "?": "Slash", "~": "Backquote",
    ]
}
