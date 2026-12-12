import Testing
@testable import ScreenCore

@Suite struct InputTests {
    @Test func pointer() {
        #expect(Command.parse(#"{"type":"pointer","action":"down","x":0.5,"y":0.25}"#)
            == .input(.pointer(.init(action: .down, x: 0.5, y: 0.25))))
        #expect(Command.parse(#"{"type":"pointer","action":"up","x":1,"y":0,"button":"right","clicks":2,"modifiers":["shift","command","hyper"]}"#)
            == .input(.pointer(.init(action: .up, x: 1, y: 0, button: .right, clicks: 2, modifiers: [.shift, .command]))))
        // A drag a little past the Block's edge is the edge.
        #expect(Command.parse(#"{"type":"pointer","action":"move","x":1.2,"y":-0.1}"#)
            == .input(.pointer(.init(action: .move, x: 1, y: 0))))
        // An unknown button is the left; more than a triple click is a triple.
        #expect(Command.parse(#"{"type":"pointer","action":"down","x":0,"y":0,"button":"fourth","clicks":9}"#)
            == .input(.pointer(.init(action: .down, x: 0, y: 0, clicks: 3))))
    }

    @Test func pointerIgnored() {
        for line in [
            #"{"type":"pointer","action":"down","x":0.5}"#,
            #"{"type":"pointer","action":"hover","x":0.5,"y":0.5}"#,
            #"{"type":"pointer","action":"down","x":"0.5","y":0.5}"#,
            #"{"type":"pointer","action":"down","x":true,"y":0.5}"#,
            #"{"type":"pointer","action":"down","x":5,"y":0.5}"#,
            #"{"type":"pointer","x":0.5,"y":0.5}"#,
        ] {
            #expect(Command.parse(line) == nil, "\(line)")
        }
    }

    @Test func scroll() {
        #expect(Command.parse(#"{"type":"scroll","x":0.5,"y":0.5,"dy":0.1}"#)
            == .input(.scroll(.init(x: 0.5, y: 0.5, dx: 0, dy: 0.1))))
        #expect(Command.parse(#"{"type":"scroll","x":0.5,"y":0.5,"dx":-0.2,"dy":0,"phase":"began","modifiers":["option"]}"#)
            == .input(.scroll(.init(x: 0.5, y: 0.5, dx: -0.2, dy: 0, phase: .began, modifiers: [.option]))))
        // A gesture's end may move nothing.
        #expect(Command.parse(#"{"type":"scroll","x":0.5,"y":0.5,"phase":"ended"}"#)
            == .input(.scroll(.init(x: 0.5, y: 0.5, dx: 0, dy: 0, phase: .ended))))
        #expect(Command.parse(#"{"type":"scroll","x":0.5,"y":0.5}"#) == nil)
        #expect(Command.parse(#"{"type":"scroll","x":0.5,"y":0.5,"dy":50}"#) == nil)
    }

    @Test func keys() {
        #expect(Command.parse(#"{"type":"key","action":"press","code":"KeyC","modifiers":["command"]}"#)
            == .input(.key(.init(action: .press, keyCode: 0x08, modifiers: [.command]))))
        #expect(Command.parse(#"{"type":"key","action":"down","code":"ArrowLeft","repeat":true}"#)
            == .input(.key(.init(action: .down, keyCode: 0x7B, isRepeat: true))))
        #expect(Command.parse(#"{"type":"key","action":"up","keyCode":36}"#)
            == .input(.key(.init(action: .up, keyCode: 36))))
        // `code` wins over `keyCode`; a code the Mac has no key for is no key.
        #expect(Command.parse(#"{"type":"key","action":"press","code":"Enter","keyCode":1}"#)
            == .input(.key(.init(action: .press, keyCode: 0x24))))
        for line in [
            #"{"type":"key","action":"press","code":"BrowserBack"}"#,
            #"{"type":"key","action":"press"}"#,
            #"{"type":"key","action":"press","keyCode":200}"#,
            #"{"type":"key","action":"press","keyCode":1.5}"#,
            #"{"type":"key","action":"tap","code":"KeyA"}"#,
        ] {
            #expect(Command.parse(line) == nil, "\(line)")
        }
    }

    @Test func textAndFocus() {
        #expect(Command.parse(#"{"type":"text","text":"héllo\n"}"#) == .input(.text("héllo\n")))
        #expect(Command.parse(#"{"type":"text","text":""}"#) == nil)
        #expect(Command.parse(#"{"type":"text","text":3}"#) == nil)
        let long = String(repeating: "a", count: Input.maxText + 1)
        #expect(Command.parse(#"{"type":"text","text":""# + long + #""}"#) == nil)
        #expect(Command.parse(#"{"type":"focus","focused":true}"#) == .input(.focus(true)))
        #expect(Command.parse(#"{"type":"focus","focused":false}"#) == .input(.focus(false)))
        #expect(Command.parse(#"{"type":"focus","focused":1}"#) == nil)
    }

    @Test func pictureToWindow() {
        // The picture is the window at 2x: fractions are of the window.
        let window = PictureMap.windowPoint(fx: 0.25, fy: 0.5, width: 600, height: 432, picture: PixelSize(width: 1200, height: 864))
        #expect(window == PictureMap.Point(x: 150, y: 216))
        // Boxed smaller, the same fractions are the same points.
        #expect(PictureMap.windowPoint(fx: 0.25, fy: 0.5, width: 600, height: 432, picture: PixelSize(width: 600, height: 432))
            == PictureMap.Point(x: 150, y: 216))
        #expect(PictureMap.windowPoint(fx: 0, fy: 0, width: 600, height: 432, picture: PixelSize(width: 1200, height: 864))
            == PictureMap.Point(x: 0, y: 0))
        #expect(PictureMap.windowPoint(fx: 1, fy: 1, width: 600, height: 432, picture: PixelSize(width: 1200, height: 864))
            == PictureMap.Point(x: 600, y: 432))
    }

    @Test func letterbox() {
        // A window of an odd aspect in a picture rounded to even sides: 101 x 50 points at 1x in
        // 100 x 50 pixels is scaled by 100/101 and centred top to bottom, a quarter pixel each side.
        let top = PictureMap.windowPoint(fx: 0.5, fy: 0, width: 101, height: 50, picture: PixelSize(width: 100, height: 50))
        #expect(top?.y == 0)
        let middle = PictureMap.windowPoint(fx: 0.5, fy: 0.5, width: 101, height: 50, picture: PixelSize(width: 100, height: 50))
        #expect(abs((middle?.x ?? 0) - 50.5) < 1e-9)
        #expect(abs((middle?.y ?? 0) - 25) < 1e-9)
        // A wide picture around a square window: its bars are the window's edges.
        #expect(PictureMap.windowPoint(fx: 0.1, fy: 0.5, width: 100, height: 100, picture: PixelSize(width: 400, height: 200))
            == PictureMap.Point(x: 0, y: 50))
        #expect(PictureMap.windowPoint(fx: 0.5, fy: 0.5, width: 100, height: 100, picture: PixelSize(width: 400, height: 200))
            == PictureMap.Point(x: 50, y: 50))
        #expect(PictureMap.windowPoint(fx: 0.5, fy: 0.5, width: 0, height: 100, picture: PixelSize(width: 400, height: 200)) == nil)
    }

    @Test func distances() {
        // A tenth of the picture's height is a tenth of the window's, however it was boxed.
        #expect(PictureMap.windowDistance(dx: 0, dy: 0.1, width: 600, height: 400, picture: PixelSize(width: 300, height: 200))
            == PictureMap.Point(x: 0, y: 40))
        #expect(PictureMap.windowDistance(dx: -0.5, dy: 0, width: 600, height: 400, picture: PixelSize(width: 1200, height: 800))
            == PictureMap.Point(x: -300, y: 0))
    }

    @Test func keyCodes() {
        #expect(KeyCodes.code("KeyA") == 0x00)
        #expect(KeyCodes.code("Enter") == 0x24)
        #expect(KeyCodes.code("ArrowUp") == 0x7E)
        #expect(KeyCodes.code("F1") == 0x7A)
        #expect(KeyCodes.code("Nope") == nil)
        #expect(KeyCodes.isModifier(0x38))
        #expect(!KeyCodes.isModifier(0x00))
        #expect(KeyCodes.typing("a")! == (0x00, false))
        #expect(KeyCodes.typing("A")! == (0x00, true))
        #expect(KeyCodes.typing("1")! == (0x12, false))
        #expect(KeyCodes.typing("!")! == (0x12, true))
        #expect(KeyCodes.typing("/")! == (0x2C, false))
        #expect(KeyCodes.typing("?")! == (0x2C, true))
        #expect(KeyCodes.typing(" ")! == (0x31, false))
        #expect(KeyCodes.typing("\n")! == (KeyCodes.returnKey, false))
        #expect(KeyCodes.typing("\t")! == (KeyCodes.tab, false))
        #expect(KeyCodes.typing("é") == nil)
        #expect(KeyCodes.typing("😀") == nil)
    }

    @Test func inputEvent() {
        #expect(String(decoding: Wire.eventJSON(.input(available: true, reason: nil)), as: UTF8.self)
            == #"{"available":true,"type":"input"}"#)
        #expect(String(decoding: Wire.eventJSON(.input(available: false, reason: "no")), as: UTF8.self)
            == #"{"available":false,"reason":"no","type":"input"}"#)
    }
}
