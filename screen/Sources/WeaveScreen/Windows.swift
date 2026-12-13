import CoreGraphics
import Foundation
import ScreenCaptureKit
import ScreenCore

/// The windows a person would recognise, and one window's live title and bounds.
enum Windows {
    static func isWeave(_ app: SCRunningApplication) -> Bool {
        app.processID == getpid() || isWeave(bundle: app.bundleIdentifier)
    }

    static func isWeave(bundle: String) -> Bool {
        bundle == "com.veezee.weave" || bundle.hasPrefix("com.veezee.weave.")
    }

    static func eligible(_ window: SCWindow) -> Bool {
        guard window.windowID != kCGNullWindowID, window.windowLayer == 0,
              window.frame.width >= minimumSide, window.frame.height >= minimumSide,
              let app = window.owningApplication, app.processID > 0, !isWeave(app) else { return false }
        return !systemBundles.contains(app.bundleIdentifier) && !systemOwners.contains(app.applicationName)
    }

    /// Apps whose windows are system UI, never offered.
    static let systemBundles: Set<String> = [
        "com.apple.dock",
        "com.apple.controlcenter",
        "com.apple.systemuiserver",
        "com.apple.WindowManager",
        "com.apple.notificationcenterui",
        "com.apple.Spotlight",
        "com.apple.TextInputMenuAgent",
        "com.apple.TextInputSwitcher",
        "com.apple.loginwindow",
        "com.apple.screencaptureui",
        "com.apple.wallpaper.agent",
        "com.apple.universalcontrol",
        "com.apple.AirPlayUIAgent",
        // Out-of-process panels and helpers that draw on behalf of another app.
        "com.apple.AccessibilityUIServer",
        "com.apple.SafariPlatformSupport.Helper",
        "com.apple.appkit.xpc.openAndSavePanelService",
    ]
    /// Smaller than this in either side, in points, is a utility or hidden window.
    static let minimumSide: CGFloat = 40
    static let systemOwners: Set<String> = ["Window Server", "Dock", "Control Centre", "Control Center", "SystemUIServer"]

    /// `list`'s windows: on-screen first, front to back, then the rest.
    static func list(keeping appWindows: AppWindows? = nil) async throws -> [[String: Any]] {
        guard !Stage.isLocked(), CGPreflightScreenCaptureAccess() else { throw StageFailure("Unlock this Mac and allow Screen Recording to list windows.") }
        let content = try await shareable(excludingDesktop: true)
        guard !Stage.isLocked(), CGPreflightScreenCaptureAccess() else { throw StageFailure("Unlock this Mac and allow Screen Recording to list windows.") }
        let assignments = await appWindows?.listed() ?? [:]
        func binding(_ window: SCWindow) -> String? {
            guard let key = assignments[window.windowID], window.owningApplication?.processID == key.pid else { return nil }
            return key.binding
        }

        // Front-to-back order of what is on screen, from the window server.
        var order: [CGWindowID: Int] = [:]
        if let onScreen = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] {
            for (index, entry) in onScreen.enumerated() {
                if let number = entry[kCGWindowNumber as String] as? NSNumber { order[number.uint32Value] = index }
            }
        }

        let candidates = content.windows.filter(eligible)
        // A window with no title is offered only when it is its app's one window, and on screen
        // (an app's hidden titleless window, such as a launcher's, is no window a person knows).
        var perApp: [pid_t: Int] = [:]
        for window in candidates { perApp[window.owningApplication?.processID ?? 0, default: 0] += 1 }
        let shown = candidates.filter { window in
            // An assigned window stays identifiable when it loses its
            // title or its owner opens another window.
            if binding(window) != nil { return true }
            if let title = window.title, !title.isEmpty { return true }
            return window.isOnScreen && perApp[window.owningApplication?.processID ?? 0] == 1
        }

