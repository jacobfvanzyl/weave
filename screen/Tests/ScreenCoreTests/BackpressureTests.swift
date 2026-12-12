import Testing
@testable import ScreenCore

@Suite struct BackpressureTests {
    @Test func aKeepingUpReaderLosesNothing() {
        var gate = Backpressure(limit: 2)
        for i in 0..<100 {
            #expect(gate.offer(keyframe: i == 0) == .enqueue)
            #expect(gate.wrote() == false)
        }
    }

    @Test func dropsWhenFullThenOnlyAKeyframeAfterTheDrain() {
        var gate = Backpressure(limit: 2)
        #expect(gate.offer(keyframe: true) == .enqueue)
        #expect(gate.offer(keyframe: false) == .enqueue)
        #expect(gate.offer(keyframe: false) == .drop)          // full
        #expect(gate.needsKeyframe)
        #expect(gate.wrote() == false)                          // one still queued
        #expect(gate.offer(keyframe: false) == .drop)          // room now, but a delta can't follow a hole
        #expect(gate.wrote() == true)                           // drained: ask for the keyframe, once
        #expect(gate.offer(keyframe: false) == .drop)
        #expect(gate.wrote() == false)
        #expect(gate.offer(keyframe: true) == .enqueue)
        #expect(!gate.needsKeyframe)
        #expect(gate.offer(keyframe: false) == .enqueue)
    }

    @Test func aDroppedKeyframeIsAskedForAgain() {
        var gate = Backpressure(limit: 1)
        #expect(gate.offer(keyframe: true) == .enqueue)
        #expect(gate.offer(keyframe: false) == .drop)
        #expect(gate.wrote() == true)
        #expect(gate.offer(keyframe: true) == .enqueue)
        #expect(gate.offer(keyframe: true) == .drop)           // the queue is full again
        #expect(gate.wrote() == true)                           // and the keyframe is asked for again
    }
}
