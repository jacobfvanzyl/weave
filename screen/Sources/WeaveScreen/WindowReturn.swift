import ApplicationServices
import CoreGraphics
import Foundation

/// AppKit can finish crossing displays before it applies the requested size.
/// Keep the display alive while WindowServer catches up, including on cancellation.
@MainActor
struct WindowReturn {
    let id: CGWindowID
    let pid: pid_t
    let original: CGRect
    let retry: () -> Void

    struct Result {
        var remaining: Set<CGWindowID> = []
        var adjusted = false
    }

    /// One deadline for the whole batch. A window that has left the desktop
    /// belongs to its owner again, even if the app won't take its old size.
    static func settle(_ windows: [WindowReturn], from display: CGRect,
                       live: (CGWindowID) -> Windows.Live? = Windows.live) async -> Result {
        let start = ContinuousClock.now
        let deadline = start + .milliseconds(500)
        let retries = [start + .milliseconds(80), start + .milliseconds(240)]
        var pending = windows
        var attempts: [CGWindowID: Int] = [:]
        var result = Result()
        while !pending.isEmpty {
            result = Result()
            pending = pending.filter { window in
                guard let now = live(window.id), now.pid == window.pid else { return false }
                if now.bounds.intersects(display) {
                    result.remaining.insert(window.id)
                    return true
                }
                if Stage.close(now.bounds, window.original) { return false }
                // Only correct a partially restored frame, never chase a window the
                // person moved elsewhere or send writes to an app that went away.
                guard now.onScreen, now.layer == 0, now.bounds.intersects(window.original) else { return false }
                result.adjusted = true
                let attempt = attempts[window.id, default: 0]
                if attempt < retries.count, ContinuousClock.now >= retries[attempt], ContinuousClock.now < deadline {
                    attempts[window.id] = attempt + 1
                    window.retry()
                }
                return true
            }
            if pending.isEmpty || ContinuousClock.now >= deadline { break }
            await Task { try? await Task.sleep(for: .milliseconds(20)) }.value
        }
        return result
    }
}

extension WindowReturn {
    init(id: CGWindowID, pid: pid_t, original: CGRect, element: AXUIElement) {
        self.init(id: id, pid: pid, original: original) {
            func matches() -> Bool {
                AXIsProcessTrusted() && Windows.live(id)?.pid == pid && VirtualDisplay.windowID(element, pid: pid) == id
            }
            guard matches(), !AX.bool(element, kAXMinimizedAttribute), !AX.bool(element, "AXFullScreen") else { return }
            if AX.settable(element, kAXSizeAttribute) {
                AX.move(element, to: original, whileActive: matches)
            } else if matches() {
                _ = AX.move(element, toPosition: original.origin)
            }
        }
    }
}
