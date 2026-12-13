import CoreGraphics
import Foundation

/// A frame must finish its checks before an owned display change begins.
/// A paused check forwards nothing and doesn't cancel an otherwise live view.
final class DisplayPause: @unchecked Sendable {
    private let lock = NSLock()
    private var paused = false
    private var resume: (@Sendable () -> Void)?

    var active: Bool { lock.withLock { paused } }
    func begin() { lock.withLock { paused = true } }
    func end() {
        let notify = lock.withLock { paused = false; return resume }
        notify?()
    }

    /// A stage has one current capture. A new viewer replaces its stopped
    /// predecessor. The callback holds only a weak reference to that capture.
    func onResume(_ action: @escaping @Sendable () -> Void) {
        lock.withLock { resume = action }
    }

    /// Nil means that only an arrangement change prevented the check.
    func checkIfStable(_ action: () -> Bool) -> Bool? {
        lock.withLock { paused ? nil : action() }
    }

    func whileStable(_ action: () -> Bool) -> Bool {
        checkIfStable(action) == true
    }
}

@MainActor protocol KeptPlacement: AnyObject {
    var displayPause: DisplayPause { get }
    func recheckPlacement() async
}

/// Adding or removing a virtual display can reset another display to its
/// first mode on macOS. Serialize our changes and restore only our own live
/// App windows. The window undergoing its own resize has already stopped its
/// stream. The others keep theirs but cannot send pictures or accept input.
@MainActor
final class WindowArrangement {
    static let shared = WindowArrangement()

    private var members: [ObjectIdentifier: any KeptPlacement] = [:]
    private var changing = false
    private var waiting: [CheckedContinuation<Void, Never>] = []

    func register(_ window: any KeptPlacement) {
        members[ObjectIdentifier(window)] = window
    }

    func forget(_ window: any KeptPlacement) {
        members.removeValue(forKey: ObjectIdentifier(window))
    }

    func change<T>(except owner: (any KeptPlacement)? = nil,
                   _ body: @MainActor () async throws -> T) async rethrows -> T {
        if changing {
            await withCheckedContinuation { waiting.append($0) }
        }
        changing = true
        defer {
            if waiting.isEmpty { changing = false }
            else { waiting.removeFirst().resume() }
        }

        let others = members.values.filter { $0 !== owner }
        for window in others { window.displayPause.begin() }
        defer { for window in others { window.displayPause.end() } }
        do {
            let result = try await body()
            await settle(others)
            return result
        } catch {
            await settle(others)
            throw error
        }
    }

    /// Cancelling the operation that changed the arrangement doesn't cancel
    /// the work of putting the other windows back. Each retains its own permit.
    private func settle(_ windows: [any KeptPlacement]) async {
        guard !windows.isEmpty else { return }
        await Task { @MainActor in
            for window in windows { await window.recheckPlacement() }
        }.value
    }

    /// WindowServer posts removal after the virtual object is destroyed.
    /// Keep other views paused until that removal has had a chance to land.
    func removed(_ id: CGDirectDisplayID) async {
        guard id != 0, !members.isEmpty else { return }
        await Task { @MainActor in
            let deadline = ContinuousClock.now + .seconds(1)
            while CGDisplayIsOnline(id) != 0 && .now < deadline {
                try? await Task.sleep(for: .milliseconds(20))
            }
        }.value
    }
}
