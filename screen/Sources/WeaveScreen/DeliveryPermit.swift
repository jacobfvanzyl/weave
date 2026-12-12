import Foundation

/// Frames and queued writes retain their original permission. Revocation is
/// permanent, even if the system later unlocks or a new viewer asks to encode.
final class DeliveryPermit: @unchecked Sendable {
    private let lock = NSLock()
    private let check: @Sendable () -> Bool
    private var revoked = false

    init(check: @escaping @Sendable () -> Bool = { true }) {
        self.check = check
    }

    func allows() -> Bool {
        lock.withLock {
            if !revoked && !check() { revoked = true }
            return !revoked
        }
    }

    func revoke() {
        lock.withLock { revoked = true }
    }
}
