import CoreMedia
import CoreVideo
import Foundation
import IOSurface
import ScreenCore
import SurfacePort

/// `--surfaces` (WVE-236, the local path): each captured frame's IOSurface, handed to the weave
/// app on this Mac without a copy and without a codec, so the app shows the window in a layer of
/// its own where the Block is.
///
/// The helper checks in a Mach service of its own (`SurfaceService.name`) with launchd, in the
/// person's login session, which the Host and the app share; the Host tells the app its name,
/// the app looks it up and subscribes with a receive right, and every frame after that goes to
/// it as a Mach port for the surface (`IOSurfaceCreateMachPort`). Nothing waits on the app: a
/// subscriber whose queue is full misses the frame, and one that's gone is forgotten.
///
/// The messages are in `Sources/SurfacePort`, which the app's core mirrors.
final class Surfaces: @unchecked Sendable {
    let service: String
    private let port: mach_port_t
    private let stats: Stats
    private let access: DeliveryPermit
    private let announced = Once()
    private let lock = NSLock()
    // Under `lock`.
    private var subscribers: [mach_port_t] = []
    private var hold = SurfaceHold<Unchecked<Held>>(count: SurfaceService.held)
    private var sequence: UInt64 = 0
    private var stopped = false
    private var paused = false
    private var missedReplay = false

    struct Held {
        let buffer: CVPixelBuffer
        let sequence: UInt64
        let captured: UInt64
    }

    private init(service: String, port: mach_port_t, stats: Stats, access: DeliveryPermit) {
        self.service = service
        self.port = port
        self.stats = stats
        self.access = access
    }

    /// Checks in this capture's service and waits for subscribers; why not, if it can't.
    static func start(stats: Stats, capture: UInt32?, access: DeliveryPermit) -> Result<Surfaces, Failure> {
        let name = SurfaceService.name(pid: getpid(), capture: capture)
        var port: mach_port_t = 0
        let kr = wsp_check_in(name, &port)
        guard kr == KERN_SUCCESS else {
            return .failure(Failure(message: "couldn't offer surfaces: bootstrap_check_in failed (\(kr))"))
        }
        let surfaces = Surfaces(service: name, port: port, stats: stats, access: access)
        let thread = Thread { surfaces.acceptSubscribers() }
        thread.name = "weave-screen.surfaces"
        thread.start()
        return .success(surfaces)
    }

    struct Failure: Error {
        let message: String
    }

    /// A resize can pause delivery while the first announcement is queued.
    /// Retry after the mode change, claiming only at actual delivery.
    func announce(to sink: Sink) {
        sink.sendControl(Wire.eventFrame(.surfaces(service: service, error: nil)), allowed: { [access, announced] in
            access.allows() && announced.claim()
        })
    }

    /// Whether anyone takes the surfaces now.
    var subscribed: Bool {
        lock.lock()
        defer { lock.unlock() }
        return !subscribers.isEmpty
    }

    /// Capture queue. True admits this frame to the encoder too, if requested.
    /// Each subsequent delivery, including a replay, must check again.
    @discardableResult
    func send(_ buffer: CVPixelBuffer, pts: CMTime, alsoEncoding: Bool = false) -> Bool {
        let seconds = CMTimeGetSeconds(pts)
        let captured = seconds.isFinite && seconds > 0 ? UInt64(seconds * 1_000_000) : 0
        lock.lock()
        let held = Held(buffer: buffer, sequence: sequence + 1, captured: captured)
        guard !stopped, !paused else {
            lock.unlock()
            return false
        }
        // A buffer without a shareable surface may still go to VideoToolbox.
        // There is no local handoff in that case, so check admission here.
        guard let surface = CVPixelBufferGetIOSurface(buffer)?.takeUnretainedValue() else {
            lock.unlock()
            return alsoEncoding && access.allows()
        }
        guard sendLocked(held, surface: surface) else {
            lock.unlock()
            return false
        }
        sequence = held.sequence
        // Released outside the lock, as their last reference may free a surface.
        let released = hold.keep(Unchecked(held))
        missedReplay = false
        lock.unlock()
        _ = released
        // If access changed between two sends, keep the first subscriber's
        // buffer alive as usual but do not admit the frame for encoding.
        return !access.invalidated
    }

    /// A subscriber can join during another display's mode change. A still
    /// window might not produce another frame when the arrangement settles.
    func replayIfNeeded() {
        lock.withLock {
            guard missedReplay, !stopped, !paused, let held = hold.newest?.value,
                  let surface = CVPixelBufferGetIOSurface(held.buffer)?.takeUnretainedValue() else { return }
            if sendLocked(held, surface: surface) { missedReplay = false }
        }
    }

    /// Between display modes, keep subscribers but discard the old picture.
    func pause() {
        let released = lock.withLock {
            paused = true
            return hold.clear()
        }
        _ = released
    }

    func resume() {
        lock.withLock { paused = false }
    }

    /// Stops taking subscribers and lets go of everything.
    func stop() {
        lock.lock()
        guard !stopped else { lock.unlock(); return }
        stopped = true
        let gone = subscribers
        subscribers = []
        let released = hold.clear()
        lock.unlock()
        gone.forEach { wsp_release($0) }
        wsp_destroy(port)
        _ = released
    }

    /// One fresh check per Mach send. A frame awaiting the first subscriber
    /// needs permission for retention and a new check at replay.
    private func sendLocked(_ held: Held, surface: IOSurfaceRef) -> Bool {
        guard !subscribers.isEmpty else { return access.allows() }
        var allowed = false
        subscribers.removeAll { subscriber in
            var kr = KERN_FAILURE
            guard access.whileAllowed({
                kr = wsp_send_surface(subscriber, surface, held.sequence, held.captured)
            }) else { return false }
            allowed = true
            switch kr {
            case KERN_SUCCESS:
                stats.add(\.surfaces)
                return false
            case MACH_SEND_TIMED_OUT, MACH_SEND_NO_BUFFER:
                stats.add(\.surfacesMissed)
                return false
            default:
                // The app let go of its port, or quit.
                wsp_release(subscriber)
                log("a surfaces subscriber left (\(kr))")
                return true
            }
        }
        return allowed
    }

    /// Its own thread: each subscriber, as it comes, is sent the newest frame at once, as a still
    /// window sends no other.
    private func acceptSubscribers() {
        while true {
            var subscriber: mach_port_t = 0
            let kr = wsp_next_subscriber(port, &subscriber)
            guard kr == KERN_SUCCESS else { return }
            lock.lock()
            if stopped {
                lock.unlock()
                wsp_release(subscriber)
                return
            }
            subscribers.append(subscriber)
            // A new subscriber may arrive long after the last frame. Permission,
            // lock state and display identity must still hold at replay time.
            if !paused, let newest = hold.newest?.value,
               let surface = CVPixelBufferGetIOSurface(newest.buffer)?.takeUnretainedValue() {
                let delivered = access.whileAllowed {
                    _ = wsp_send_surface(subscriber, surface, newest.sequence, newest.captured)
                }
                if !delivered { missedReplay = true }
            }
            let count = subscribers.count
            lock.unlock()
            log("a surfaces subscriber joined (\(count) now)")
        }
    }
}
