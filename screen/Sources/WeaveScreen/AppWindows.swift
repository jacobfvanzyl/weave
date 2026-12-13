import Foundation
import ScreenCore

/// Only this part of an App Block outlives its viewers. The production
/// implementation owns one Stage. Tests substitute a synthetic display.
@MainActor
protocol AppWindowStage: Sendable {
    var valid: Bool { get }
    nonisolated var displayPause: DisplayPause { get }
    nonisolated func permitsDelivery() -> Bool
    func resize(box: PixelSize, scale: Double?) async -> Stage.Placed?
    func release() async -> Bool
}

struct AppWindowFailure: Error, Equatable {
    let code: Exit
    let message: String

    init(_ code: Exit, _ message: String) {
        self.code = code
        self.message = message
    }

    static let unavailable = Self(.notFound, "This App window is no longer available. Choose a window again.")
    static let busy = Self(.failure, "This window is already in use. Close its other views or release it first.")
    static let cancelled = Self(.failure, "Keeping this window was cancelled.")
}

/// One borrow of a confirmed display. The Host shares one capture across
/// viewers. An immediate reopen may follow stop before teardown has finished.
final class AppWindowView: @unchecked Sendable {
    let key: WindowBinding
    private let stage: any AppWindowStage
    private let lifetime: DeliveryPermit
    private let lock = NSLock()
    private var cancel: (@Sendable () -> Void)?
    private var stopped = false
    private var done = false
    private weak var previous: AppWindowView?
    @MainActor private var resizing: Task<Stage.Placed?, Never>?

    init(_ key: WindowBinding, stage: any AppWindowStage, lifetime: DeliveryPermit, previous: AppWindowView?) {
        self.key = key
        self.stage = stage
        self.lifetime = lifetime
        self.previous = previous
    }

    var displayPause: DisplayPause { stage.displayPause }
    /// Closing an ordinary viewer leaves the assignment available.
    var assignmentEnded: Bool { lifetime.invalidated }
    var stopping: Bool { lock.withLock { stopped } }
    var finished: Bool { lock.withLock { done } }

    func starting(_ task: Task<Void, Never>) {
        let stop = lock.withLock {
            if done || stopped { return true }
            cancel = { task.cancel() }
            return false
        }
        if stop { task.cancel() }
    }

    func stop() {
        let action = lock.withLock {
            stopped = true
            defer { cancel = nil }
            return cancel
        }
        action?()
    }

    func finish() {
        lock.withLock {
            done = true
            stopped = true
            cancel = nil
        }
    }

    /// Unlike an ordinary stop, returning the window supersedes a mode
    /// change already underway. Don't keep trying to position the display.
    @MainActor
    func retire() {
        resizing?.cancel()
        stop()
    }

    /// Never let a new viewer resize underneath a closing one. A stalled
    /// system call can refuse a new capture, but cannot keep a release waiting.
    func ready() async -> Bool {
        let deadline = ContinuousClock.now + .seconds(4)
        while !Task.isCancelled, !stopping, lifetime.allows(), .now < deadline {
            if previous?.finished != false, let allowed = displayPause.checkIfStable(checkMembership) {
                return allowed
            }
            try? await Task.sleep(for: .milliseconds(20))
        }
        return false
    }

    func captureAccess() -> DeliveryPermit {
        DeliveryPermit(display: displayPause) { self.checkMembership() }
    }

    func permitsDelivery() -> Bool { displayPause.whileStable(checkMembership) }

    private func checkMembership() -> Bool {
        guard !stopping, lifetime.allows() else { return false }
        guard stage.permitsDelivery() else { lifetime.revoke(); return false }
        return !stopping && lifetime.allows()
    }

    /// A lost permission or identity observed between two idle checks is
    /// final, even if a later check would succeed.
    func invalidate() {
        if !stopping { lifetime.revoke() }
    }

    /// Releases of held buttons and keys can finish after stop, but only
    /// against the original window while it still belongs to this display.
    func permitsInput() -> Bool { !finished && displayPause.whileStable { stage.permitsDelivery() } }

