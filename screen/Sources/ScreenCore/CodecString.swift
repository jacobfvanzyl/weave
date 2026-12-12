import Foundation

/// WebCodecs codec strings, read from the decoder configuration record the encoder made (the
/// `hvcC` or `avcC` box's contents), so they name the profile, tier and level the stream really
/// has rather than what was asked for.
public enum CodecString {
    /// `hvc1.<space><profile>.<compat>.<tier><level>[.<constraint>…]`, as ISO/IEC 14496-15
    /// Annex E has it:
    /// - the profile space as nothing, A, B or C, then `general_profile_idc` in decimal;
    /// - the 32 compatibility flags with their bits reversed, in hex without leading zeros;
    /// - `L` or `H` for the tier, then `general_level_idc` in decimal;
    /// - the six constraint bytes in hex, a dot between each, trailing zero bytes left out.
    ///
    /// `hvc1`, not `hev1`: the parameter sets travel in the description, not in the stream.
    public static func hevc(hvcC: Data) -> String? {
        let b = [UInt8](hvcC)
        // configurationVersion, then profile_space/tier/profile_idc, 4 compat, 6 constraint, level.
        guard b.count >= 13, b[0] == 1 else { return nil }
        let space = Int(b[1] >> 6)
        let tier = (b[1] >> 5) & 1
        let profile = Int(b[1] & 0x1F)
        let compat = UInt32(b[2]) << 24 | UInt32(b[3]) << 16 | UInt32(b[4]) << 8 | UInt32(b[5])
        let level = Int(b[12])
        var constraints = Array(b[6..<12])
        while let last = constraints.last, last == 0 { constraints.removeLast() }

        let spaceLetter = ["", "A", "B", "C"][space]
        var parts = [
            "hvc1",
            "\(spaceLetter)\(profile)",
            String(reverseBits(compat), radix: 16, uppercase: true),
            "\(tier == 1 ? "H" : "L")\(level)",
        ]
        parts += constraints.map { String($0, radix: 16, uppercase: true) }
        return parts.joined(separator: ".")
    }

    /// `avc1.PPCCLL`: the SPS's `profile_idc`, constraint flags and `level_idc`, which the `avcC`
    /// record repeats as its bytes 1 to 3.
    public static func avc(avcC: Data) -> String? {
        let b = [UInt8](avcC)
        guard b.count >= 7, b[0] == 1 else { return nil }
        return "avc1." + b[1...3].map { hex2($0) }.joined()
    }

    /// The NAL unit length size a decoder configuration record declares (4 for VideoToolbox's).
    public static func nalLengthSize(hvcC: Data) -> Int? {
        let b = [UInt8](hvcC)
        guard b.count >= 23 else { return nil }
        return Int(b[21] & 0x03) + 1
    }

    public static func nalLengthSize(avcC: Data) -> Int? {
        let b = [UInt8](avcC)
        guard b.count >= 5 else { return nil }
        return Int(b[4] & 0x03) + 1
    }

    static func reverseBits(_ value: UInt32) -> UInt32 {
        var v = value
        var r: UInt32 = 0
        for _ in 0..<32 {
            r = r << 1 | (v & 1)
            v >>= 1
        }
        return r
    }

    static func hex2(_ byte: UInt8) -> String {
        let s = String(byte, radix: 16)
        return s.count == 1 ? "0" + s : s
    }
}
