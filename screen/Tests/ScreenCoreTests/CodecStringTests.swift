import Foundation
import Testing
@testable import ScreenCore

@Suite struct CodecStringTests {
    /// VideoToolbox's `hvcC` for a 1280x864 HEVC Main stream, from a capture on macOS 27.
    static let hvcC = Data(base64Encoded: "AQFgAAAAsAAAAAAAePAA/P34+AAACwOgAAEAGkABDAP//wFgAAADALAAAAMAAAMAeAAADMCQoQABAENCAQMBYAAAAwCwAAADAAADAHgAAKACgIA2FiAzuRSGLn4T0L6hvVD+qgj1VBPqqgr1VUF+qqoM9VVUpqAhoCB/CAQQogABAAdEAcBy8Fsk")!
    /// Its `avcC` for the same size in H.264 High.
    static let avcC = Data(base64Encoded: "AWQAKv/hAA8nZAAqrFaAUAbaagIaAgQBAAQo7jyw/fj4AA==")!

    @Test func hevcFromVideoToolbox() {
        #expect(CodecString.hevc(hvcC: Self.hvcC) == "hvc1.1.6.L120.B0")
        #expect(CodecString.nalLengthSize(hvcC: Self.hvcC) == 4)
    }

    @Test func avcFromVideoToolbox() {
        #expect(CodecString.avc(avcC: Self.avcC) == "avc1.64002a")
        #expect(CodecString.nalLengthSize(avcC: Self.avcC) == 4)
    }

    @Test func hevcFields() {
        // profile space 1, high tier, profile 2 (Main 10), compatibility flag 2 only, level 153,
        // constraint bytes 0x90 0 0 0x01 0 0 (a zero in the middle stays, trailing zeros go).
        var record = [UInt8](repeating: 0, count: 23)
        record[0] = 1
        record[1] = 0b01_1_00010
        record[2...5] = [0x20, 0, 0, 0]
        record[6...11] = [0x90, 0, 0, 0x01, 0, 0]
        record[12] = 153
        record[21] = 0xFF
        #expect(CodecString.hevc(hvcC: Data(record)) == "hvc1.A2.4.H153.90.0.0.1")
        #expect(CodecString.nalLengthSize(hvcC: Data(record)) == 4)
    }

    @Test func hevcWithNoConstraintBytes() {
        var record = [UInt8](repeating: 0, count: 23)
        record[0] = 1
        record[1] = 1
        record[2...5] = [0x60, 0, 0, 0]
        record[12] = 93
        #expect(CodecString.hevc(hvcC: Data(record)) == "hvc1.1.6.L93")
    }

    @Test func reverseBits() {
        #expect(CodecString.reverseBits(0x6000_0000) == 6)
        #expect(CodecString.reverseBits(1) == 0x8000_0000)
    }

    @Test func avcHexIsTwoDigits() {
        #expect(CodecString.avc(avcC: Data([1, 0x42, 0x00, 0x1F, 0xFF, 0xE1, 0])) == "avc1.42001f")
    }

    @Test func rejectsWhatIsNoRecord() {
        #expect(CodecString.hevc(hvcC: Data([1, 2, 3])) == nil)
        #expect(CodecString.hevc(hvcC: Data(repeating: 0, count: 23)) == nil)   // version 0
        #expect(CodecString.avc(avcC: Data([1, 0x64])) == nil)
    }
}