        let sorted = shown.sorted { a, b in
            let ra = a.isOnScreen ? order[a.windowID] ?? Int.max - 1 : Int.max
            let rb = b.isOnScreen ? order[b.windowID] ?? Int.max - 1 : Int.max
            return ra != rb ? ra < rb : a.windowID < b.windowID
        }
        let result = sorted.map { window in
            let app = window.owningApplication
            let bundle = app?.bundleIdentifier ?? ""
            var item: [String: Any] = [
                "id": window.windowID,
                "title": window.title ?? "",
                "app": app?.applicationName ?? "",
                "bundleId": bundle.isEmpty ? NSNull() : bundle,
                "pid": app?.processID ?? 0,
                "width": window.frame.width,
                "height": window.frame.height,
                "scale": scale(of: window.frame),
                "onScreen": window.isOnScreen,
            ]
            if let binding = binding(window) { item["binding"] = binding }
            return item
        }
        guard !Stage.isLocked(), CGPreflightScreenCaptureAccess() else { throw StageFailure("Screen Recording is no longer available.") }
        return result
    }

    /// ScreenCaptureKit's windows, asked for one request at a time in this process and given up
    /// on after `shareableTimeout`. Two processes asking at once have both waited forever
    /// (measured on macOS 27.2: the completion was never called), and a serving helper must not
    /// hang every later request on one that never answers.
    static func shareable(excludingDesktop: Bool, timeout: TimeInterval = shareableTimeout) async throws -> SCShareableContent {
        let response = try await shareableGate.run(timeout: timeout) { remaining in
            // The user may lock the Mac or revoke access while another
            // listing is ahead of this one. Never use that as a request.
            guard !Stage.isLocked(), CGPreflightScreenCaptureAccess() else {
                throw StageFailure("Unlock the Mac and allow Screen Recording before sharing a Screen.")
            }
            return Unchecked(try await askShareable(excludingDesktop: excludingDesktop, timeout: remaining))
        }
        guard !Stage.isLocked(), CGPreflightScreenCaptureAccess() else { throw StageFailure("Screen Recording is no longer available.") }
        return response.value
    }

    static let shareableTimeout: TimeInterval = 10
    private static let shareableGate = OneAtATime()

    struct ShareableTimeout: LocalizedError {
        var errorDescription: String? { "ScreenCaptureKit didn't list the windows in time" }
    }

    private static func askShareable(excludingDesktop: Bool, timeout: TimeInterval) async throws -> SCShareableContent {
        let once = Once()
        // ScreenCaptureKit's content is handed over once, from its completion to this task.
        let content = try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Unchecked<SCShareableContent>, Error>) in
            SCShareableContent.getExcludingDesktopWindows(excludingDesktop, onScreenWindowsOnly: false) { content, error in
                guard once.claim() else { return }
                if let content {
                    continuation.resume(returning: Unchecked(content))
                } else {
                    continuation.resume(throwing: error ?? ShareableTimeout())
                }
            }
            DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + timeout) {
                guard once.claim() else { return }
                log("ScreenCaptureKit didn't list the windows within \(Int(timeout)) s")
                continuation.resume(throwing: ShareableTimeout())
            }
        }
        return content.value
    }

    /// The backing scale of the display a rectangle (global points, top-left origin) is on: the
    /// one holding its centre, else the one it overlaps most, else the main display.
    static func scale(of frame: CGRect) -> Double {
        var displays = [CGDirectDisplayID](repeating: 0, count: 16)
        var count: UInt32 = 0
        let centre = CGPoint(x: frame.midX, y: frame.midY)
        var chosen: CGDirectDisplayID = CGMainDisplayID()
        if CGGetDisplaysWithPoint(centre, 16, &displays, &count) == .success, count > 0 {
            chosen = displays[0]
        } else if CGGetDisplaysWithRect(frame, 16, &displays, &count) == .success, count > 0 {
            chosen = displays[0..<Int(count)].max { a, b in
                CGDisplayBounds(a).intersection(frame).area < CGDisplayBounds(b).intersection(frame).area
            } ?? chosen
        }
        guard let mode = CGDisplayCopyDisplayMode(chosen), mode.width > 0 else { return 1 }
        return Double(mode.pixelWidth) / Double(mode.width)
    }

    struct Live: Equatable {
        var pid: pid_t
        var layer: Int
        var title: String
        var bounds: CGRect
        var onScreen: Bool
    }

    /// Hit testing for the dedicated display. Include unmanaged windows as
    /// obstructions. No titles or window contents leave this method.
    static func frontToBack(on display: CGRect) -> [DesktopInput.Window] {
        guard let list = CGWindowListCopyWindowInfo(.optionOnScreenOnly, kCGNullWindowID) as? [[String: Any]] else { return [] }
        return list.compactMap { entry in
            guard let dict = entry[kCGWindowBounds as String] as? NSDictionary,
                  let frame = CGRect(dictionaryRepresentation: dict as CFDictionary), display.intersects(frame),
                  (entry[kCGWindowAlpha as String] as? NSNumber)?.doubleValue != 0 else { return nil }
            return DesktopInput.Window(id: (entry[kCGWindowNumber as String] as? NSNumber)?.uint32Value ?? 0,
                                       pid: (entry[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value ?? 0,
                                       frame: frame)
        }
    }

    /// One window as the window server has it now; nil when it no longer exists. One call to the
    /// window server, for that one window.
    static func live(_ id: CGWindowID) -> Live? {
        guard id != kCGNullWindowID else { return nil }
        // The window server's array holds window ids as pointer-sized values, not objects.
        var value = UnsafeRawPointer(bitPattern: UInt(id))
        guard let ids = withUnsafeMutablePointer(to: &value, { CFArrayCreate(nil, $0, 1, nil) }),
              let list = CGWindowListCreateDescriptionFromArray(ids) as? [[String: Any]],
              let entry = list.first,
              (entry[kCGWindowNumber as String] as? NSNumber)?.uint32Value == id
        else { return nil }
        var bounds = CGRect.zero
        if let dict = entry[kCGWindowBounds as String] as? NSDictionary {
            bounds = CGRect(dictionaryRepresentation: dict as CFDictionary) ?? .zero
        }
        return Live(pid: (entry[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value ?? 0,
                    layer: (entry[kCGWindowLayer as String] as? NSNumber)?.intValue ?? -1,
                    title: entry[kCGWindowName as String] as? String ?? "",
                    bounds: bounds,
                    onScreen: (entry[kCGWindowIsOnscreen as String] as? NSNumber)?.boolValue ?? false)
    }
}

private extension CGRect {
    var area: CGFloat { isNull ? 0 : width * height }
}

/// One at a time: a lock that async work waits on without holding a thread.
actor OneAtATime {
    private var busy = false
    private var waiting: [CheckedContinuation<Void, Never>] = []

    /// ScreenCaptureKit has no cancellation API for its callback. Keep its
    /// slot until it answers or times out, but free the caller immediately
    /// on stop, even while waiting behind another request. The timeout covers
    /// the queue as well as the actual lookup.
    nonisolated func run<Value: Sendable>(
        timeout: TimeInterval, operation: @escaping @Sendable (TimeInterval) async throws -> Value
    ) async throws -> Value {
        try Task.checkCancellation()
        let deadline = Date().addingTimeInterval(timeout)
        let (stream, reply) = AsyncThrowingStream<Value, Error>.makeStream()
        let request = Task {
            await enter()
            do {
                try Task.checkCancellation()
                let remaining = deadline.timeIntervalSinceNow
                guard remaining > 0 else { throw Windows.ShareableTimeout() }
                reply.yield(try await operation(remaining))
                reply.finish()
            } catch {
                reply.finish(throwing: error)
            }
            await leave()
        }
        let expiry = Task {
            try await Task.sleep(for: .seconds(timeout))
            reply.finish(throwing: Windows.ShareableTimeout())
        }
        defer { request.cancel(); expiry.cancel() }
        var iterator = stream.makeAsyncIterator()
        guard let value = try await iterator.next() else { throw CancellationError() }
        return value
    }

    func enter() async {
        if !busy {
            busy = true
            return
        }
        await withCheckedContinuation { waiting.append($0) }
    }

    func leave() {
        if waiting.isEmpty {
            busy = false
        } else {
            waiting.removeFirst().resume()
        }
    }
}
