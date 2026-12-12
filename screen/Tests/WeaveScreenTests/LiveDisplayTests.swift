import AppKit
import CoreGraphics
import Foundation
import ScreenCore
import Testing
@testable import WeaveScreen

/// Developer check for a consenting, isolated login. Deliberately disabled in
/// all ordinary verification, including the offscreen codec and selector tests.
/// Creates a real, temporary virtual monitor. It never starts ScreenCaptureKit,
/// reads a window list, touches Accessibility or posts mouse/keyboard events.
@Suite struct LiveDisplayTests {
    private static let enabled =
        ProcessInfo.processInfo.environment["WEAVE_SCREEN_TEST_LIVE_DISPLAY"] == "create-one-disposable-display"
        && ProcessInfo.processInfo.environment["WEAVE_SCREEN_NO_VIRTUAL_DISPLAY"] != "1"

    @Test(.enabled(if: enabled))
    @MainActor func liveDedicatedDisplayLifecycle() async throws {
        try #require(Self.enabled)
        try #require(!Stage.isLocked())
        try #require(VirtualDisplay.unavailable() == nil)
        let app = NSApplication.shared
        app.setActivationPolicy(.prohibited)
        let before = Stage.onlineDisplays()
        let main = CGMainDisplayID()
        try #require(before.contains(main) && CGDisplayIsActive(main) != 0)
        // Keep the test identity separate from a real desktop and window stages.
        let product: UInt32 = 0x5453
        let occupied = before.contains { CGDisplayVendorNumber($0) == Stage.vendorID && CGDisplayModelNumber($0) == product }
        try #require(!occupied)
        let points = DesktopLayout.points(box: .init(width: 1024, height: 768), scale: 1)
        let display = try VirtualDisplay(name: "Weave disposable display test",
                                         points: (points.width, points.height), scale: 1, refreshHz: 60,
                                         maxPixels: (points.width, points.height),
                                         vendorID: Stage.vendorID, productID: product, serialNum: 1)
        defer { display.destroy() }
        let identity = display.identity
        try #require(identity.isNew(among: before))
        let ready = await settle(app) { identity.permitsCapture && display.hasRequestedMode }
        try #require(ready)
        let safelyPlaced = await display.placeAtCorner()
        try #require(safelyPlaced && identity.permitsDesktop)
        #expect(CGMainDisplayID() == main)
        #expect(Set(before).isSubset(of: Stage.onlineDisplays()))
        #expect(display.bounds.size == CGSize(width: points.width, height: points.height))

        display.destroy()
        let removed = await settle(app) { !Stage.onlineDisplays().contains(identity.id) }
        #expect(removed && !display.isAlive)
        #expect(CGMainDisplayID() == main)
        #expect(Set(before) == Set(Stage.onlineDisplays()))
    }

    /// An XCTest process lacks the helper's normal AppKit run loop. Drain
    /// only this process's AppKit notifications while waiting for the system.
    @MainActor private func settle(_ app: NSApplication, until done: () -> Bool) async -> Bool {
        let deadline = Date().addingTimeInterval(4)
        while !Task.isCancelled, Date() < deadline {
            if done() { return true }
            if let event = app.nextEvent(matching: .appKitDefined, until: Date(), inMode: .default, dequeue: true) {
                app.sendEvent(event)
            }
            try? await Task.sleep(for: .milliseconds(20))
        }
        return done()
    }
}
