import Foundation
import ScreenCore

/// Writes frames to one file descriptor (stdout, or `--out`'s file) from a thread of its own, so
/// neither capture nor the encoder ever waits on the Host.
///
/// Each frame is handed to the kernel whole, from this one thread, so frames never interleave:
/// a serving helper's captures share one `Output`, each frame after its capture's id
/// (`Serve.prefix`), the two written by one `writev(2)` so the access unit is never copied to
/// join them. Nothing is buffered in user space beyond the queue, which each capture's `Sink`
/// bounds for its own frames (`Backpressure`).
final class Output: @unchecked Sendable {
    private struct Entry {
        let prefix: Data?
        let data: Data
        /// The capture whose frame it is, told once it is written; nil for a FORMAT, an EVENT or
        /// a reply.
        let owner: Sink?
        let video: Bool
        let allowed: (@Sendable () -> Bool)?
        /// A request must receive an answer even when a queued reply now
        /// contains private window titles we can no longer disclose.
        let fallback: Data?
    }

    private let fd: Int32
    private let lock = NSCondition()
    private var queue: [Entry] = []
    private var closed = false
    private var broken = false
    private var finished = false

    /// The reader went away (EPIPE) or the descriptor failed.
    var onBroken: (@Sendable () -> Void)?

    init(fd: Int32) {
        self.fd = fd
    }

    func start() {
        let thread = Thread { [weak self] in self?.run() }
        thread.name = "weave-screen.output"
        thread.qualityOfService = .userInteractive
        thread.start()
    }

    var isBroken: Bool {
        lock.lock(); defer { lock.unlock() }
        return broken
    }

    /// Queues a frame; false once the output is closed or broken.
    @discardableResult
    fileprivate func enqueue(prefix: Data?, _ data: Data, owner: Sink?, video: Bool,
                             allowed: (@Sendable () -> Bool)? = nil, fallback: Data? = nil) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        guard !closed, !broken else { return false }
        queue.append(Entry(prefix: prefix, data: data, owner: owner, video: video, allowed: allowed, fallback: fallback))
        lock.signal()
        return true
    }

    /// A frame that is the helper's own (a serving helper's replies and ENDs), header and all.
    func send(_ frame: Data, allowed: (@Sendable () -> Bool)? = nil, fallback: Data? = nil) {
        enqueue(prefix: nil, frame, owner: nil, video: false, allowed: allowed, fallback: fallback)
    }

    /// No more frames; returns once what is queued has been written (or the descriptor broke).
    func finish() {
        lock.lock()
        closed = true
        lock.signal()
        while !finished { lock.wait() }
        lock.unlock()
    }

    /// Waits until nothing `owner` sent is still queued.
    fileprivate func drain(_ owner: Sink) {
        lock.lock()
        while !broken, !finished, queue.contains(where: { $0.owner === owner }) { lock.wait() }
        lock.unlock()
    }

    private func run() {
        while true {
            lock.lock()
            while queue.isEmpty && !closed { lock.wait() }
            if queue.isEmpty && closed {
                finished = true
                lock.broadcast()
                lock.unlock()
                return
            }
            let next = queue.removeFirst()
            lock.unlock()

            // A complete frame is the smallest cancellable wire unit. Recheck
            // after the queue wait, before writing even its first header byte.
            let allowed = next.allowed?() ?? true
            let data = allowed ? next.data : next.fallback
            let ok = data.map { write(next.prefix, $0) } ?? true

            lock.lock()
            if !ok {
                broken = true
                queue.removeAll()
            }
            // Someone may be draining.
            lock.broadcast()
            lock.unlock()
            if let owner = next.owner {
                owner.written(data.map { $0.count + (next.prefix?.count ?? 0) } ?? 0, ok: ok, video: next.video)
            }
            if !ok {
                onBroken?()
                lock.lock()
                finished = true
                lock.broadcast()
                lock.unlock()
                return
            }
        }
    }

    /// The prefix and the frame, by `writev(2)`; a pipe may take them in parts, so the rest
    /// follows until all of it is written, still from this one thread.
    private func write(_ prefix: Data?, _ data: Data) -> Bool {
        let head = prefix ?? Data()
        return head.withUnsafeBytes { headRaw -> Bool in
            data.withUnsafeBytes { bodyRaw -> Bool in
                var parts: [(UnsafeRawPointer?, Int)] = [(headRaw.baseAddress, headRaw.count), (bodyRaw.baseAddress, bodyRaw.count)]
                parts.removeAll { $0.0 == nil || $0.1 == 0 }
                while !parts.isEmpty {
                    var vectors = parts.map { iovec(iov_base: UnsafeMutableRawPointer(mutating: $0.0), iov_len: $0.1) }
                    let n = writev(fd, &vectors, Int32(vectors.count))
                    if n < 0 {
                        if errno == EINTR { continue }
                        return false
                    }
                    var left = n
                    while left > 0, let first = parts.first {
                        if left >= first.1 {
                            left -= first.1
                            parts.removeFirst()
                        } else {
                            parts[0] = (first.0.map { $0 + left }, first.1 - left)
                            left = 0
                        }
                    }
                }
                return true
            }
        }
    }
}

/// One capture's frames into an `Output`: its id in a serving helper, and the back-pressure rule
/// for its video, so a capture that floods never makes another drop frames.
final class Sink: @unchecked Sendable {
    private let output: Output
    private let prefix: Data?
    private let lock = NSLock()
    private var gate = Backpressure(limit: 2)
    private var closed = false

    /// The queue drained after a drop: the encoder should make a keyframe.
    var onNeedKeyframe: (@Sendable () -> Void)?
    /// The reader went away (EPIPE) or the descriptor failed: the capture should stop.
    var onBroken: (@Sendable () -> Void)?
    let stats: Stats
    /// The capture's id in a serving helper.
    let id: UInt32?

    init(output: Output, id: UInt32?, stats: Stats) {
        self.output = output
        self.id = id
        self.prefix = id.map(Serve.prefix)
        self.stats = stats
    }

    /// A FORMAT or EVENT frame: always queued.
    func sendControl(_ frame: Data, allowed: (@Sendable () -> Bool)? = nil) {
        lock.lock()
        let open = !closed
        lock.unlock()
        if open, !output.enqueue(prefix: prefix, frame, owner: self, video: false, allowed: allowed) { broke() }
    }

    /// A FRAME. False when it was dropped.
    @discardableResult
    func sendVideo(_ frame: Data, keyframe: Bool, allowed: (@Sendable () -> Bool)? = nil) -> Bool {
        lock.lock()
        guard !closed else { lock.unlock(); return false }
        let verdict = gate.offer(keyframe: keyframe)
        lock.unlock()
        if verdict == .drop { stats.add(\.dropped) }
        guard verdict == .enqueue else { return false }
        guard output.enqueue(prefix: prefix, frame, owner: self, video: true, allowed: allowed) else {
            broke()
            return false
        }
        return true
    }

    /// The output thread wrote one of this capture's frames.
    fileprivate func written(_ bytes: Int, ok: Bool, video: Bool) {
        guard ok else { return broke() }
        stats.add(\.bytesOut, bytes)
        guard video else { return }
        lock.lock()
        let askKeyframe = gate.wrote()
        lock.unlock()
        if askKeyframe { onNeedKeyframe?() }
    }

    private func broke() {
        lock.lock()
        let first = !closed
        closed = true
        lock.unlock()
        if first { onBroken?() }
    }

    /// No more frames from this capture; returns once what it queued has been written.
    func finish() {
        lock.lock()
        closed = true
        lock.unlock()
        output.drain(self)
    }
}
