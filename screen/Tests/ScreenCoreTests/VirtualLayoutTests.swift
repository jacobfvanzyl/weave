import CoreGraphics
import Testing
@testable import ScreenCore

@Suite struct VirtualLayoutTests {
    typealias Size = VirtualLayout.Size

    @Test func onlyAnAnchoredFirstMoveCanMeasureAnOversizedMinimum() {
        let display = CGRect(x: 1440, y: 900, width: 800, height: 600)
        let target = CGRect(x: 1440, y: 930, width: 800, height: 570)
        for minimum in [CGSize(width: 1000, height: 570), CGSize(width: 800, height: 940)] {
            let window = CGRect(origin: target.origin, size: minimum)
            #expect(VirtualLayout.landed(window, target: target, display: display, measuring: true))
            #expect(!VirtualLayout.landed(window, target: target, display: display, measuring: false))
            #expect(!VirtualLayout.landed(window.offsetBy(dx: -80, dy: 0), target: target, display: display, measuring: true))
            #expect(!VirtualLayout.landed(window.offsetBy(dx: -1440, dy: -900), target: target, display: display, measuring: true))
            let plan = VirtualLayout.plan(box: .init(width: 1600, height: 1140), scale: 2, menuBar: 30,
                                          windowAtLeast: Size(width: Int(minimum.width), height: Int(minimum.height)))
            let larger = CGRect(x: 1440, y: 900, width: plan.display.width, height: plan.display.height)
            #expect(VirtualLayout.landed(window, target: window, display: larger, measuring: false))
        }
        #expect(!VirtualLayout.landed(.infinite, target: target, display: display, measuring: true))
        #expect(!VirtualLayout.landed(.zero, target: target, display: display, measuring: true))
    }

    @Test func scaleFollowsTheBlock() {
        #expect(VirtualLayout.displayScale(nil) == 2)
        #expect(VirtualLayout.displayScale(1) == 1)
        #expect(VirtualLayout.displayScale(1.49) == 1)
        #expect(VirtualLayout.displayScale(1.5) == 2)
        #expect(VirtualLayout.displayScale(2) == 2)
        #expect(VirtualLayout.displayScale(3) == 2)
        #expect(VirtualLayout.displayScale(.nan) == 2)
    }

    @Test func aTwiceBlockGetsHalfThePoints() {
        let plan = VirtualLayout.plan(box: PixelSize(width: 2400, height: 1600), scale: 2, menuBar: 30)
        #expect(plan.window == Size(width: 1200, height: 800))
        #expect(plan.display == Size(width: 1200, height: 830))
        #expect(plan.displayPixels == Size(width: 2400, height: 1660))
        #expect(plan.windowPixels == Size(width: 2400, height: 1600))
        #expect(!plan.limited)
    }

    @Test func atOnceThePixelsArePoints() {
        let plan = VirtualLayout.plan(box: PixelSize(width: 1280, height: 720), scale: 1, menuBar: 24)
        #expect(plan.window == Size(width: 1280, height: 720))
        #expect(plan.display == Size(width: 1280, height: 744))
        #expect(plan.windowPixels == Size(width: 1280, height: 720))
    }

    @Test func oddSidesLoseTheirLastPixel() {
        // The box is even already (the capture rounds it); at 2x an odd number of points is fine.
        let plan = VirtualLayout.plan(box: PixelSize(width: 1282, height: 1001), scale: 2, menuBar: 30)
        #expect(plan.window == Size(width: 641, height: 500))
        #expect(plan.windowPixels == Size(width: 1282, height: 1000))
    }

    @Test func aSmallBlockGetsTheSmallestDisplay() {
        // 800x600 points is the least macOS uses for a desktop; the window is the Block's size.
        let plan = VirtualLayout.plan(box: PixelSize(width: 600, height: 400), scale: 2, menuBar: 30)
        #expect(plan.window == Size(width: 300, height: 200))
        #expect(plan.display == Size(width: 800, height: 600))
        #expect(!plan.limited)
        let tiny = VirtualLayout.plan(box: PixelSize(width: 2, height: 2), scale: 2, menuBar: 30)
        #expect(tiny.window == Size(width: VirtualLayout.minWindowPoints, height: VirtualLayout.minWindowPoints))
    }

