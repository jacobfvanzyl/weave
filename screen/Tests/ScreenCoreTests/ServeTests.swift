import Foundation
import Testing
@testable import ScreenCore

@Suite struct ServeTests {
    @Test func framesCarryTheirCapturesId() throws {
        let event = Wire.eventFrame(.closed)
        var stream = Serve.prefix(7) + event
        stream.append(Serve.endFrame(7, code: 0))
        stream.append(Serve.frame(3, Serve.reply, payload: Data(#"{"windows":[]}"#.utf8)))
        let frames = try Serve.parse(stream)
        #expect(frames.map(\.id) == [7, 7, 3])
        #expect(frames.map(\.kind) == [Wire.Kind.event.rawValue, Serve.end, Serve.reply])
        #expect(String(decoding: frames[1].payload, as: UTF8.self) == #"{"code":0}"#)
        // The id, then capture mode's frame unchanged.
        #expect(Array(stream.prefix(9)) == [0, 0, 0, 7, 0x03, 0, 0, 0, UInt8(event.count - 5)])
        #expect(throws: Wire.ParseError.self) { try Serve.parse(stream.dropLast()) }
    }

    @Test func listAndCaptureCommands() {
        #expect(ServeCommand.parse(#"{"type":"list","request":4}"#) == .list(request: 4))
        #expect(ServeCommand.parse(#"{"type":"keyframe","capture":2}"#) == .capture(2, .keyframe))
        #expect(ServeCommand.parse(#"{"type":"stop","capture":2}"#) == .capture(2, .stop))
        #expect(ServeCommand.parse(#"{"type":"resize","capture":9,"width":640,"height":360,"scale":2}"#)
            == .capture(9, .resize(.init(width: 640, height: 360), scale: 2)))
        #expect(ServeCommand.parse(#"{"type":"encode","capture":1,"on":false}"#) == .capture(1, .encode(false)))
        #expect(ServeCommand.parse(#"{"type":"focus","capture":1,"focused":true}"#) == .capture(1, .input(.focus(true))))
    }

    @Test func whatIsIgnored() {
        for line in ["", "list", #"{"type":"list"}"#, #"{"type":"keyframe"}"#, #"{"type":"stop","capture":0}"#,
                     #"{"type":"stop","capture":-1}"#, #"{"type":"stop","capture":"2"}"#, #"{"type":"stop","capture":true}"#,
                     #"{"type":"dance","capture":2}"#, #"{"type":"start","window":5}"#] {
            #expect(ServeCommand.parse(line) == nil, "\(line)")
        }
    }

    @Test func start() {
        var plain = CaptureOptions(window: 42)
        plain.box = PixelSize(width: 1280, height: 800)
        #expect(ServeCommand.parse(#"{"type":"start","capture":1,"window":42,"width":1280,"height":800}"#) == .start(capture: 1, plain))

        var full = CaptureOptions(window: 42)
        full.box = PixelSize(width: 800, height: 600)
        full.codec = .h264
        full.fps = 30
        full.bitrate = 2_000_000
        full.virtualDisplay = true
        full.scale = 2
        full.surfaces = true
        full.encode = false
        full.stats = true
        let line = #"{"type":"start","capture":5,"window":42,"width":800,"height":600,"codec":"h264","fps":30,"bitrate":2000000,"# +
            #""virtualDisplay":true,"scale":2,"surfaces":true,"encode":false,"stats":true,"extra":1}"#
        #expect(ServeCommand.parse(line) == .start(capture: 5, full))
    }

    @Test func aStartThatDoesntParseIsRefused() {
        for fields in [#""window":0"#, #""window":1,"width":1"#, #""window":1,"codec":"vp9""#, #""window":1,"fps":0"#,
                       #""window":1,"virtualDisplay":true,"width":800"#, #""window":1,"scale":2"#,
                       #""window":1,"encode":false"#, #""window":1,"surfaces":"yes""#, #""window":1,"width":12.5,"height":2"#] {
            let parsed = ServeCommand.parse(#"{"type":"start","capture":3,"# + fields + "}")
            guard case .refused(capture: 3, _)? = parsed else {
                Issue.record("\(fields) gave \(String(describing: parsed))")
                continue
            }
        }
    }
}
