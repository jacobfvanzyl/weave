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

    @Test func keepingAndReleasingAnAppWindowRequireTheWholeIdentity() throws {
        let token = "0123456789abcdef0123456789abcdef"
        let key = try #require(WindowBinding(window: .max, pid: .max, binding: token))
        for type in ["keepWindow", "releaseWindow"] {
            let prefix = #"{"type":"\#(type)","request":7,"#
            let fields = #""window":4294967295,"pid":2147483647,"binding":"\#(token)""#
            let command: ServeCommand = type == "keepWindow" ? .keepWindow(request: 7, key) : .releaseWindow(request: 7, key)
            #expect(ServeCommand.parse(prefix + fields + "}") == command)
            #expect(ServeCommand.parse(#"{"type":"\#(type)","request":true,"# + fields + "}") == nil)
            for invalid in [fields + #","capture":1"#, #""window":1,"pid":2"#,
                            #""window":1,"binding":"\#(token)""#, #""pid":1,"binding":"\#(token)""#] {
                #expect(ServeCommand.parse(prefix + invalid + "}") == .invalidRequest(request: 7))
            }
        }
    }

    @Test func boundStartsAreNeverDowngradedToOrdinaryWindowsOrDesktops() {
        let token = "0123456789abcdef0123456789abcdef"
        let start = #"{"type":"start","capture":8,"width":1000,"height":600,"#
        let fields = #""window":9,"pid":7,"binding":"\#(token)""#
        var options = CaptureOptions(window: 9)
        options.pid = 7
        options.binding = WindowBinding(window: 9, pid: 7, binding: token)
        options.virtualDisplay = true
        options.box = PixelSize(width: 1000, height: 600)
        #expect(ServeCommand.parse(start + fields + #","virtualDisplay":true}"#) == .start(capture: 8, options))
        for suffix in ["}", #","virtualDisplay":false}"#, #","virtualDisplay":1}"#] {
            guard case .refused(capture: 8, _) = ServeCommand.parse(start + fields + suffix) else {
                Issue.record("Accepted a binding without a virtual display")
                continue
            }
        }
        var invalid = [#""window":9,"binding":"\#(token)""#]
        for number in ["-1", "0", "0.2", "1.0", "1.000000000000000001", "true", "null", #""12""#, "4294967296"] {
            invalid.append(#""window":\#(number),"pid":7,"binding":"\#(token)""#)
            invalid.append(#""window":9,"pid":\#(number),"binding":"\#(token)""#)
        }
        invalid.append(#""window":9,"pid":2147483648,"binding":"\#(token)""#)
        for value in ["true", "null", "7", "[]", #""""#, #""\#(token.uppercased())""#,
                      #""\#(token.dropLast())""#, #""\#(token)0""#, #""\#(token.dropLast())g""#,
                      #""\#(token.dropLast())\n""#, #""\#(token.dropLast(2))é""#] {
            invalid.append(#""window":9,"pid":7,"binding":\#(value)"#)
        }
        for fields in invalid {
            for type in ["keepWindow", "releaseWindow"] {
                #expect(ServeCommand.parse(#"{"type":"\#(type)","request":4,"# + fields + "}") == .invalidRequest(request: 4))
            }
            guard case .refused(capture: 8, _) = ServeCommand.parse(start + fields + #","virtualDisplay":true}"#) else {
                Issue.record("Accepted a malformed App Block identity")
                continue
            }
        }
    }
}
