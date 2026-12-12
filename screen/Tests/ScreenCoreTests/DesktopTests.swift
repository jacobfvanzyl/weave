import Foundation
import Testing
@testable import ScreenCore

/// No display creation, window enumeration, permission request or posted event.
@Suite struct DesktopTests {
    @Test func dedicatedSourceIsExplicitAndSized() throws {
        let command = try #require(ServeCommand.parse(#"{"type":"start","capture":2,"window":0,"width":1200,"height":826,"scale":2,"virtualDisplay":true,"surfaces":true,"encode":false}"#))
        guard case .start(2, let options) = command else { Issue.record("desktop refused"); return }
        #expect(options.desktop)
        #expect(options.pid == nil)
        #expect(options.box == PixelSize(width: 1200, height: 826))
        #expect(options.scale == 2)
        #expect(options.surfaces && !options.encode)
        #expect(throws: UsageError.self) { try Options.parse(["capture", "--window", "0", "--virtual-display", "--width", "640", "--height", "480"]) }

        for fields in [
            #""window":0"#, #""window":0,"width":800,"height":600"#,
            #""window":0,"virtualDisplay":false,"width":800,"height":600"#,
            #""window":0,"virtualDisplay":1,"width":800,"height":600"#,
            #""window":0,"virtualDisplay":true,"width":800"#,
            #""window":0,"virtualDisplay":true,"height":600"#,
            #""window":0,"virtualDisplay":true,"width":800,"height":600,"pid":52"#,
            #""window":false,"virtualDisplay":true,"width":800,"height":600"#,
            #""window":42,"pid":0"#, #""window":42,"pid":true"#, #""window":42,"pid":2147483648"#,
        ] {
            guard case .refused(2, _) = ServeCommand.parse(#"{"type":"start","capture":2,"# + fields + "}") else {
                Issue.record("accepted \(fields)")
                continue
            }
        }
        guard case .start(2, let stage) = ServeCommand.parse(#"{"type":"start","capture":2,"window":42,"pid":45,"width":1200,"height":826,"virtualDisplay":true}"#)
        else { Issue.record("window on its own display refused"); return }
        #expect(!stage.desktop && stage.virtualDisplay)
        #expect(stage.pid == 45)
    }

    @Test func onlyAnExplicitBooleanMayRequestPermissions() {
        #expect(ServeCommand.parse(#"{"type":"permissions","request":31,"allowPrompt":true}"#) == .permissions(request: 31, allowPrompt: true))
        #expect(ServeCommand.parse(#"{"type":"permissions","request":31}"#) == .permissions(request: 31, allowPrompt: false))
        #expect(ServeCommand.parse(#"{"type":"permissions","request":0,"allowPrompt":true}"#) == nil)
        for value in ["false", "1", "null", "\"true\"", "[]", "{}"] {
            #expect(ServeCommand.parse(#"{"type":"permissions","request":31,"allowPrompt":"# + value + "}") == .permissions(request: 31, allowPrompt: false))
        }
    }

    @Test func managementRequiresAnExactTargetAndReportsTheDesktop() throws {
        #expect(ServeCommand.parse(#"{"type":"bring","capture":7,"window":37,"pid":221}"#) == .capture(7, .bring(window: 37, pid: 221)))
        #expect(ServeCommand.parse(#"{"type":"restore","capture":7}"#) == .capture(7, .restore))
        #expect(ServeCommand.parse(#"{"type":"returnWindow","capture":7,"window":37,"pid":221}"#) == .capture(7, .returnWindow(window: 37, pid: 221)))
        #expect(ServeCommand.parse(#"{"type":"tile","capture":7}"#) == .capture(7, .tile))
        #expect(ServeCommand.parse(#"{"type":"cascade","capture":7}"#) == .capture(7, .cascade))
        for fields in [
            #""window":37"#, #""pid":221"#, #""window":37,"pid":true"#, #""window":37,"pid":-1"#,
            #""window":37,"pid":2147483648"#, #""window":37,"pid":1.5"#, #""window":0,"pid":221"#,
            #""window":4294967296,"pid":221"#, #""window":"37","pid":221"#,
        ] {
            #expect(ServeCommand.parse(#"{"type":"bring","capture":7,"# + fields + "}") == nil)
            #expect(ServeCommand.parse(#"{"type":"returnWindow","capture":7,"# + fields + "}") == nil)
        }
        let frame = Serve.prefix(7) + Wire.eventFrame(.desktop(windows: [37, 44], error: "Unable to move window"))
        let parsed = try #require(Serve.parse(frame).first)
        #expect(parsed.id == 7 && parsed.kind == Wire.Kind.event.rawValue)
        #expect(String(decoding: parsed.payload, as: UTF8.self) == #"{"error":"Unable to move window","type":"desktop","windows":[37,44]}"#)
        #expect(String(decoding: Wire.eventJSON(.desktop(windows: [])), as: UTF8.self) == #"{"type":"desktop","windows":[]}"#)
    }

    @Test func onlyTheNewUnmirroredDisplayWhileUnlocked() {
        let display = DesktopIdentity(id: 88, vendor: 4, product: 5, serial: 6)
        #expect(display.isNew(among: [1, 2]))
        #expect(!display.isNew(among: []))
        #expect(!display.isNew(among: [1, 88]))
        #expect(!DesktopIdentity(id: 0, vendor: 4, product: 5, serial: 6).isNew(among: [1]))
        for online in [true, false] {
            for mirrored in [true, false] {
                for main in [true, false] {
                    for unlocked in [true, false] {
                        let allowed = display.permits(display, online: online, mirrored: mirrored, main: main, unlocked: unlocked)
                        #expect(allowed == (online && !mirrored && !main && unlocked))
                    }
                }
            }
        }
        for other in [
            DesktopIdentity(id: 1, vendor: 4, product: 5, serial: 6),
            DesktopIdentity(id: 88, vendor: 1, product: 5, serial: 6),
            DesktopIdentity(id: 88, vendor: 4, product: 1, serial: 6),
            DesktopIdentity(id: 88, vendor: 4, product: 5, serial: 1),
        ] {
            #expect(!display.permits(other, online: true, mirrored: false, main: false, unlocked: true))
        }
    }

    @Test func tiledFramesStayApartAndInsideTheVisibleArea() throws {
        for visible in [CGRect(x: -1914, y: -80, width: 1711, height: 960), CGRect(x: 880, y: 44, width: 724, height: 1220)] {
            for count in 1...17 {
                let frames = try #require(DesktopLayout.tiles(visible: visible, fixed: Array(repeating: nil, count: count)))
                #expect(frames.count == count)
                for (index, frame) in frames.enumerated() {
                    #expect(!frame.isEmpty && visible.contains(frame))
                    #expect(!frames.prefix(index).contains { $0.intersects(frame) })
                }
                if count == 2 {
                    if visible.width > visible.height {
                        #expect(frames[0].maxX < frames[1].minX)
                    } else {
                        #expect(frames[0].maxY < frames[1].minY)
                    }
                }
            }
        }
    }

    @Test func fixedSizeWindowsNeverResizeOrOverflowTheirTiles() throws {
        let area = CGRect(x: -1220, y: 10, width: 1180, height: 784)
        let fixed = CGSize(width: 312, height: 497)
        let row = try #require(DesktopLayout.tiles(visible: area, fixed: [fixed, nil]))
        #expect(row[0].size == fixed && row[0].maxX < row[1].minX)
        let wide = CGSize(width: 730, height: 255)
        let column = try #require(DesktopLayout.tiles(visible: area, fixed: [wide, nil]))
        #expect(column[0].size == wide && column[0].maxY < column[1].minY)
        #expect(DesktopLayout.tiles(visible: area, fixed: [nil, area.size]) == nil)
        #expect(DesktopLayout.tiles(visible: area, fixed: []) == [])
        #expect(DesktopLayout.tiles(visible: .zero, fixed: [nil]) == nil)
    }

    @Test func wholeDisplayFitsPortraitLandscapeAndHiDPI() {
        #expect(DesktopLayout.points(box: .init(width: 1200, height: 2400), scale: 2) == .init(width: 800, height: 1600))
        #expect(DesktopLayout.points(box: .init(width: 1920, height: 1080), scale: 1) == .init(width: 1920, height: 1080))
        #expect(DesktopLayout.points(box: .init(width: 1920, height: 1080), scale: 2) == .init(width: 1067, height: 600))
        #expect(DesktopLayout.points(box: .init(width: 16384, height: 8192), scale: 2) == .init(width: 4096, height: 2048))
        #expect(DesktopLayout.points(box: .init(width: 2, height: 16384), scale: 2) == .init(width: 800, height: 4096))
        let area = CGRect(x: -1024, y: 1220, width: 1024, height: 660)
        let big = CGRect(x: 20, y: 20, width: 1500, height: 1060)
        let fit = DesktopLayout.placement(original: big, visible: area, index: 0)
        let next = DesktopLayout.placement(original: big, visible: area, index: 1)
        #expect(area.contains(fit) && area.contains(next))
        #expect(fit.minY < next.minY)
        #expect(DesktopLayout.placement(original: big, visible: .zero, index: 2).isEmpty)
    }

    @Test func blurAndOwnershipChangesRevokeQueuedInput() throws {
        let focus = InputFocus()
        #expect(focus.grant == nil)
        let first = try #require(focus.set(true))
        #expect(focus.grant == first)
        #expect(focus.set(true) == first)
        focus.set(false)
        #expect(focus.grant == nil)
        let second = try #require(focus.set(true))
        #expect(second != first)
        focus.close()
        #expect(focus.grant == nil)
        #expect(focus.set(true) == nil)
    }

    @Test func aResizeAlwaysWaitsForItsOwnFreshPictureAndExplicitFocus() throws {
        let state = DesktopReadiness()
        let first = state.current
        #expect(first.generation == 0)
        state.focus(true)
        #expect(state.control.grant == nil)
        #expect(state.present(first))
        #expect(!state.present(first))
        state.focus(true)
        let original = try #require(state.control.grant)

        let next = state.resize(generation: 42)
        #expect(state.ready == nil && state.control.grant == nil)
        state.focus(true)
        #expect(state.control.grant == nil)
        let last = state.resize(generation: 42) // repeated, coalesced or wrapped
        #expect(last.generation == 42 && next != last)
        #expect(!state.present(first))
        #expect(!state.present(next))
        #expect(state.ready == nil && state.control.grant == nil)
        #expect(state.present(last))
        #expect(state.ready == last && state.control.grant == nil)
        state.focus(true)
        let fresh = try #require(state.control.grant)
        #expect(fresh != original)
        state.control.close()
        state.focus(true)
        #expect(state.control.grant == nil)
    }

    @Test func resizeGenerationIsEchoedForTheHost() {
        let fields = #"{"type":"resize","capture":2,"width":640,"height":480,"generation":"#
        #expect(ServeCommand.parse(fields + "4294967295}") == .capture(2, .resize(.init(width: 640, height: 480), generation: .max)))
        #expect(ServeCommand.parse(fields + "0}") == .capture(2, .resize(.init(width: 640, height: 480), generation: 0)))
        for bad in ["true", "-1", "4294967296", "0.5", "null", "\"1\""] {
            #expect(ServeCommand.parse(fields + bad + "}") == nil)
        }
        #expect(String(decoding: Wire.eventJSON(.input(available: false, reason: nil, generation: 42)), as: UTF8.self)
            == #"{"available":false,"generation":42,"type":"input"}"#)
    }

    @Test func observedLayoutMustKeepRealCornerContactAsTheArrangementChanges() {
        let anchor = CGRect(x: 0, y: 0, width: 1920, height: 1080)
        let corner = CGRect(x: -800, y: 1080, width: 800, height: 600)
        #expect(VirtualLayout.isDiagonal(corner, anchors: [anchor], obstacles: [anchor]))
        #expect(!VirtualLayout.isDiagonal(corner, anchors: [], obstacles: [anchor]))
        #expect(!VirtualLayout.isDiagonal(corner, anchors: [anchor], obstacles: []))
        #expect(!VirtualLayout.isDiagonal(corner.offsetBy(dx: -1, dy: 0), anchors: [anchor], obstacles: [anchor]))
        #expect(!VirtualLayout.isDiagonal(corner.offsetBy(dx: 0, dy: -1), anchors: [anchor], obstacles: [anchor]))
        #expect(!VirtualLayout.isDiagonal(corner.offsetBy(dx: 1, dy: -1), anchors: [anchor], obstacles: [anchor]))
        let added = CGRect(x: -900, y: 500, width: 500, height: 580)
        #expect(!VirtualLayout.isDiagonal(corner, anchors: [anchor], obstacles: [anchor, added]))
        #expect(!VirtualLayout.isDiagonal(corner, anchors: [anchor], obstacles: [anchor, added.offsetBy(dx: 0, dy: 1)]))
        #expect(VirtualLayout.isDiagonal(corner, anchors: [anchor], obstacles: [anchor, added.offsetBy(dx: 0, dy: -1)]))
    }

    @Test func acceptingARequestedModeRequiresBothDimensionsAndTheScale() {
        let want = VirtualLayout.Size(width: 800, height: 600)
        let pixels = VirtualLayout.Size(width: 1600, height: 1200)
        #expect(VirtualLayout.matchesMode(requested: want, scale: 2, points: want, pixels: pixels))
        #expect(VirtualLayout.matchesMode(requested: want, scale: 1, points: want, pixels: want))
        #expect(!VirtualLayout.matchesMode(requested: want, scale: 2, points: want, pixels: want))
        #expect(!VirtualLayout.matchesMode(requested: want, scale: 1, points: pixels, pixels: pixels))
        #expect(!VirtualLayout.matchesMode(requested: want, scale: 2, points: want, pixels: .init(width: 1600, height: 1199)))
        #expect(!VirtualLayout.matchesMode(requested: want, scale: 2, points: want, pixels: .init(width: 1599, height: 1200)))
        #expect(!VirtualLayout.matchesMode(requested: want, scale: 2, points: .init(width: 800, height: 599), pixels: pixels))
    }
}

@Suite struct DesktopInputTests {
    let area = CGRect(x: -1000, y: 500, width: 1000, height: 1000)
    let picture = PixelSize(width: 2000, height: 2000)
    let left = DesktopInput.Window(id: 6, pid: 10, frame: CGRect(x: -900, y: 600, width: 400, height: 400))
    let right = DesktopInput.Window(id: 7, pid: 11, frame: CGRect(x: -500, y: 600, width: 400, height: 400))
    let managed: [UInt32: Int32] = [6: 10, 7: 11]
    let click = Input.pointer(.init(action: .down, x: 0.3, y: 0.3))

