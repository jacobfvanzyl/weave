import Foundation
import Testing
@testable import ScreenCore

@Suite struct WireTests {
    @Test func frameIsKindLengthPayload() {
        let frame = Wire.frame(.event, payload: Data([0xAA, 0xBB, 0xCC]))
        #expect([UInt8](frame) == [0x03, 0, 0, 0, 3, 0xAA, 0xBB, 0xCC])
    }

    @Test func videoFrameLayout() {
        let unit = Data([0, 0, 0, 2, 0x26, 0x01])
        let frame = Wire.videoFrame(keyframe: true, timestampMicros: 0x0102_0304_0506_0708, accessUnit: unit)
        #expect([UInt8](frame) == [
            0x02, 0, 0, 0, 15,                                // kind, length = 9 + 6
            0x01,                                             // keyframe
            0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08,   // timestamp
            0, 0, 0, 2, 0x26, 0x01,                           // the access unit as it was
        ])
        let delta = Wire.videoFrame(keyframe: false, timestampMicros: 1, accessUnit: unit)
        #expect([UInt8](delta)[5] == 0)
    }

    @Test func headerReservesRoomForTheUnit() {
        let header = Wire.videoFrameHeader(keyframe: false, timestampMicros: 7, accessUnitLength: 1000)
        #expect(header.count == 14)
        #expect([UInt8](header)[1...4] == [0, 0, 0x03, 0xF1])   // 1009
    }

    @Test func parseRoundTrip() throws {
        var stream = Data()
        stream.append(Wire.formatFrame(.init(codec: "hvc1.1.6.L120.B0", width: 1280, height: 864, description: "AQE=")))
        stream.append(Wire.videoFrame(keyframe: true, timestampMicros: 42, accessUnit: Data([0, 0, 0, 1, 9])))
        stream.append(Wire.eventFrame(.closed))
        stream.append(Wire.frame(.init(rawValue: 0x03)!, payload: Data()))
        let frames = try Wire.parse(stream)
        #expect(frames.map(\.kind) == [1, 2, 3, 3])
        let format = try JSONDecoder().decode(Wire.Format.self, from: frames[0].payload)
        #expect(format == .init(codec: "hvc1.1.6.L120.B0", width: 1280, height: 864, description: "AQE="))
        let video = try Wire.parseVideo(frames[1].payload)
        #expect(video == .init(keyframe: true, timestampMicros: 42, accessUnit: Data([0, 0, 0, 1, 9])))
    }

    @Test func parseRejectsATruncatedFrame() {
        var stream = Wire.eventFrame(.closed)
        stream.append(Wire.videoFrame(keyframe: true, timestampMicros: 1, accessUnit: Data([1, 2, 3])).dropLast())
        #expect(throws: Wire.ParseError.truncated(offset: Wire.eventFrame(.closed).count)) { try Wire.parse(stream) }
    }

    @Test func unknownKindsAreReturned() throws {
        var stream = Data([0x7F, 0, 0, 0, 1, 0xFF])
        stream.append(Wire.eventFrame(.closed))
        #expect(try Wire.parse(stream).map(\.kind) == [0x7F, 3])
    }

    @Test func formatJSON() throws {
        let data = Wire.json(Wire.Format(codec: "avc1.640028", width: 2, height: 4, description: "a/b+"))
        #expect(String(decoding: data, as: UTF8.self) == #"{"codec":"avc1.640028","description":"a/b+","height":4,"width":2}"#)
    }

    @Test func eventJSON() throws {
        func object(_ event: Wire.Event) throws -> NSDictionary {
            try #require(try JSONSerialization.jsonObject(with: Wire.eventJSON(event)) as? NSDictionary)
        }
        #expect(try object(.closed) == ["type": "closed"])
        #expect(try object(.error(message: "no")) == ["type": "error", "message": "no"])
        #expect(try object(.window(title: "T", width: 640, height: 432.5, scale: 2))
            == ["type": "window", "title": "T", "width": 640, "height": 432.5, "scale": 2])
    }

    @Test func nalUnits() {
        #expect(Wire.nalUnits(Data([0, 0, 0, 2, 0xA, 0xB, 0, 0, 0, 1, 0xC])) == [Data([0xA, 0xB]), Data([0xC])])
        #expect(Wire.nalUnits(Data([0, 0, 0, 3, 0xA, 0xB])) == nil)   // runs past the end
        #expect(Wire.nalUnits(Data([0, 0, 0, 1, 0xA, 0])) == nil)     // a stray byte
        #expect(Wire.nalUnits(Data()) == nil)
    }

    @Test func displayEvents() throws {
        let on = Wire.eventJSON(.display(.on(id: 7, pixels: .init(width: 2400, height: 1660), scale: 2,
                                                window: .init(width: 1200, height: 800), fitted: true)))
        #expect(String(decoding: on, as: UTF8.self)
            == #"{"fitted":true,"height":1660,"id":7,"scale":2,"type":"display","virtual":true,"width":2400,"windowHeight":800,"windowWidth":1200}"#)
        let off = Wire.eventJSON(.display(.off("no Accessibility")))
        #expect(String(decoding: off, as: UTF8.self) == #"{"reason":"no Accessibility","type":"display","virtual":false}"#)
    }
}
