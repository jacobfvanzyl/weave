import Foundation

/// A resize invalidates all prior input and all prior pictures. The Host
/// supplies the generation it wants echoed. The local serial also distinguishes
/// two requests with an omitted, repeated or wrapped generation.
public final class DesktopReadiness: @unchecked Sendable {
    public struct Stamp: Equatable, Sendable {
        fileprivate var serial: UInt64 = 0
        public fileprivate(set) var generation: UInt32 = 0
    }

    private let lock = NSLock()
    private var stamp = Stamp()
    private var presented = false
    public let control = InputFocus()

    public init() {}

    public var current: Stamp { lock.withLock { stamp } }
    public var ready: Stamp? { lock.withLock { presented ? stamp : nil } }

    public func resize(generation: UInt32) -> Stamp {
        lock.withLock {
            control.set(false)
            presented = false
            stamp.serial &+= 1
            stamp.generation = generation
            return stamp
        }
    }

    /// Exactly the first fresh picture after each resize unlocks the option
    /// to request control. It never re-grants a prior viewer's focus.
    public func present(_ picture: Stamp) -> Bool {
        lock.withLock {
            guard stamp == picture, !presented else { return false }
            presented = true
            return true
        }
    }

    public func focus(_ on: Bool) {
        lock.withLock { _ = control.set(on && presented) }
    }
}