    @MainActor
    func resize(box: PixelSize, scale: Double?) async -> Stage.Placed? {
        guard !Task.isCancelled, !stopping, lifetime.allows(), resizing == nil else { return nil }
        guard stage.valid else { lifetime.revoke(); return nil }
        // A viewer disconnect must not leave a half-applied mode. Finish
        // an admitted change independently. Release revokes the Stage's
        // lifetime synchronously, including between individual AX writes.
        let change = Task { @MainActor () -> Stage.Placed? in
            guard !Task.isCancelled, !stopping, lifetime.allows() else { return nil }
            return await stage.resize(box: box, scale: scale)
        }
        resizing = change
        let placed = await change.value
        resizing = nil
        guard !Task.isCancelled, !stopping, lifetime.allows() else { return nil }
        guard let placed, stage.valid else { lifetime.revoke(); return nil }
        return placed
    }
}

/// Admission is synchronous on stdin. Reserve the number before waiting for
/// ScreenCaptureKit or AX, and keep it reserved through the last restore.
/// The lock protects only the table and its entries. Display work always
/// happens outside it on the main actor.
final class AppWindows: @unchecked Sendable {
    typealias Answer = Result<Void, AppWindowFailure>
    typealias Work = Task<Answer, Never>
    typealias Prepare = @MainActor @Sendable (
        WindowBinding, DeliveryPermit, @escaping @Sendable () -> Void
    ) async throws -> any AppWindowStage

    private final class Entry: @unchecked Sendable {
        let key: WindowBinding
        let lifetime = DeliveryPermit()
        var setup: Work?
        var stage: (any AppWindowStage)?
        var watch: Task<Void, Never>?
        var cleanup: Work?
        var views: [UInt32: AppWindowView] = [:]

        init(_ key: WindowBinding) { self.key = key }
    }

    static let limit = 8
    private let prepare: Prepare
    private let setupLimit: Duration
    private let lock = NSLock()
    private var entries: [UInt32: Entry] = [:]
    private var ordinary: [UInt32: Set<UInt32>] = [:]
    private var closed = false
    // Never let a delayed keep recreate a released or lost assignment,
    // including after WindowServer has recycled its number in the same app.
    private var used: Set<String> = []

    init(setupLimit: Duration = .seconds(10), prepare: @escaping Prepare = KeptWindow.prepare) {
        self.setupLimit = setupLimit
        self.prepare = prepare
    }

    func keep(_ key: WindowBinding) -> Work {
        lock.withLock {
            guard !closed, ordinary[key.window] == nil else { return Task { .failure(.busy) } }
            if let existing = entries[key.window] {
                guard existing.key == key, existing.cleanup == nil else { return Task { .failure(.busy) } }
                if let pending = existing.setup { return pending }
                return Task { @MainActor in
                    self.confirm(existing) ? .success(()) : .failure(.unavailable)
                }
            }
            guard !used.contains(key.binding) else { return Task { .failure(.unavailable) } }
            guard entries.count < Self.limit, used.count < 65_536 else {
                return Task { .failure(.init(.failure, "This Mac has reached its App window limit.")) }
            }
            let entry = Entry(key)
            entries[key.window] = entry
            used.insert(key.binding)
            let deadline = ContinuousClock.now + setupLimit
            let setup = Task { @MainActor in await self.setUp(entry, by: deadline) }
            entry.setup = setup
            return setup
        }
    }

    @MainActor
    private func setUp(_ entry: Entry, by deadline: ContinuousClock.Instant) async -> Answer {
        // AX is synchronous IPC on the main actor. The limit must be
        // enforceable while one of those calls is waiting on the app.
        let expiry = Task.detached {
            try? await Task.sleep(until: deadline, clock: .continuous)
            guard !Task.isCancelled else { return }
            self.lock.withLock { entry.setup }?.cancel()
        }
        defer { expiry.cancel() }
        do {
            guard !Task.isCancelled, entry.lifetime.allows(), .now < deadline else { throw AppWindowFailure.cancelled }
            let stage = try await prepare(entry.key, entry.lifetime) { [weak self, weak entry] in
                if let entry { self?.lost(entry) }
            }
            guard !Task.isCancelled, entry.lifetime.allows(), stage.valid, .now < deadline else {
                _ = await stage.release()
                throw AppWindowFailure.unavailable
            }
            return lock.withLock {
                entry.stage = stage
                entry.setup = nil
                guard entry.cleanup == nil else { return .failure(.cancelled) }
                entry.watch = Task { @MainActor [weak self, weak entry] in
                    while !Task.isCancelled {
                        try? await Task.sleep(for: .seconds(1))
                        guard !Task.isCancelled, let entry, self?.confirm(entry) == true else { return }
                    }
                }
                return .success(())
            }
        } catch {
            entry.lifetime.revoke()
            lock.withLock {
                entry.setup = nil
                if entry.cleanup == nil { entries[entry.key.window] = nil }
            }
            return .failure(error as? AppWindowFailure ?? (Task.isCancelled ? .cancelled : .unavailable))
        }
    }