    @Test func aHugeBlockIsHeld() {
        let plan = VirtualLayout.plan(box: PixelSize(width: 16_384, height: 16_384), scale: 2, menuBar: 30)
        #expect(plan.display.width * 2 <= VirtualLayout.maxDisplayPixels)
        #expect(plan.display.height * 2 <= VirtualLayout.maxDisplayPixels)
        #expect(plan.window == Size(width: 4096, height: 4096 - 30))
        #expect(plan.limited)
        let flat = VirtualLayout.plan(box: PixelSize(width: 9000, height: 400), scale: 1, menuBar: 30)
        #expect(flat.window == Size(width: 8192, height: 400))
        #expect(flat.limited)
    }

    @Test func aWindowHeldLargerGrowsTheDisplay() {
        let plan = VirtualLayout.plan(box: PixelSize(width: 1000, height: 700), scale: 2, menuBar: 30,
                                      windowAtLeast: Size(width: 900, height: 600))
        #expect(plan.window == Size(width: 900, height: 600))
        #expect(plan.display == Size(width: 900, height: 630))
        #expect(!plan.limited)
    }

    /// The person's arrangement when this was written: a main display, a laptop's panel to its
    /// left, lower, and an iPad below it.
    let main = CGRect(x: 0, y: 0, width: 2320, height: 1305)
    let laptop = CGRect(x: -1470, y: 349, width: 1470, height: 956)
    let pad = CGRect(x: 593, y: 1305, width: 1135, height: 789)

    @Test func theDisplayTouchesOnlyACorner() throws {
        let displays = [main, laptop, pad]
        let size = CGSize(width: 1200, height: 830)
        let corner = try #require(VirtualLayout.corner(size: size, anchors: displays, obstacles: displays, main: main))
        let rect = CGRect(origin: corner.origin, size: size)
        #expect(VirtualLayout.touchesOnlyAtPoints(rect, displays))
        // A bottom corner, the farthest from the main display's centre: the laptop's bottom left.
        #expect(corner.contact == CGPoint(x: -1470, y: 1305))
        #expect(corner.origin == CGPoint(x: -1470 - 1200, y: 1305))
        // The pointer goes back just inside the laptop's panel.
        #expect(laptop.contains(corner.home))
        #expect(!rect.contains(corner.home))
    }

    @Test func oneDisplay() throws {
        let corner = try #require(VirtualLayout.corner(size: CGSize(width: 800, height: 600), anchors: [main], obstacles: [main], main: main))
        // Bottom corners first; both are as far from the centre; the leftmost wins the tie.
        #expect(corner.contact == CGPoint(x: 0, y: 1305))
        #expect(corner.origin == CGPoint(x: -800, y: 1305))
        #expect(corner.home == CGPoint(x: 2, y: 1303))
    }

    @Test func anotherVirtualDisplayIsAvoided() throws {
        let other = CGRect(x: -800, y: 1305, width: 800, height: 600)
        let corner = try #require(VirtualLayout.corner(size: CGSize(width: 800, height: 600), anchors: [main], obstacles: [main, other], main: main))
        #expect(corner.contact == CGPoint(x: 2320, y: 1305))
        #expect(VirtualLayout.touchesOnlyAtPoints(CGRect(origin: corner.origin, size: CGSize(width: 800, height: 600)), [main, other]))
    }

    @Test func edgesAndOverlaps() {
        let a = CGRect(x: 0, y: 0, width: 100, height: 100)
        #expect(VirtualLayout.touchesOnlyAtPoints(CGRect(x: 100, y: 100, width: 10, height: 10), [a]))
        #expect(!VirtualLayout.touchesOnlyAtPoints(CGRect(x: 100, y: 50, width: 10, height: 10), [a]))
        #expect(!VirtualLayout.touchesOnlyAtPoints(CGRect(x: 50, y: 100, width: 10, height: 10), [a]))
        #expect(!VirtualLayout.touchesOnlyAtPoints(CGRect(x: 90, y: 90, width: 20, height: 20), [a]))
        #expect(VirtualLayout.touchesOnlyAtPoints(CGRect(x: 300, y: 300, width: 10, height: 10), [a]))
    }

    @Test func fraction() {
        let area = CGRect(x: 0, y: 0, width: 100, height: 100)
        #expect(VirtualLayout.fraction(of: CGRect(x: 50, y: 0, width: 100, height: 100), inside: area) == 0.5)
        #expect(VirtualLayout.fraction(of: CGRect(x: 200, y: 0, width: 10, height: 10), inside: area) == 0)
    }
}
