import AppKit
import ApplicationServices
import Foundation
import ScreenCore

/// App discovery, signature checks and waiting for a new app must never block
/// the command stream. Only a final, verified move joins its ordered actions.
@MainActor
final class DesktopApplications {
    typealias Request = ApplicationRequests.Request
    typealias Place = @MainActor @Sendable () async -> Void
    private let requests: ApplicationRequests
    private let access: DeliveryPermit
    private let readiness: DesktopReadiness
    private let windows: DesktopWindows
    private let sink: Sink
    private var launching: Set<String> = []

    init(requests: ApplicationRequests, access: DeliveryPermit, readiness: DesktopReadiness, windows: DesktopWindows, sink: Sink) {
        self.requests = requests
        self.access = access
        self.readiness = readiness
        self.windows = windows
        self.sink = sink
    }

    private func active(_ request: Request) -> Bool {
        request.permit.allows() && .now < request.deadline && readiness.ready == request.stamp
            && access.allows() && windows.canOpenApps
    }

    func refresh() {
        if !windows.canOpenApps { requests.clear() }
        windows.refreshApplications()
        for request in requests.expire() { sink.sendControl(Wire.eventFrame(request.failure())) }
    }

    func start(_ request: Request, enqueue: @escaping @MainActor @Sendable (@escaping Place) -> Void) {
        guard active(request) else { refresh(); return }
        Task {
            if request.id == nil { await list(request) }
            else { await open(request, enqueue: enqueue) }
        }
    }

    private func finish(_ request: Request, _ event: Wire.Event, menu: ApplicationMenu? = nil) {
        guard active(request), requests.complete(request, menu: menu) else { return }
        sink.sendControl(Wire.eventFrame(event), allowed: { [readiness, access] in
            request.permit.allows() && readiness.ready == request.stamp && access.allows() && AXIsProcessTrusted()
        })
    }

    private func running() -> RunningApplications {
        var snapshot = RunningApplications()
        for process in NSWorkspace.shared.runningApplications where !process.isTerminated {
            snapshot.add(pid: process.processIdentifier, bundle: process.bundleIdentifier,
                         path: process.bundleURL, binary: process.executableURL)
        }
        return snapshot
    }

    private func list(_ request: Request) async {
        guard active(request) else { return }
        let result = await Self.worker(request) { [access, readiness] in
            ApplicationCatalog.scan {
                request.permit.allows() && .now < request.deadline && readiness.ready == request.stamp
                    && access.allows() && AXIsProcessTrusted()
            }
        }
        guard active(request), let result else { return finish(request, request.failure()) }
        let processes = running()
        let menu = ApplicationMenu(result.filter { !processes.contains($0) && !launching.contains($0.bundleId.lowercased()) })
        finish(request, .applications(viewer: request.viewer, items: menu.items), menu: menu)
    }

