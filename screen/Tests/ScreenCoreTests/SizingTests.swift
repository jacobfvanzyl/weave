import Testing
@testable import ScreenCore

@Suite struct SizingTests {
    @Test func noBoxIsTheWindowsPixels() {
        #expect(Sizing.outputSize(pointsWidth: 640, pointsHeight: 432, scale: 2, box: nil) == PixelSize(width: 1280, height: 864))
    }

    @Test func fitsInsideTheBoxKeepingAspect() {
        // 1280x864 into 640x640: width bounds it, 640x432.
        #expect(Sizing.outputSize(pointsWidth: 640, pointsHeight: 432, scale: 2, box: .init(width: 640, height: 640))
            == PixelSize(width: 640, height: 432))
        // into 1000x300: height bounds it, 300/864 of 1280 = 444.4 -> 444.
        #expect(Sizing.outputSize(pointsWidth: 640, pointsHeight: 432, scale: 2, box: .init(width: 1000, height: 300))
            == PixelSize(width: 444, height: 300))
    }

    @Test func neverScalesUp() {
        #expect(Sizing.outputSize(pointsWidth: 640, pointsHeight: 432, scale: 1, box: .init(width: 4000, height: 4000))
            == PixelSize(width: 640, height: 432))
    }

    @Test func sidesAreEven() {
        #expect(Sizing.outputSize(pointsWidth: 641, pointsHeight: 433, scale: 1, box: nil) == PixelSize(width: 640, height: 432))
        // 1135x759 at 2x is 2270x1518, both even already.
        #expect(Sizing.outputSize(pointsWidth: 1135, pointsHeight: 759, scale: 2, box: nil) == PixelSize(width: 2270, height: 1518))
    }

    @Test func anExactFitIsNotLostToRounding() {
        #expect(Sizing.outputSize(pointsWidth: 720, pointsHeight: 1440, scale: 2, box: .init(width: 0, height: 1440))
            == PixelSize(width: 720, height: 1440))
    }

    @Test func oneSidedBox() {
        #expect(Sizing.outputSize(pointsWidth: 1000, pointsHeight: 500, scale: 2, box: .init(width: 1000, height: 0))
            == PixelSize(width: 1000, height: 500))
        #expect(Sizing.outputSize(pointsWidth: 1000, pointsHeight: 500, scale: 2, box: .init(width: 0, height: 250))
            == PixelSize(width: 500, height: 250))
    }

    @Test func tinyWindowsStillHaveAPicture() {
        #expect(Sizing.outputSize(pointsWidth: 1, pointsHeight: 1, scale: 1, box: nil) == PixelSize(width: 2, height: 2))
    }

    @Test func defaultBitrate() {
        // 1280x864 at 60 fps: 66.4 Mpx/s.
        #expect(Sizing.defaultBitrate(size: .init(width: 1280, height: 864), fps: 60, codec: .hevc) == 3_981_312)
        #expect(Sizing.defaultBitrate(size: .init(width: 1280, height: 864), fps: 60, codec: .h264) == 5_971_968)
        #expect(Sizing.defaultBitrate(size: .init(width: 320, height: 200), fps: 30, codec: .hevc) == 1_000_000)
        #expect(Sizing.defaultBitrate(size: .init(width: 6016, height: 3384), fps: 120, codec: .hevc) == 40_000_000)
    }
}
