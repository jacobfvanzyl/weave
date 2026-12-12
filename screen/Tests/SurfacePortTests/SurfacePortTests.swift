import Foundation
import IOSurface
import SurfacePort
import Testing

/// The Mach messages of the local path, within one process: a service checked in, a subscriber,
/// a surface across, and what a full or departed subscriber answers.
@Suite struct SurfacePortTests {
    static func surface(width: Int = 64, height: Int = 32) -> IOSurfaceRef? {
        IOSurfaceCreate([
            kIOSurfaceWidth: width, kIOSurfaceHeight: height, kIOSurfaceBytesPerElement: 4,
            kIOSurfacePixelFormat: 0x4247_5241, // 'BGRA'
        ] as CFDictionary)
    }

    @Test func aSurfaceCrosses() throws {
        let name = "com.veezee.weave.screen.surfaces.test.\(getpid()).\(UInt32.random(in: 0...UInt32.max))"
        var service: mach_port_t = 0
        #expect(wsp_check_in(name, &service) == KERN_SUCCESS)
        defer { wsp_destroy(service) }
        var receive: mach_port_t = 0
        #expect(wsp_subscribe(name, &receive) == KERN_SUCCESS)
        var subscriber: mach_port_t = 0
        #expect(wsp_next_subscriber(service, &subscriber) == KERN_SUCCESS)

        let sent = try #require(Self.surface())
        IOSurfaceLock(sent, [], nil)
        IOSurfaceGetBaseAddress(sent).storeBytes(of: UInt32(0xC0FFEE), as: UInt32.self)
        IOSurfaceUnlock(sent, [], nil)
        #expect(wsp_send_surface(subscriber, sent, 7, 1234) == KERN_SUCCESS)

        var got: Unmanaged<IOSurfaceRef>?
        var sequence: UInt64 = 0
        var captured: UInt64 = 0
        #expect(wsp_next_surface(receive, 1000, &got, &sequence, &captured) == KERN_SUCCESS)
        let received = try #require(got?.takeRetainedValue())
        #expect(IOSurfaceGetID(received) == IOSurfaceGetID(sent))
        #expect(IOSurfaceGetWidth(received) == 64)
        #expect(sequence == 7)
        #expect(captured == 1234)
        IOSurfaceLock(received, .readOnly, nil)
        #expect(IOSurfaceGetBaseAddress(received).load(as: UInt32.self) == 0xC0FFEE)
        IOSurfaceUnlock(received, .readOnly, nil)

        // A subscriber that reads nothing misses frames once its queue is full; none waits.
        let more = try #require(Self.surface())
        var missed = 0
        for n in 0..<10 where wsp_send_surface(subscriber, more, UInt64(n), 0) == MACH_SEND_TIMED_OUT { missed += 1 }
        #expect(missed > 0)

        // One that let go of its port is gone.
        wsp_destroy(receive)
        #expect(wsp_send_surface(subscriber, more, 99, 0) == MACH_SEND_INVALID_DEST)
        wsp_release(subscriber)
    }

    @Test func nobodyByThatName() {
        var receive: mach_port_t = 0
        #expect(wsp_subscribe("com.veezee.weave.screen.surfaces.nobody.\(UInt32.random(in: 0...UInt32.max))", &receive) != KERN_SUCCESS)
    }
}
