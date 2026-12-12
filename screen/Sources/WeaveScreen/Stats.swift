import Foundation

/// Counters for `--stats`, which writes one JSON line a second to stderr. Counting costs a lock
/// per event and is done with or without `--stats`; only the line and its timer need the flag.
final class Stats: @unchecked Sendable {
    struct Counters {
        /// Frames ScreenCaptureKit delivered with new pixels (status complete).
        var captured = 0
        /// Frames it delivered marked idle (or blank, suspended): nothing to encode.
        var idle = 0
        /// Access units the encoder returned.
        var encoded = 0
        /// Frames that never reached stdout: replaced while the encoder was busy, dropped by the
        /// encoder, or dropped by the writer's back-pressure.
        var dropped = 0
        var bytesOut = 0
        /// `--surfaces`: surfaces handed to subscribers, and those a full queue missed.
        var surfaces = 0
        var surfacesMissed = 0
        var encodeSeconds = 0.0
        var encodeCount = 0
    }

    private let lock = NSLock()
    private var counters = Counters()
    private var timer: DispatchSourceTimer?
    private var lastCPU = 0.0
    private var lastAt = 0.0
    /// A serving helper's capture: its lines say which (`"capture"`).
    var capture: UInt32?

    func add(_ key: WritableKeyPath<Counters, Int>, _ amount: Int = 1) {
        lock.lock()
        counters[keyPath: key] += amount
        lock.unlock()
    }

    func encodeTook(_ seconds: Double) {
        lock.lock()
        counters.encodeSeconds += seconds
        counters.encodeCount += 1
        lock.unlock()
    }

    func startPrinting() {
        lastCPU = processCPUSeconds()
        lastAt = ProcessInfo.processInfo.systemUptime
        let timer = DispatchSource.makeTimerSource(queue: DispatchQueue(label: "weave-screen.stats", qos: .utility))
        timer.schedule(deadline: .now() + 1, repeating: 1, leeway: .milliseconds(50))
        timer.setEventHandler { [weak self] in self?.printLine() }
        timer.resume()
        self.timer = timer
    }

    func stopPrinting() {
        timer?.cancel()
        timer = nil
    }

    /// The counters since the last line, and the CPU time used meanwhile.
    private func printLine() {
        lock.lock()
        let c = counters
        counters = Counters()
        lock.unlock()
        let cpu = processCPUSeconds()
        let now = ProcessInfo.processInfo.systemUptime
        let interval = max(0.001, now - lastAt)
        let encodeMs = c.encodeCount > 0 ? c.encodeSeconds / Double(c.encodeCount) * 1000 : 0
        let label = capture.map { "\"capture\":\($0)," } ?? ""
        let line = "{" + label + "\"captured\":\(c.captured),\"idle\":\(c.idle),\"encoded\":\(c.encoded),\"dropped\":\(c.dropped),"
            + "\"bytesOut\":\(c.bytesOut),\"surfaces\":\(c.surfaces),\"surfacesMissed\":\(c.surfacesMissed),\"encodeMs\":\(String(format: "%.2f", encodeMs)),"
            + "\"cpuMs\":\(String(format: "%.1f", (cpu - lastCPU) * 1000)),\"intervalMs\":\(Int((interval * 1000).rounded()))}\n"
        lastCPU = cpu
        lastAt = now
        FileHandle.standardError.write(Data(line.utf8))
    }
}
