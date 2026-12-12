import Testing
@testable import ScreenCore

@Suite struct OptionsTests {
    @Test func simpleCommands() throws {
        #expect(try Options.parse(["--version"]) == .version)
        #expect(try Options.parse(["permissions"]) == .permissions(request: false))
        #expect(try Options.parse(["permissions", "--request"]) == .permissions(request: true))
        #expect(try Options.parse(["list"]) == .list)
        #expect(try Options.parse(["serve"]) == .serve)
        #expect(try Options.parse(["verify", "a.ws"]) == .verify(path: "a.ws"))
    }

    @Test func captureDefaults() throws {
        let expected = CaptureOptions(window: 42)
        #expect(try Options.parse(["capture", "--window", "42"]) == .capture(expected))
        #expect(expected.codec == .hevc && expected.fps == 60 && expected.box == nil && expected.bitrate == nil && !expected.stats)
    }

    @Test func captureFlags() throws {
        var expected = CaptureOptions(window: 7)
        expected.box = PixelSize(width: 1280, height: 720)
        expected.codec = .h264
        expected.fps = 30
        expected.bitrate = 8_000_000
        expected.stats = true
        expected.out = "/tmp/x"
        expected.seconds = 2.5
        let parsed = try Options.parse(["capture", "--width", "1280", "--height", "720", "--codec", "h264", "--fps", "30",
                                        "--bitrate", "8000000", "--stats", "--out", "/tmp/x", "--seconds", "2.5", "--window", "7"])
        #expect(parsed == .capture(expected))
    }

    @Test func oneSideOfTheBox() throws {
        guard case .capture(let options) = try Options.parse(["capture", "--window", "1", "--height", "600"]) else {
            Issue.record("not a capture"); return
        }
        #expect(options.box == PixelSize(width: 0, height: 600))
    }

    @Test func virtualDisplay() throws {
        var expected = CaptureOptions(window: 3)
        expected.box = PixelSize(width: 1600, height: 1000)
        expected.virtualDisplay = true
        expected.scale = 2
        #expect(try Options.parse(["capture", "--window", "3", "--virtual-display", "--width", "1600", "--height", "1000", "--scale", "2"])
            == .capture(expected))
        expected.scale = nil
        #expect(try Options.parse(["capture", "--window", "3", "--width", "1600", "--height", "1000", "--virtual-display"]) == .capture(expected))
        // Existing invocations are what they were.
        guard case .capture(let plain) = try Options.parse(["capture", "--window", "3", "--width", "1600", "--height", "1000"]) else {
            Issue.record("not a capture"); return
        }
        #expect(!plain.virtualDisplay && plain.scale == nil)
    }

    @Test func usageErrors() {
        for arguments in [
            [], ["frobnicate"], ["list", "extra"], ["serve", "--now"], ["permissions", "--now"], ["verify"], ["verify", "a", "b"],
            ["capture"], ["capture", "--window"], ["capture", "--window", "0"], ["capture", "--window", "x"],
            ["capture", "--window", "1", "--codec", "av1"], ["capture", "--window", "1", "--fps", "0"],
            ["capture", "--window", "1", "--fps", "500"], ["capture", "--window", "1", "--width", "1"],
            ["capture", "--window", "1", "--bitrate", "10"], ["capture", "--window", "1", "--seconds", "-1"],
            ["capture", "--window", "1", "--colour"],
            ["capture", "--window", "1", "--virtual-display"],
            ["capture", "--window", "1", "--virtual-display", "--width", "800"],
            ["capture", "--window", "1", "--width", "800", "--height", "600", "--scale", "2"],
            ["capture", "--window", "1", "--virtual-display", "--width", "800", "--height", "600", "--scale", "0.5"],
            ["capture", "--window", "1", "--virtual-display", "--width", "800", "--height", "600", "--scale", "x"],
        ] {
            #expect(throws: UsageError.self, "\(arguments)") { try Options.parse(arguments) }
        }
    }
}
