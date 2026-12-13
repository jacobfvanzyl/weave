import AppKit
import ApplicationServices
import CoreGraphics
import Foundation
import ScreenCaptureKit
import ScreenCore

/// A parked window has no SCStream, encoder, surface service or input poster.
/// The retained display and the original AX element are its identity.
@MainActor
final class KeptWindow: AppWindowStage {
    struct Target: Sendable {
        let key: WindowBinding
        let display: DesktopIdentity
        let element: Unchecked<AXUIElement>

        /// The element is immutable here. Check its original number even
        /// when WindowServer still reports the same owning process.
        func matches() -> Bool {
            guard CGPreflightScreenCaptureAccess(), AXIsProcessTrusted(), display.permitsDesktop else { return false }
            return KeptWindow.matches(key, live: Windows.live(key.window),
                                      elementID: VirtualDisplay.windowID(element.value, pid: key.pid),
                                      display: CGDisplayBounds(display.id))
        }
    }

    private let stage: Stage
    nonisolated let displayPause: DisplayPause
    private nonisolated let target: Target
    private var changing = false

    private init(stage: Stage, target: Target) {
        self.stage = stage
        self.displayPause = stage.displayPause
        self.target = target
    }

    nonisolated static func matches(_ key: WindowBinding, live: Windows.Live?, elementID: CGWindowID?, display: CGRect) -> Bool {
        guard elementID == key.window, let live, live.pid == key.pid, live.layer == 0, live.onScreen,
              live.bounds.width >= Windows.minimumSide, live.bounds.height >= Windows.minimumSide,
              !display.isEmpty, !display.isInfinite, display.contains(live.bounds) else { return false }
        return true
    }

    /// Preserve the original point size and use the backing scale of the
    /// source display. Clamp before converting untrusted coordinates to Int.
    nonisolated static func initialBox(size: CGSize, scale: Double) -> PixelSize? {
        guard size.width.isFinite, size.height.isFinite, size.width >= Windows.minimumSide,
              size.height >= Windows.minimumSide else { return nil }
        let factor = VirtualLayout.displayScale(scale)
        let limit = VirtualLayout.maxDisplayPixels / factor
        func side(_ points: CGFloat) -> Int {
            max(VirtualLayout.minWindowPoints, Int(min(CGFloat(limit), points.rounded()))) * factor
        }
        return PixelSize(width: side(size.width), height: side(size.height))
    }

    static func prepare(_ key: WindowBinding, lifetime: DeliveryPermit,
                        lost: @escaping @Sendable () -> Void) async throws -> any AppWindowStage {
        guard CGPreflightScreenCaptureAccess() else {
            throw AppWindowFailure(.permission, "Allow Screen Recording on this Mac to keep an App window.")
        }
        guard !Stage.isLocked() else { throw AppWindowFailure(.failure, "Unlock this Mac to keep an App window.") }
        guard AXIsProcessTrusted() else {
            throw AppWindowFailure(.failure, "Allow Accessibility on this Mac to move the window to its own display.")
        }
        let content: SCShareableContent
        do {
            content = try await Windows.shareable(excludingDesktop: true, timeout: 4)
        } catch {
            try Task.checkCancellation()
            throw AppWindowFailure(Permissions.isDenied(error) ? .permission : .failure,
                                   "The Mac couldn't verify the selected window. Try again.")
        }
        try Task.checkCancellation()
        guard lifetime.allows(), let window = content.windows.first(where: { $0.windowID == key.window }),
              Windows.eligible(window), window.isOnScreen, window.owningApplication?.processID == key.pid,
              let app = NSRunningApplication(processIdentifier: key.pid), !app.isTerminated, !app.isHidden,
              let live = Windows.live(key.window), live.pid == key.pid, live.layer == 0, live.onScreen else {
            throw AppWindowFailure.unavailable
        }
        let scale = Windows.scale(of: live.bounds)
        guard let box = initialBox(size: live.bounds.size, scale: scale) else { throw AppWindowFailure.unavailable }
        let result = await Stage.prepare(windowID: key.window, pid: key.pid, box: box, scale: scale,
                                         fps: 60, assignment: lifetime)
        guard case .success(let (stage, placed)) = result else {
            try Task.checkCancellation()
            throw AppWindowFailure(.failure, "The Mac couldn't put this window on its own display. Choose a visible, movable window.")
        }
        guard !Task.isCancelled, let target = stage.target(for: key), target.display.id == placed.displayID else {
            await stage.release()
            throw AppWindowFailure.unavailable
        }
        stage.onLost = { _ in lost() }
        return KeptWindow(stage: stage, target: target)
    }

    var valid: Bool {
        if changing || displayPause.active {
            // A mode change can temporarily move both the display and its
            // window. No picture or input may be delivered in this interval.
            return target.display.permitsCapture && CGPreflightScreenCaptureAccess() && AXIsProcessTrusted()
                && Windows.live(target.key.window)?.pid == target.key.pid
                && VirtualDisplay.windowID(target.element.value, pid: target.key.pid) == target.key.window
        }
        return stage.stillOwns(target.display.id) && permitsDelivery()
    }

    nonisolated func permitsDelivery() -> Bool { target.matches() }

    func resize(box: PixelSize, scale: Double?) async -> Stage.Placed? {
        guard !changing, valid else { return nil }
        changing = true
        let placed = await stage.resize(box: box, scale: scale)
        // Another queued change can start before this actor resumes.
        // Delivery still requires the full check after that change settles.
        changing = false
        guard let placed, placed.displayID == target.display.id, valid else { return nil }
        return placed
    }

    func release() async -> Bool { await stage.release() }
}