    @MainActor
    private func confirm(_ entry: Entry) -> Bool {
        guard let stage = lock.withLock({ entry.cleanup == nil ? entry.stage : nil }) else { return false }
        guard entry.lifetime.allows(), stage.valid else { lost(entry); return false }
        return entry.lifetime.allows()
    }

    /// Only successfully placed, still verified windows appear as assigned.
    @MainActor
    func listed() -> [UInt32: WindowBinding] {
        let snapshot = lock.withLock { Array(entries.values) }
        var result: [UInt32: WindowBinding] = [:]
        for entry in snapshot where confirm(entry) { result[entry.key.window] = entry.key }
        return result
    }

    func begin(_ id: UInt32, options: CaptureOptions) -> Result<AppWindowView?, AppWindowFailure> {
        lock.withLock {
            guard !closed else { return .failure(.unavailable) }
            guard let key = options.binding else {
                guard entries[options.window] == nil else { return .failure(.busy) }
                if options.window != 0 { ordinary[options.window, default: []].insert(id) }
                return .success(nil)
            }
            guard key.window == options.window, key.pid == options.pid, options.virtualDisplay,
                  let entry = entries[key.window], entry.key == key, let stage = entry.stage,
                  entry.cleanup == nil, entry.lifetime.allows() else { return .failure(.unavailable) }
            guard entry.views.count < 2, entry.views.values.allSatisfy(\.stopping) else { return .failure(.busy) }
            let view = AppWindowView(key, stage: stage, lifetime: entry.lifetime, previous: entry.views.values.first)
            entry.views[id] = view
            return .success(view)
        }
    }

    func stop(_ id: UInt32) {
        let view = lock.withLock { entries.values.lazy.compactMap { $0.views[id] }.first }
        view?.stop()
    }

    func end(_ id: UInt32, window: UInt32, view: AppWindowView?) {
        view?.finish()
        lock.withLock {
            if let view {
                if entries[window]?.views[id] === view { entries[window]?.views[id] = nil }
            } else if ordinary[window]?.remove(id) != nil, ordinary[window]?.isEmpty == true {
                ordinary[window] = nil
            }
        }
    }

    func release(_ key: WindowBinding) -> Work {
        lock.withLock {
            // The requested assignment is already absent, even when its
            // number now belongs to a different assignment.
            guard let entry = entries[key.window], entry.key == key else { return Task { .success(()) } }
            return retire(entry)
        }
    }

    private func lost(_ entry: Entry) {
        lock.withLock {
            if entries[entry.key.window] === entry { _ = retire(entry) }
        }
    }

    /// A permission check or list may observe a locked session before any
    /// capture or idle watcher does. Leave the helper open for fresh choices.
    func revokeAll() {
        lock.withLock { for entry in entries.values { _ = retire(entry) } }
    }

    /// Called with the table locked. Revoke first, before any asynchronous
    /// teardown, and retain a single completion for racing releases.
    private func retire(_ entry: Entry) -> Work {
        if let cleanup = entry.cleanup { return cleanup }
        entry.lifetime.revoke()
        entry.watch?.cancel()
        let pending = entry.setup
        let views = Array(entry.views.values)
        let cleanup = Task { @MainActor () -> Answer in
            pending?.cancel()
            views.forEach { $0.retire() }
            _ = await pending?.value
            let deadline = ContinuousClock.now + .milliseconds(500)
            while views.contains(where: { !$0.finished }), .now < deadline {
                try? await Task.sleep(for: .milliseconds(20))
            }
            // Even a stuck input queue must never deliver a late button-up
            // to a future assignment after this display has been recycled.
            views.forEach { $0.finish() }
            let stage = self.lock.withLock { entry.stage }
            let restored = await stage?.release() ?? true
            self.lock.withLock { self.entries[entry.key.window] = nil }
            return restored ? .success(()) : .failure(.init(.failure, "Check the window on your Mac. Its app couldn't restore the original frame."))
        }
        entry.cleanup = cleanup
        return cleanup
    }

    /// Shutdown also owns pending setups and returns already in progress.
    func shutdown() -> [Work] {
        lock.withLock {
            closed = true
            return entries.values.map(retire)
        }
    }
}
