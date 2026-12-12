import AppKit
import CoreGraphics
import Foundation
import ScreenCore

let programVersion = "0.2.0"

@main
struct WeaveScreen {
    static func main() async {
        // A Host that went away is a failed write (EPIPE), handled where it happens.
        signal(SIGPIPE, SIG_IGN)
        // Connect to the window server before anything asks it for windows.
        _ = CGMainDisplayID()

        let invocation: Invocation
        do {
            invocation = try Options.parse(Array(CommandLine.arguments.dropFirst()))
        } catch {
            log(error.description)
            FileHandle.standardError.write(Data((Options.usage + "\n").utf8))
            exit(Exit.usage.rawValue)
        }

        let code: Exit
        switch invocation {
        case .help:
            print(Options.usage)
            code = .ok
        case .version:
            print("weave-screen \(programVersion)")
            print("wire \(Wire.version)")
            print("serve \(Serve.version)")
            code = .ok
        case .permissions(let request):
            code = Permissions.run(request: request)
        case .list:
            code = await list()
        case .serve:
            // Any capture may ask for a virtual display, which needs AppKit's event loop.
            runInAppKitLoop { await Server.run() }
        case .capture(let options) where options.virtualDisplay:
            // A virtual display needs AppKit's event loop in the process that owns it.
            runInAppKitLoop { await capture(options) }
        case .capture(let options):
            code = await capture(options)
        case .verify(let path):
            code = Verify.run(path: path)
        }
        exit(code.rawValue)
    }

    /// Runs `body` while the main thread runs `NSApplication`'s loop, which main-actor work goes
    /// through, then exits with its code. No Dock icon and no menu bar (`.prohibited`).
    @MainActor
    static func runInAppKitLoop(_ body: @escaping @Sendable () async -> Exit) -> Never {
        let app = NSApplication.shared
        app.setActivationPolicy(.prohibited)
        Task.detached {
            let code = await body()
            exit(code.rawValue)
        }
        app.run()
        exit(Exit.failure.rawValue)
    }

    /// `capture`: one capture, its frames on stdout (or `--out`'s file) without ids, its commands
    /// on stdin without them. Stdin's EOF stops it, but for an `--out` run, and so do SIGTERM,
    /// SIGINT and SIGHUP, which are held from the start so none ends the process before a window
    /// moved onto a display of its own is back.
    static func capture(_ options: CaptureOptions) async -> Exit {
        let fd: Int32
        if let path = options.out {
            fd = open(path, O_WRONLY | O_CREAT | O_TRUNC, 0o644)
            guard fd >= 0 else {
                log("could not open \(path): \(String(cString: strerror(errno)))")
                return .failure
            }
        } else {
            fd = STDOUT_FILENO
        }
        let captures = Captures()
        _ = captures.begin(0)
        let output = Output(fd: fd)
        output.start()
        let signals = [SIGTERM, SIGINT, SIGHUP].map { number in
            signal(number, SIG_IGN)
            let source = DispatchSource.makeSignalSource(signal: number, queue: .global(qos: .userInitiated))
            source.setEventHandler { captures.handle(0, .stop) }
            source.resume()
            return source
        }
        let toFile = options.out != nil
        let reader = Thread {
            while let line = readLine() {
                if let command = Command.parse(line) { captures.handle(0, command) }
            }
            // EOF: the Host is done with us. A developer's `--out` run ignores it.
            if !toFile { captures.handle(0, .stop) }
        }
        reader.name = "weave-screen.stdin"
        reader.start()

        let sink = Sink(output: output, id: nil, stats: Stats())
        let task = Task { await CaptureController.run(options, sink: sink) { captures.ready(0, $0) } }
        captures.starting(0, task)
        let code = await task.value
        captures.end(0)
        sink.finish()
        output.finish()
        signals.forEach { $0.cancel() }
        if toFile { close(fd) }
        return code
    }

    static func list() async -> Exit {
        guard CGPreflightScreenCaptureAccess() else {
            log("Screen Recording permission is not granted")
            return .permission
        }
        do {
            let windows = try await Windows.list()
            guard !Stage.isLocked(), CGPreflightScreenCaptureAccess() else { return .permission }
            printJSON(["windows": windows])
            return .ok
        } catch {
            log("could not list windows: \(error.localizedDescription)")
            return Permissions.isDenied(error) ? .permission : .failure
        }
    }
}