    @Test func onlyPressesCarryTheHostsSelectionIntoTheKeyboardReply() throws {
        for action in ["down", "up", "move"] {
            let line = #"{"type":"pointer","capture":7,"action":""# + action + #"","x":0.3,"y":0.3,"selection":4294967295}"#
            guard case .capture(7, .input(.pointer(let pointer))) = ServeCommand.parse(line) else {
                Issue.record("valid pointer refused")
                continue
            }
            #expect(pointer.selection == (action == "down" ? UInt32.max : nil))
        }
        let reply = Wire.eventJSON(.keyboard(selection: 54, ready: false))
        #expect(String(decoding: reply, as: UTF8.self) == #"{"ready":false,"selection":54,"type":"keyboard"}"#)
    }

    @Test func selectingEmptySpaceOrLosingAWindowWithdrawsTheKeyboardTarget() {
        var input = DesktopInput()
        input.focus(true)
        func route(_ event: Input) -> DesktopInput.Routed? {
            input.route(event, display: area, picture: picture, windows: [left, right], managed: managed)
        }
        #expect(route(click)?.target.id == left.id)
        _ = route(.pointer(.init(action: .up, x: 0.3, y: 0.3)))
        #expect(route(.pointer(.init(action: .down, x: 0, y: 0))) == nil)
        #expect(route(.text("no target")) == nil)
        #expect(route(click)?.target.id == left.id)
        input.forget(left.id)
        #expect(route(.text("window was hidden")) == nil)
    }

