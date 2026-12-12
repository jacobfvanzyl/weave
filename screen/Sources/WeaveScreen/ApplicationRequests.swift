import Foundation
import ScreenCore

/// Per-capture, routed by the Host's stream number. The stdin reader can
/// invalidate an outstanding operation before the main actor has drained
/// queued work. A late worker cannot complete a replacement request.
final class ApplicationRequests: @unchecked Sendable {
    final class Request: Sendable {
        let viewer: UInt64
        let id: String?
        let selected: LocalApplication?
        let deadline: ContinuousClock.Instant
        let stamp: DesktopReadiness.Stamp
        let permit = DeliveryPermit()

        init(viewer: UInt64, id: String?, selected: LocalApplication?, stamp: DesktopReadiness.Stamp,
             now: ContinuousClock.Instant) {
            self.viewer = viewer
            self.id = id
            self.selected = selected
            self.stamp = stamp
            deadline = now + .seconds(id == nil ? 6 : 8)
        }

        func failure(_ message: String? = nil) -> Wire.Event {
            if let id {
                return .applicationOpened(viewer: viewer, id: id,
                    error: message ?? "The app may have opened on your Mac. Choose its window to bring it here.")
            }
            return .applications(viewer: viewer, items: [], error: message ?? "Couldn't list apps. Try again.")
        }
    }

    private struct Session {
        let request: Request
        var menu: ApplicationMenu?
    }

    private let lock = NSLock()
    private var sessions: [UInt64: Session] = [:]

    func begin(viewer: UInt64, id: String?, stamp: DesktopReadiness.Stamp,
               now: ContinuousClock.Instant = .now) -> Request? {
        lock.withLock {
            var old = sessions.removeValue(forKey: viewer)
            old?.request.permit.revoke()
            guard sessions.count < 16 else { return nil }
            var selected: LocalApplication?
            if let id, old?.request.stamp == stamp { selected = old?.menu?.consume(id: id, now: now) }
            let request = Request(viewer: viewer, id: id, selected: selected, stamp: stamp, now: now)
            sessions[viewer] = Session(request: request)
            return request
        }
    }

    /// Only listing success keeps a menu. Every other outcome consumes the request.
    func complete(_ request: Request, menu: ApplicationMenu? = nil, now: ContinuousClock.Instant = .now) -> Bool {
        lock.withLock {
            guard sessions[request.viewer]?.request === request, sessions[request.viewer]?.menu == nil,
                  now < request.deadline else { return false }
            if let menu, request.id == nil {
                sessions[request.viewer]?.menu = menu
            } else {
                sessions.removeValue(forKey: request.viewer)
            }
            return true
        }
    }

    func forget(_ viewer: UInt64) {
        lock.withLock { sessions.removeValue(forKey: viewer)?.request.permit.revoke() }
    }

    func clear(pendingOnly: Bool = false) {
        lock.withLock {
            for (viewer, session) in sessions where !pendingOnly || session.menu == nil {
                session.request.permit.revoke()
                sessions.removeValue(forKey: viewer)
            }
        }
    }

    func expire(now: ContinuousClock.Instant = .now) -> [Request] {
        lock.withLock {
            var failed: [Request] = []
            for (viewer, session) in sessions where now >= (session.menu?.expires ?? session.request.deadline) {
                session.request.permit.revoke()
                sessions.removeValue(forKey: viewer)
                if session.menu == nil { failed.append(session.request) }
            }
            return failed
        }
    }
}
