import CoreGraphics
import Foundation
import ScreenCore

/// The captures a process runs, by id, and the commands for one that isn't ready yet: a capture
/// takes commands only once its stream runs, and one whose window is being moved onto a display
/// of its own isn't for a second or so. Commands wait in order, except that a
/// stop cancels the pending start before it can create a display or move a window.
final class Captures: @unchecked Sendable {
    private struct Entry {
        var controller: CaptureController?
        var waiting: [Command] = []
        var cancelStart: (@Sendable () -> Void)?
    }

    private let lock = NSLock()
    private var entries: [UInt32: Entry] = [:]
    private var shuttingDown = false

    /// A capture begins; false if one with that id runs.
    func begin(_ id: UInt32) -> Bool {
        lock.lock(); defer { lock.unlock() }
        guard !shuttingDown, entries[id] == nil else { return false }
        entries[id] = Entry()
        return true
    }

    /// Stop may arrive before the task has been registered, or during a
    /// ScreenCaptureKit lookup or virtual display setup.
    func starting<Result: Sendable>(_ id: UInt32, _ task: Task<Result, Never>) {
        let cancel = lock.withLock {
            guard let entry = entries[id], entry.controller == nil else { return false }
            if shuttingDown || entry.waiting.last == .stop { return true }
            entries[id]?.cancelStart = { task.cancel() }
            return false
        }
        if cancel { task.cancel() }
    }

    /// Drain waiting commands in order before later ones can bypass them.
    func ready(_ id: UInt32, _ controller: CaptureController) {
        while true {
            let waiting: [Command] = lock.withLock {
                guard let entry = entries[id] else { return [] }
                entries[id] = Entry(controller: entry.waiting.isEmpty ? controller : nil)
                return entry.waiting
            }
            if waiting.isEmpty { return }
            waiting.forEach(controller.handle)
        }
    }

    func handle(_ id: UInt32, _ command: Command) {
        lock.lock()
        guard var entry = entries[id] else { lock.unlock(); return }
        if let controller = entry.controller {
            lock.unlock()
            controller.handle(command)
            return
        }
        if entry.waiting.last == .stop { lock.unlock(); return }
        // A burst while starting may otherwise grow without bound. Stop
        // instead of dropping a handoff or a release.
        let stop = command == .stop || entry.waiting.count >= 256
        if stop { entry.waiting = [.stop] } else { entry.waiting.append(command) }
        entries[id] = entry
        lock.unlock()
        if stop { entry.cancelStart?() }
    }

    /// The capture ended; its id may be used again.
    func end(_ id: UInt32) {
        lock.lock()
        entries[id] = nil
        lock.unlock()
    }

    /// Every capture stops, those still starting as soon as they can.
    func stopAll() {
        lock.lock()
        shuttingDown = true
        let ids = Array(entries.keys)
        lock.unlock()
        ids.forEach { handle($0, .stop) }
    }
}

