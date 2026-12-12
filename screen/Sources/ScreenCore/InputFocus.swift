import Foundation

/// A stream's explicit control grant. An event waiting in a poster's queue
/// belongs to exactly one grant. Blurring or switching devices invalidates
/// those waiting events immediately, including a text paste in progress.
public final class InputFocus: @unchecked Sendable {
    public struct Grant: Sendable, Equatable {
        fileprivate var number: UInt64
    }

    public init() {}

    private let lock = NSLock()
    private var number: UInt64 = 0
    private var active = false
    private var closed = false

    @discardableResult
    public func set(_ focused: Bool) -> Grant? {
        lock.withLock {
            guard !closed else { return nil }
            if active != focused {
                number &+= 1
                active = focused
            }
            return active ? Grant(number: number) : nil
        }
    }

    public var grant: Grant? {
        lock.withLock { active && !closed ? Grant(number: number) : nil }
    }

    public func close() {
        lock.withLock { closed = true }
    }
}
