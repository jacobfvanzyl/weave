import Foundation
import Testing
@testable import ScreenCore

@Suite struct ApplicationCommandTests {
    let id = "34d25d7a-270b-4cfc-9c40-42dccd183f9c"

    @Test func onlyViewerAndTemporaryIdentifier() {
        #expect(ServeCommand.parse(#"{"type":"applications","capture":4,"viewer":18446744073709551615}"#)
            == .capture(4, .applications(viewer: .max)))
        #expect(ServeCommand.parse(#"{"type":"openApplication","capture":4,"viewer":7,"id":"\#(id)"}"#)
            == .capture(4, .openApplication(viewer: 7, id: id)))
        #expect(ServeCommand.parse(#"{"type":"forgetApplications","capture":4,"viewer":7}"#)
            == .capture(4, .forgetApplications(viewer: 7)))
        for viewer in ["0", "-1", "1.1", "true", #""5""#, "18446744073709551616", "null"] {
            #expect(Command.parse(#"{"type":"applications","viewer":\#(viewer)}"#) == nil)
        }
        for invalid in [id.uppercased(), id.replacingOccurrences(of: "-4cfc", with: "-3cfc"),
                        id.replacingOccurrences(of: "-9c40", with: "-dc40"), "../Sample.app", "org.sample.App", ""] {
            #expect(Command.parse(#"{"type":"openApplication","viewer":1,"id":"\#(invalid)"}"#) == nil)
        }
        for field in ["path", "url", "arguments", "bundleId", "name"] {
            #expect(Command.parse(#"{"type":"openApplication","viewer":1,"id":"\#(id)","\#(field)":"extra"}"#) == nil)
        }
    }

    @Test func desktopCapabilityAndPrivateReplies() {
        func json(_ event: Wire.Event) -> String { String(decoding: Wire.eventJSON(event), as: UTF8.self) }
        #expect(json(.desktop(windows: [], canOpenApps: true, generation: 3))
            == #"{"canOpenApps":true,"generation":3,"type":"desktop","windows":[]}"#)
        let app = Wire.Application(id: id, name: "Sample", bundleId: "org.sample.App")
        #expect(json(.applications(viewer: 5, items: [app]))
            == #"{"items":[{"bundleId":"org.sample.App","id":"\#(id)","name":"Sample"}],"type":"applications","viewer":5}"#)
        #expect(json(.applicationOpened(viewer: 8, id: id, error: "Choose a window."))
            == #"{"error":"Choose a window.","id":"\#(id)","type":"applicationOpened","viewer":8}"#)
    }
}