/// `serve`: one long-lived process for the Host, which lists windows and runs any number of
/// captures, each told apart by the id the Host gave it (`Serve`). No capture ending, failing or
/// losing its window disturbs another, and the process exits only when stdin closes (or on
/// SIGTERM, SIGINT or SIGHUP), once every capture has stopped and put its window back.
///
/// It is the reason this mode exists: macOS ties a ScreenCaptureKit connection to the program's
/// file, so any process of this file exiting interrupts every other one's streams (measured on
/// macOS 27.2: a `list` beside a `capture`, two captures where one ends, the same through a link).
///
/// At rest, with nothing captured or kept, nothing runs: a thread blocked reading stdin, the output
/// thread waiting on its queue, and AppKit's loop, which the virtual display needs.
enum Server {
    static func run() async -> Exit {
        let output = Output(fd: STDOUT_FILENO)
        let captures = Captures()
        let appWindows = AppWindows()
        // A burst of slow setups must leave room for explicit cleanup.
        let keeps = DispatchSemaphore(value: 32)
        let releases = DispatchSemaphore(value: 32)
        let running = DispatchGroup()
        let done = Once()
        let stopped = DispatchSemaphore(value: 0)

        // The Host going away (stdin closed, stdout broken, or a stop signal) stops every capture.
        let shutDown: @Sendable () -> Void = {
            guard done.claim() else { return }
            _ = appWindows.shutdown()
            captures.stopAll()
            stopped.signal()
        }
        output.onBroken = shutDown
        output.start()
        let signals = [SIGTERM, SIGINT, SIGHUP].map { number in
            signal(number, SIG_IGN)
            let source = DispatchSource.makeSignalSource(signal: number, queue: .global(qos: .userInitiated))
            source.setEventHandler(handler: shutDown)
            source.resume()
            return source
        }
        log("serving (pid \(getpid()))")

        let reader = Thread {
            while let line = readLine() {
                guard let command = ServeCommand.parse(line) else { continue }
                switch command {
                case .permissions(let request, let allowPrompt):
                    running.enter()
                    Task { @MainActor in
                        defer { running.leave() }
                        let status = Permissions.serving(Permissions.status(request: allowPrompt))
                        if status["screenRecording"] != true || status["accessibility"] != true || Stage.isLocked() {
                            appWindows.revokeAll()
                        }
                        output.send(Serve.frame(request, Serve.reply, payload: Wire.json(status)))
                    }
                case .invalidRequest(let request):
                    output.send(Serve.frame(request, Serve.reply, payload: appReply(.failure(.init(.usage, "Invalid App window request.")))))
                case .keepWindow(let request, let key), .releaseWindow(let request, let key):
                    let requests: DispatchSemaphore
                    if case .keepWindow = command { requests = keeps } else { requests = releases }
                    guard requests.wait(timeout: .now()) == .success else {
                        let busy = AppWindowFailure(.failure, "Too many App window requests. Try again.")
                        output.send(Serve.frame(request, Serve.reply, payload: appReply(.failure(busy))))
                        continue
                    }
                    // Register on the reader before it can accept a racing
                    // start or release. Never block stdin on an AX response.
                    let work: AppWindows.Work
                    if case .keepWindow = command { work = appWindows.keep(key) }
                    else { work = appWindows.release(key) }
                    running.enter()
                    Task {
                        defer { requests.signal(); running.leave() }
                        let payload = appReply(await work.value)
                        output.send(Serve.frame(request, Serve.reply, payload: payload))
                    }
                case .list(let request):
                    running.enter()
                    Task {
                        defer { running.leave() }
                        let reply = await listReply(keeping: appWindows)
                        let denied = Wire.json(Failure(code: Exit.permission.rawValue,
                                                       error: "Unlock this Mac and allow Screen Recording to list windows."))
                        output.send(Serve.frame(request, Serve.reply, payload: reply),
                                    allowed: { !Stage.isLocked() && CGPreflightScreenCaptureAccess() },
                                    fallback: Serve.frame(request, Serve.reply, payload: denied))
                    }
                case .start(let id, let options):
                    guard captures.begin(id) else {
                        log("capture \(id) is running already; its start is ignored")
                        continue
                    }
                    let view: AppWindowView?
                    switch appWindows.begin(id, options: options) {
                    case .success(let admitted): view = admitted
                    case .failure(let error):
                        captures.end(id)
                        output.send(Serve.prefix(id) + Wire.eventFrame(.error(message: error.message)))
                        output.send(Serve.endFrame(id, code: error.code.rawValue))
                        continue
                    }
                    running.enter()
                    let task = Task {
                        let stats = Stats()
                        stats.capture = id
                        let sink = Sink(output: output, id: id, stats: stats)
                        let code = await CaptureController.run(options, sink: sink, appWindow: view) { captures.ready(id, $0) }
                        appWindows.end(id, window: options.window, view: view)
                        sink.finish()
                        captures.end(id)
                        output.send(Serve.endFrame(id, code: code.rawValue))
                        running.leave()
                    }
                    view?.starting(task)
                    captures.starting(id, task)
                case .refused(let id, let error):
                    // A malformed duplicate must not end the running capture.
                    guard captures.begin(id) else { continue }
                    log("capture \(id) refused: \(error.description)")
                    captures.end(id)
                    output.send(Serve.endFrame(id, code: Exit.usage.rawValue))
                case .capture(let id, let command):
                    if command == .stop { appWindows.stop(id) }
                    captures.handle(id, command)
                }
            }
            shutDown()
        }
        reader.name = "weave-screen.stdin"
        reader.start()

        // Until the Host goes away, then until every capture has put its window back.
        await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
            DispatchQueue.global(qos: .utility).async {
                stopped.wait()
                running.wait()
                continuation.resume()
            }
        }
        for cleanup in appWindows.shutdown() { _ = await cleanup.value }
        signals.forEach { $0.cancel() }
        output.finish()
        log("served")
        return .ok
    }

    /// `list`'s output, or why there is none: `{"code": 3}` without Screen Recording.
    static func listReply(keeping appWindows: AppWindows) async -> Data {
        guard CGPreflightScreenCaptureAccess() else {
            appWindows.revokeAll()
            return failure(.permission, "Screen Recording permission is not granted")
        }
        guard !Stage.isLocked() else {
            appWindows.revokeAll()
            return failure(.failure, "Unlock this Mac before listing windows.")
        }
        do {
            let windows = try await Windows.list(keeping: appWindows)
            return (try? JSONSerialization.data(withJSONObject: ["windows": windows], options: [.sortedKeys, .withoutEscapingSlashes]))
                ?? failure(.failure, "the windows couldn't be written as JSON")
        } catch {
            let code: Exit = Permissions.isDenied(error) ? .permission : .failure
            if code == .permission || Stage.isLocked() || !CGPreflightScreenCaptureAccess() { appWindows.revokeAll() }
            return failure(code, "could not list windows: \(error.localizedDescription)")
        }
    }

    private struct Failure: Encodable { let code: Int32; let error: String }

    static func appReply(_ answer: AppWindows.Answer) -> Data {
        switch answer {
        case .success: Wire.json(["ok": true])
        case .failure(let error): Wire.json(Failure(code: error.code.rawValue, error: error.message))
        }
    }

    private static func failure(_ code: Exit, _ message: String) -> Data {
        log(message)
        return Wire.json(Failure(code: code.rawValue, error: message))
    }
}
