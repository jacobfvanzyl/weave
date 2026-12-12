import Testing
@testable import ScreenCore

@Suite struct CommandTests {
    @Test func commands() {
        #expect(Command.parse(#"{"type":"keyframe"}"#) == .keyframe)
        #expect(Command.parse(#"{"type":"stop"}"#) == .stop)
        #expect(Command.parse(#"{"type":"resize","width":1280,"height":720}"#) == .resize(.init(width: 1280, height: 720)))
        #expect(Command.parse(#"{"type":"resize","width":1280.0,"height":720}"#) == .resize(.init(width: 1280, height: 720)))
    }

    @Test func unknownFieldsAreIgnored() {
        #expect(Command.parse(#"{"type":"keyframe","reason":"new viewer"}"#) == .keyframe)
        #expect(Command.parse(#"{"width":2,"type":"resize","height":2,"extra":3}"#) == .resize(.init(width: 2, height: 2)))
    }

    @Test func resizeScale() {
        #expect(Command.parse(#"{"type":"resize","width":2,"height":2,"scale":3}"#) == .resize(.init(width: 2, height: 2), scale: 3))
        #expect(Command.parse(#"{"type":"resize","width":2,"height":2,"scale":1.5}"#) == .resize(.init(width: 2, height: 2), scale: 1.5))
        // A scale that isn't one is no scale; the resize still counts.
        for bad in [#""2""#, "true", "0", "0.5", "9", "null"] {
            #expect(Command.parse(#"{"type":"resize","width":2,"height":2,"scale":"# + bad + "}") == .resize(.init(width: 2, height: 2)), "\(bad)")
        }
    }

    @Test func whatIsIgnored() {
        #expect(Command.parse(#"{"type":"dance"}"#) == nil)
        #expect(Command.parse(#"{"kind":"stop"}"#) == nil)
        #expect(Command.parse("stop") == nil)
        #expect(Command.parse("") == nil)
        #expect(Command.parse(#"["stop"]"#) == nil)
        #expect(Command.parse(#"{"type":"resize","width":1280}"#) == nil)
        #expect(Command.parse(#"{"type":"resize","width":-1,"height":720}"#) == nil)
        #expect(Command.parse(#"{"type":"resize","width":12.5,"height":720}"#) == nil)
        #expect(Command.parse(#"{"type":"resize","width":"1280","height":720}"#) == nil)
        #expect(Command.parse(#"{"type":"resize","width":true,"height":720}"#) == nil)
    }
}
