import CoreGraphics
import ScreenCore
import Testing
@testable import WeaveScreen

struct DisplayModeTests {
    private let size = VirtualLayout.Size(width: 800, height: 600)
    private let points = CGSize(width: 800, height: 600)
    private let pixels = CGSize(width: 1600, height: 1200)

    @Test func aMissingModeNeedsIndependentEvidenceForBothDimensionsAndScale() {
        func matches(_ bounds: CGSize, _ frame: CGSize, _ backing: CGSize) -> Bool {
            VirtualDisplay.matchesMode(requested: size, scale: 2, bounds: bounds, reported: nil) {
                (frame, backing)
            }
        }
        #expect(matches(points, points, pixels))
        #expect(!matches(.zero, points, pixels))
        #expect(!matches(points, .init(width: 800, height: 599), pixels))
        #expect(!matches(points, points, points))
        #expect(!matches(points, points, .init(width: 1599, height: 1200)))
        #expect(!VirtualDisplay.matchesMode(requested: size, scale: 2, bounds: points, reported: nil) { nil })
        #expect(VirtualDisplay.matchesMode(requested: size, scale: 1, bounds: points, reported: nil) { (points, points) })
        #expect(!VirtualDisplay.matchesMode(requested: size, scale: 3, bounds: points, reported: nil) { (points, pixels) })
    }

    @Test func aReportedModeAlwaysWinsOverAppKit() {
        var consulted = false
        func matches(_ backing: VirtualLayout.Size) -> Bool {
            VirtualDisplay.matchesMode(requested: size, scale: 2, bounds: points, reported: (size, backing)) {
                consulted = true
                return (points, pixels)
            }
        }
        #expect(matches(.init(width: 1600, height: 1200)))
        #expect(!matches(size))
        #expect(!consulted)
    }
}
