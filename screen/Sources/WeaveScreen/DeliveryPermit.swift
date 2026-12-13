import Foundation

/// Frames and queued writes retain their original permission. Revocation is
/// permanent, even if the system later unlocks or a new viewer asks to encode.
final class DeliveryPermit: @unchecked Sendable {
    private let lock = NSLock()
    private let check: @Sendable () -> Bool
    private var revoked = false
    private var paused = false

    init(check: @escaping @Sendable () -> Bool = { true }) {
        self.check = check
    }

    func allows() -> Bool {
        lock.withLock {
            guard !paused else { return false }
            if !revoked && !check() { revoked = true }
            return !revoked
        }
    }

    /// A display being moved between two verified modes must produce
    /// neither pictures nor input. Resume never undoes revocation.
    var invalidated: Bool { lock.withLock { revoked } }
    func pause() { lock.withLock { paused = true } }
    func resume() { lock.withLock { paused = false } }

    func revoke() {
        lock.withLock { revoked = true }
    }
}
