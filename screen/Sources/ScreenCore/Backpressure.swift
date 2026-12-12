import Foundation

/// When stdout can't keep up, frames are dropped before they are queued: "that queue is latency"
/// (Sill, `Sources/SillHost/StreamServer.swift`, `broadcast`). The rule, as Sill's at home has it:
///
/// - at most `limit` video frames wait to be written; a frame that finds them all taken is dropped;
/// - after a drop, delta frames are dropped too (the decoder would have a hole in its references)
///   until a keyframe is queued;
/// - the keyframe is asked for once the queue has drained, so it isn't dropped behind the backlog
///   that caused the drop.
///
/// FORMAT and EVENT frames are never dropped; they are few and small.
///
/// The writer keeps this under its lock; it does no I/O itself.
public struct Backpressure: Sendable {
    public let limit: Int
    public private(set) var queuedVideo = 0
    /// A frame was dropped and no keyframe has been queued since.
    public private(set) var needsKeyframe = false
    /// The keyframe has been asked for since the last drop.
    public private(set) var keyframeAsked = false

    public init(limit: Int = 2) { self.limit = limit }

    public enum Verdict: Equatable, Sendable {
        case enqueue
        case drop
    }

    public mutating func offer(keyframe: Bool) -> Verdict {
        if queuedVideo >= limit {
            needsKeyframe = true
            keyframeAsked = false
            return .drop
        }
        if needsKeyframe, !keyframe { return .drop }
        queuedVideo += 1
        if keyframe {
            needsKeyframe = false
            keyframeAsked = false
        }
        return .enqueue
    }

    /// A queued video frame was written. True when the encoder should be asked for a keyframe now.
    public mutating func wrote() -> Bool {
        queuedVideo = max(0, queuedVideo - 1)
        guard queuedVideo == 0, needsKeyframe, !keyframeAsked else { return false }
        keyframeAsked = true
        return true
    }
}
