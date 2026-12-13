import Foundation

/// Frames and queued writes retain their original permission. Revocation is
/// permanent, even if the system later unlocks or a new viewer asks to encode.
final class DeliveryPermit: @unchecked Sendable {
    private let lock = NSLock()
    private let check: @Sendable () -> Bool
    private let display: DisplayPause?
    private var revoked = false
    private var paused = false

    init(display: DisplayPause? = nil, check: @escaping @Sendable () -> Bool = { true }) {
        self.display = display
        self.check = check
    }

    func allows() -> Bool {
        whileAllowed {}
    }

    /// Keep revocation and a display change from overtaking a checked
    /// handoff. Only for immediate, nonblocking sends under the permit.
    func whileAllowed(_ send: () -> Void) -> Bool {
        if let display { return display.whileStable { checkPermission(send) } }
        return checkPermission(send)
    }

    /// Dropping a frame during a sibling's resize is fine. Dropping the
    /// only opportunity to start or restart the stream would leave it blank.
    /// Never wait on an encoder, input, or frame delivery queue.
    func whenStable() async -> Bool {
        guard let display else { return allows() }
        while !Task.isCancelled, !invalidated {
            if let allowed = display.checkIfStable({ checkPermission {} }) { return allowed }
            try? await Task.sleep(for: .milliseconds(20))
        }
        return false
    }

    private func checkPermission(_ send: () -> Void) -> Bool {
        lock.withLock {
            guard !paused else { return false }
            if !revoked && !check() { revoked = true }
            guard !revoked else { return false }
            send()
            return true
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