    private func open(_ request: Request, enqueue: @escaping @MainActor @Sendable (@escaping Place) -> Void) async {
        guard active(request), let id = request.id, let app = request.selected,
              await Self.worker(request, { ApplicationCatalog.verify(app) }) == true, active(request) else {
            return finish(request, request.failure("The app list changed or expired. Choose an app again."))
        }
        let processes = running()
        let key = app.bundleId.lowercased()
        guard !processes.contains(app), !launching.contains(key) else {
            return finish(request, request.failure("That app is running. Choose its window to bring it here."))
        }
        guard let previous = ApplicationWindow.Snapshot.read(), active(request) else {
            return finish(request, request.failure("Couldn't verify the windows on this Mac. Try again."))
        }
        launching.insert(key)
        defer { launching.remove(key) }
        let requested = Date()
        guard let process = await launch(app, request: request), active(request) else { return finish(request, request.failure()) }
        let pid = process.processIdentifier
        guard !previous.owners.contains(pid), let began = process.launchDate,
              processes.isNew(pid: pid, launched: began, since: requested), Self.matches(process, app, began),
              await Self.worker(request, { ApplicationWindow.signedProcess(pid, matches: app) }) == true else {
            return finish(request, request.failure())
        }

        var selection = ApplicationWindow.Selection(previous: previous)
        while active(request), Self.matches(process, app, began) {
            guard let snapshot = ApplicationWindow.Snapshot.read(for: pid), snapshot.visible.count <= 1 else { break }
            var candidate: ApplicationWindow?
            if process.isFinishedLaunching, process.activationPolicy == .regular, !process.isHidden,
               let expected = snapshot.visible.first {
                let probe = await Self.worker(request) { ApplicationWindow.probe(pid: pid, expected: expected) }
                switch probe {
                case .ready(let result): candidate = result.value
                case .wait: break
                case .reject, nil: return finish(request, request.failure())
                }
            }
            switch selection.observe(snapshot.visible, main: candidate?.id) {
            case .reject: return finish(request, request.failure())
            case .wait: try? await Task.sleep(for: .milliseconds(300))
            case .ready(let number):
                guard active(request), let candidate else { return finish(request, request.failure()) }
                let verified = ContinuousClock.now
                enqueue { [self] in
                    guard .now < verified + .milliseconds(250), active(request),
                          Self.matches(process, app, began), !process.isHidden,
                          ApplicationWindow.Snapshot.read(for: pid)?.visible == [number] else {
                        return finish(request, request.failure())
                    }
                    let moved = await windows.bring(id: number, pid: pid, prepared: candidate) {
                        self.active(request) && Self.matches(process, app, began)
                    }
                    finish(request, moved ? .applicationOpened(viewer: request.viewer, id: id) : request.failure())
                }
                return
            }
        }
        finish(request, request.failure())
    }

    private static func matches(_ process: NSRunningApplication, _ app: LocalApplication, _ began: Date) -> Bool {
        !process.isTerminated && process.launchDate == began
            && app.matches(bundle: process.bundleIdentifier, path: process.bundleURL, binary: process.executableURL)
            && NSRunningApplication(processIdentifier: process.processIdentifier)?.launchDate == began
    }

    private func launch(_ app: LocalApplication, request: Request) async -> NSRunningApplication? {
        let configuration = NSWorkspace.OpenConfiguration()
        configuration.activates = false
        configuration.promptsUserIfNeeded = false
        configuration.addsToRecentItems = false
        configuration.createsNewApplicationInstance = false
        configuration.allowsRunningApplicationSubstitution = false
        let once = Once()
        let result: Unchecked<NSRunningApplication?> = await withCheckedContinuation { continuation in
            // The app can have started while we verified the pre-launch windows.
            guard NSRunningApplication.runningApplications(withBundleIdentifier: app.bundleId).isEmpty,
                  active(request) else {
                continuation.resume(returning: Unchecked(nil))
                return
            }
            NSWorkspace.shared.openApplication(at: app.url, configuration: configuration) { application, error in
                guard once.claim() else { return }
                continuation.resume(returning: Unchecked(error == nil ? application : nil))
            }
            // Launch Services can wait indefinitely for a system dialog. We
            // never terminate the requested application, even on cancellation.
            DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + 8) {
                if once.claim() { continuation.resume(returning: Unchecked(nil)) }
            }
        }
        return result.value
    }

    // Bound both the number of concurrent system calls and queued work, even
    // if a filesystem stops answering or a viewer keeps reconnecting.
    private static let queue = DispatchQueue(label: "weave-screen.applications", qos: .utility)
    private static let slots = DispatchSemaphore(value: 16)

    private static func worker<Value: Sendable>(_ request: Request,
                                                 _ operation: @escaping @Sendable () -> Value) async -> Value? {
        let once = Once()
        return await withCheckedContinuation { continuation in
            // Only try to reserve a slot. A full queue fails immediately.
            guard slots.wait(timeout: .now()) == .success else {
                continuation.resume(returning: nil)
                return
            }
            queue.async { [slots] in
                defer { slots.signal() }
                let result = request.permit.allows() && .now < request.deadline ? operation() : nil
                if once.claim() { continuation.resume(returning: result) }
            }
            DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + 8) {
                if once.claim() { continuation.resume(returning: nil) }
            }
        }
    }
}
