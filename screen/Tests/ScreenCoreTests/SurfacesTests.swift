import Testing
@testable import ScreenCore

/// The local path (`--surfaces`): its options, its command, its event, and what it keeps.
@Suite struct SurfacesTests {
    @Test func options() throws {
        guard case .capture(let plain) = try Options.parse(["capture", "--window", "7"]) else { Issue.record("not a capture"); return }
        #expect(!plain.surfaces)
        #expect(plain.encode)
        guard case .capture(let offered) = try Options.parse(["capture", "--window", "7", "--surfaces"]) else { Issue.record("not a capture"); return }
        #expect(offered.surfaces)
        #expect(offered.encode)
        guard case .capture(let only) = try Options.parse(["capture", "--window", "7", "--surfaces", "--no-encode"]) else { Issue.record("not a capture"); return }
        #expect(only.surfaces)
        #expect(!only.encode)
    }

    @Test func noEncodeNeedsSurfaces() {
        #expect(throws: UsageError("--no-encode is for --surfaces")) { try Options.parse(["capture", "--window", "7", "--no-encode"]) }
    }

    @Test func encodeCommand() {
        #expect(Command.parse(#"{"type":"encode","on":true}"#) == .encode(true))
        #expect(Command.parse(#"{"type":"encode","on":false}"#) == .encode(false))
        for bad in [#"{"type":"encode"}"#, #"{"type":"encode","on":1}"#, #"{"type":"encode","on":"true"}"#] {
            #expect(Command.parse(bad) == nil, "\(bad)")
        }
    }

    @Test func surfacesEvent() {
        let offered = Wire.eventJSON(.surfaces(service: "com.veezee.weave.screen.surfaces.42", error: nil))
        #expect(String(decoding: offered, as: UTF8.self) == #"{"service":"com.veezee.weave.screen.surfaces.42","type":"surfaces"}"#)
        let refused = Wire.eventJSON(.surfaces(service: nil, error: "no"))
        #expect(String(decoding: refused, as: UTF8.self) == #"{"error":"no","type":"surfaces"}"#)
    }

    @Test func serviceName() {
        let name = SurfaceService.name(pid: 42, capture: 7)
        #expect(name.hasPrefix("com.veezee.weave.screen.surfaces.42.7."))
        let token = name.split(separator: ".").last
        #expect(token?.count == 32)
        #expect(token?.allSatisfy { $0.isHexDigit && !$0.isUppercase } == true)
        #expect(name != SurfaceService.name(pid: 42, capture: 7))
        #expect(SurfaceService.name(pid: .max, capture: .max).utf8.count < 128)
    }

    @Test func holdKeepsTheNewest() {
        var hold = SurfaceHold<Int>(count: 2)
        #expect(hold.newest == nil)
        #expect(hold.keep(1) == [])
        #expect(hold.keep(2) == [])
        #expect(hold.keep(3) == [1])
        #expect(hold.frames == [2, 3])
        #expect(hold.newest == 3)
        #expect(hold.clear() == [2, 3])
        #expect(hold.newest == nil)
        // At least one is kept, whatever is asked.
        var one = SurfaceHold<Int>(count: 0)
        #expect(one.keep(1) == [])
        #expect(one.keep(2) == [1])
    }

    @Test func queueDepth() {
        // The encoder's three and two free, as before the local path.
        #expect(SurfaceService.queueDepth(encoding: true, surfaces: false) == 5)
        #expect(SurfaceService.queueDepth(encoding: true, surfaces: true) == 7)
        #expect(SurfaceService.queueDepth(encoding: false, surfaces: true) == 4)
    }
}
