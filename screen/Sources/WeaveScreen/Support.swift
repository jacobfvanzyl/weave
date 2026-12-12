import Foundation

enum Exit: Int32 {
    case ok = 0
    case failure = 1
    case usage = 2
    case permission = 3
    case notFound = 4
}

/// Diagnostics go to stderr; stdout carries only the program's output.
func log(_ message: String) {
    FileHandle.standardError.write(Data(("weave-screen: " + message + "\n").utf8))
}

/// A one-line JSON object on stdout, for `permissions` and `list`.
func printJSON(_ object: Any) {
    guard let data = try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys, .withoutEscapingSlashes]) else { return }
    FileHandle.standardOutput.write(data + Data("\n".utf8))
}

/// A value handed between queues that the type system can't see is used safely: CoreVideo and
/// CoreMedia objects passed on under the owner's lock or once, in order.
struct Unchecked<Value>: @unchecked Sendable {
    let value: Value
    init(_ value: Value) { self.value = value }
}

/// A run-once latch: the first call wins.
final class Once: @unchecked Sendable {
    private let lock = NSLock()
    private var done = false

    func claim() -> Bool {
        lock.lock(); defer { lock.unlock() }
        if done { return false }
        done = true
        return true
    }
}

/// CPU time this process has used (user plus system), in seconds.
func processCPUSeconds() -> Double {
    var usage = rusage()
    getrusage(RUSAGE_SELF, &usage)
    func seconds(_ t: timeval) -> Double { Double(t.tv_sec) + Double(t.tv_usec) / 1_000_000 }
    return seconds(usage.ru_utime) + seconds(usage.ru_stime)
}