    @Test func pointerCoordinatesAndKeysBelongOnlyToTheSelectedWindow() throws {
        var input = DesktopInput()
        func route(_ event: Input) -> DesktopInput.Routed? {
            input.route(event, display: area, picture: picture, windows: [left, right], managed: managed)
        }
        #expect(route(click) == nil)
        input.focus(true)
        #expect(route(.text("hi")) == nil)
        let down = try #require(route(click))
        #expect(down.target == left)
        #expect(down.event == .pointer(.init(action: .down, x: 0.5, y: 0.5)))
        #expect(route(.text("hi"))?.target == left)
        let across = Input.pointer(.init(action: .move, x: 0.7, y: 0.3))
        #expect(route(across) == nil)
        let released = try #require(route(.pointer(.init(action: .up, x: 0.7, y: 0.3))))
        #expect(released.target == left)
        #expect(released.event == .pointer(.init(action: .up, x: 0.5, y: 0.5)))
        #expect(route(across)?.target == right)
        #expect(route(.text("hi"))?.target == left)
        let scroll = try #require(route(.scroll(.init(x: 0.7, y: 0.3, dx: 0.2, dy: -0.1, phase: .began))))
        #expect(scroll.target == right)
        #expect(scroll.event == .scroll(.init(x: 0.5, y: 0.5, dx: 0.5, dy: -0.25, phase: .began)))
        input.focus(false)
        #expect(route(click) == nil)
        input.focus(true)
        #expect(route(.text("hi")) == nil)
        #expect(route(click)?.target == left)
        input.focus(false)
        input.focus(true)
        #expect(route(.pointer(.init(action: .up, x: 0.3, y: 0.3))) == nil)
        #expect(route(.text("from the old geometry")) == nil)
        #expect(route(across)?.target == right)
    }

    @Test func unownedObstructedAndOffDisplayWindowsNeverReceiveEvents() {
        var input = DesktopInput()
        input.focus(true)
        let sameApp = DesktopInput.Window(id: 5, pid: 10, frame: left.frame)
        let wrongOwner = DesktopInput.Window(id: 6, pid: 42, frame: left.frame)
        let partlyOutside = DesktopInput.Window(id: 6, pid: 10, frame: .init(x: -1100, y: 500, width: 500, height: 500))
        for windows in [[sameApp, left], [wrongOwner], [partlyOutside], [right], []] {
            #expect(input.route(click, display: area, picture: picture, windows: windows, managed: managed) == nil)
        }
        #expect(input.route(click, display: area, picture: picture, windows: [left], managed: [:]) == nil)
        #expect(input.route(click, display: area, picture: picture, windows: [left], managed: managed) != nil)
        input.forget(6)
        #expect(input.route(.text("x"), display: area, picture: picture, windows: [left], managed: managed) == nil)
        #expect(input.route(.pointer(.init(action: .up, x: 0.3, y: 0.3)), display: area, picture: picture, windows: [left], managed: managed) == nil)
    }
}
