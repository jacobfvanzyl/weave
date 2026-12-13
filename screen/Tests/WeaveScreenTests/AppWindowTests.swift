import Foundation
import ScreenCore
import Testing
@testable import WeaveScreen

/// No display, AX element, running application, privacy permission or SCStream.
/// A simulated stage makes the ownership and cancellation boundaries observable.
@MainActor
@Suite struct AppWindowTests {
    @MainActor private final class Pause {
        var waiting: CheckedContinuation<Void, Never>?

        func hold() async {
            await withCheckedContinuation { waiting = $0 }
        }

        func reach() async throws {
            let deadline = ContinuousClock.now + .seconds(3)
            while waiting == nil, .now < deadline { try await Task.sleep(for: .milliseconds(2)) }
            try #require(waiting != nil)
        }

        func resume() {
            waiting?.resume()
            waiting = nil
        }
    }

    private final class SyntheticStage: AppWindowStage, KeptPlacement {
        let displayID: UInt32
        nonisolated let membership = DeliveryPermit()
        nonisolated let displayPause = DisplayPause()
        var valid: Bool { membership.allows() }
        var sizes: [PixelSize] = []
        var verifications = 0
        var verifying: Pause?
        func recheckPlacement() async {
            #expect(!Task.isCancelled && displayPause.active)
            verifications += 1
            await verifying?.hold()
        }

        var releases = 0
        var restored = true
        var resizing: Pause?
        var returning: Pause?
        var lost: (@Sendable () -> Void)?

        init(displayID: UInt32) { self.displayID = displayID }

        nonisolated func permitsDelivery() -> Bool { membership.allows() }

        func resize(box: PixelSize, scale: Double?) async -> Stage.Placed? {
            await resizing?.hold()
            guard !Task.isCancelled, valid else { return nil }
            sizes.append(box)
            let plan = VirtualLayout.plan(box: box, scale: VirtualLayout.displayScale(scale), menuBar: 30)
            return Stage.Placed(displayID: displayID, pixels: plan.displayPixels, scale: plan.scale,
                                window: plan.window, fitted: !plan.limited)
        }

        func release() async -> Bool {
            releases += 1
            membership.revoke()
            await returning?.hold()
            return restored
        }
    }

    @MainActor private final class Fixture {
        var stages: [SyntheticStage] = []
        var preparing: Pause?
        var fail: AppWindowFailure?
        var lifetime: DeliveryPermit?

        func make() -> AppWindows {
            AppWindows { _, lifetime, lost in
                self.lifetime = lifetime
                if let fail = self.fail { throw fail }
                let stage = SyntheticStage(displayID: UInt32(100 + self.stages.count))
                stage.lost = lost
                self.stages.append(stage)
                await self.preparing?.hold()
                return stage
            }
        }
    }

    private func binding(_ number: UInt32, pid: Int32 = 42, token: UInt32? = nil) throws -> WindowBinding {
        let hex = String(format: "%032x", token ?? number)
        return try #require(WindowBinding(window: number, pid: pid, binding: hex))
    }

    private func options(_ binding: WindowBinding) -> CaptureOptions {
        var options = CaptureOptions(window: binding.window)
        options.pid = binding.pid
        options.binding = binding
        options.box = PixelSize(width: 1200, height: 800)
        options.virtualDisplay = true
        options.surfaces = true
        options.encode = false
        return options
    }

    @Test func addingAnotherDisplayPausesTheViewThroughVerificationAndDoesNotRevokeIt() async throws {
        let fixture = Fixture()
        let windows = fixture.make()
        let first = try binding(1)
        try await windows.keep(first).value.get()
        let view = try #require(try windows.begin(1, options: options(first)).get())
        let permit = view.captureAccess()
        let stage = try #require(fixture.stages.first)
        let arrangement = WindowArrangement()
        arrangement.register(stage)
        let verification = Pause()
        stage.verifying = verification
        #expect(permit.allows() && view.permitsInput())
        let change = Task { @MainActor in
            await arrangement.change {
                #expect(!permit.allows())
                #expect(!view.permitsInput() && !view.permitsDelivery())
                #expect(!permit.invalidated)
                #expect(windows.listed() == [1: first])
            }
        }
        try await verification.reach()
        #expect(!permit.allows() && !view.permitsInput())
        permit.pause()
        verification.resume()
        await change.value
        #expect(!permit.invalidated && !permit.allows())
        permit.resume()
        #expect(permit.allows() && view.permitsInput())
        #expect(stage.verifications == 1)
        windows.end(1, window: 1, view: view)
        try await windows.release(first).value.get()
    }

    @Test func streamStartsWaitForPlacementButFramesAndInputNeverWait() async throws {
        let fixture = Fixture()
        let windows = fixture.make()
        let key = try binding(1)
        try await windows.keep(key).value.get()
        let view = try #require(try windows.begin(1, options: options(key)).get())
        let permit = view.captureAccess()
        let display = view.displayPause
        display.begin()
        let start = Task { await permit.whenStable() }
        let cancelled = Task { await permit.whenStable() }
        let stopped = view.captureAccess()
        let stop = Task { await stopped.whenStable() }
        try await Task.sleep(for: .milliseconds(30))
        #expect(!permit.allows() && !view.permitsInput() && !permit.invalidated)
        cancelled.cancel()
        stopped.revoke()
        #expect(await cancelled.value == false)
        #expect(await stop.value == false)
        display.end()
        #expect(await start.value)
        #expect(permit.allows() && view.permitsInput())
        windows.stop(1)
        #expect(!permit.allows() && !view.assignmentEnded)
        windows.end(1, window: 1, view: view)
        let next = try #require(try windows.begin(2, options: options(key)).get())
        let lost = next.captureAccess()
        display.begin()
        let restart = Task { await lost.whenStable() }
        next.invalidate()
        display.end()
        #expect(await restart.value == false)
        #expect(next.assignmentEnded)
        windows.end(2, window: 1, view: next)
        try await windows.release(key).value.get()
    }

    @Test func revocationDuringAnotherDisplayChangeIsFinal() async throws {
        let fixture = Fixture()
        let windows = fixture.make()
        let key = try binding(1)
        try await windows.keep(key).value.get()
        let view = try #require(try windows.begin(1, options: options(key)).get())
        let permit = view.captureAccess()
        let arrangement = WindowArrangement()
        let stage = try #require(fixture.stages.first)
        arrangement.register(stage)
        await arrangement.change {
            #expect(!permit.allows())
            stage.membership.revoke()
        }
        #expect(!permit.allows() && permit.invalidated)
        #expect(!view.permitsInput())
        #expect(windows.listed().isEmpty)
        windows.end(1, window: 1, view: view)
        try await windows.release(key).value.get()
    }

    @Test func changesSerializeAndEvenACancelledOperationSettlesItsSiblings() async throws {
        let arrangement = WindowArrangement()
        let first = SyntheticStage(displayID: 1)
        let second = SyntheticStage(displayID: 2)
        arrangement.register(first)
        arrangement.register(second)
        let entered = Pause()
        let original = Task { @MainActor in
            try await arrangement.change(except: first) {
                #expect(!first.displayPause.active && second.displayPause.active)
                await entered.hold()
                try Task.checkCancellation()
            }
        }
        try await entered.reach()
        let next = Task { @MainActor in
            await arrangement.change(except: second) {
                #expect(first.displayPause.active && !second.displayPause.active)
                #expect(second.verifications == 1)
                arrangement.forget(second)
            }
        }
        await Task.yield()
        original.cancel()
        entered.resume()
        do {
            try await original.value
            Issue.record("The cancelled operation completed.")
        } catch is CancellationError {}
        await next.value
        #expect(!first.displayPause.active && !second.displayPause.active)
        await arrangement.change {}
        #expect(first.verifications == 2 && second.verifications == 1)
    }

    @Test func repliesContainOnlyTheHelperContract() throws {
        let permissions = Permissions.serving(["accessibility": false, "screenRecording": true])
        #expect(permissions == ["appWindows": true, "accessibility": false, "screenRecording": true])
        #expect(try JSONDecoder().decode([String: Bool].self, from: Server.appReply(.success(()))) == ["ok": true])
        for failure in [AppWindowFailure.busy, .unavailable, .cancelled, .init(.usage, "Invalid"), .init(.permission, "Denied")] {
            let data = Server.appReply(.failure(failure))
            let object = try #require(try JSONSerialization.jsonObject(with: data) as? [String: Any])
            #expect(object.count == 2)
            #expect(object["code"] as? Int32 == failure.code.rawValue && failure.code.rawValue != 0)
            #expect(object["error"] as? String == failure.message)
        }
    }

    @Test func firstPlacementStartsAtTheOriginalScaleWithinTheDisplayLimits() {
        let size = CGSize(width: 823, height: 723)
        #expect(KeptWindow.initialBox(size: size, scale: 1) == PixelSize(width: 823, height: 723))
        #expect(KeptWindow.initialBox(size: size, scale: 2) == PixelSize(width: 1646, height: 1446))
        #expect(KeptWindow.initialBox(size: .init(width: 40, height: 42), scale: 3) == PixelSize(width: 200, height: 200))
        #expect(KeptWindow.initialBox(size: .init(width: 9000, height: CGFloat.greatestFiniteMagnitude), scale: 2)
                == PixelSize(width: 8192, height: 8192))
        for side in [CGFloat.nan, .infinity, -.infinity, -500, 0, 39] {
            #expect(KeptWindow.initialBox(size: .init(width: 100, height: side), scale: 1) == nil)
        }
    }

    @Test func membershipRequiresTheRetainedElementOwnerAndEntireVisibleWindow() throws {
        let key = try binding(9)
        let display = CGRect(x: -1200, y: 900, width: 1200, height: 800)
        let original = Windows.Live(pid: 42, layer: 0, title: "one", bounds: display.insetBy(dx: 30, dy: 30), onScreen: true)
        func matches(_ live: Windows.Live?, element: UInt32? = 9, area: CGRect? = nil) -> Bool {
            KeptWindow.matches(key, live: live, elementID: element, display: area ?? display)
        }
        #expect(matches(original))
        #expect(!matches(nil))
        #expect(!matches(original, element: nil))
        #expect(!matches(original, element: 10))
        #expect(!matches(original, area: .zero))
        #expect(!matches(original, area: .infinite))
        var changed = original
        changed.title = "two"
        #expect(matches(changed))
        changed.pid = 99
        #expect(!matches(changed))
        changed = original
        changed.onScreen = false
        #expect(!matches(changed))
        changed = original
        changed.layer = 1
        #expect(!matches(changed))
        changed = original
        changed.bounds.origin.x -= 31
        #expect(!matches(changed))
        changed.bounds = .zero
        #expect(!matches(changed))
    }

    @Test func twoWindowsOfOneAppKeepSeparateDisplaysAcrossViews() async throws {
        let fixture = Fixture()
        let windows = fixture.make()
        let first = try binding(1)
        let second = try binding(2)
        try await windows.keep(first).value.get()
        try await windows.keep(first).value.get()
        try await windows.keep(second).value.get()
        #expect(fixture.stages.count == 2)
        #expect(windows.listed() == [1: first, 2: second])
        #expect(fixture.stages.allSatisfy { $0.sizes.isEmpty && $0.releases == 0 })
        let view = try #require(try windows.begin(1, options: options(first)).get())
        let other = try #require(try windows.begin(2, options: options(second)).get())
        #expect(await view.ready() && other.permitsDelivery())
        let small = PixelSize(width: 920, height: 540)
        let large = PixelSize(width: 1680, height: 1050)
        #expect(await view.resize(box: small, scale: 1)?.displayID == 100)
        #expect(await other.resize(box: large, scale: 2)?.displayID == 101)
        windows.stop(1)
        #expect(!view.permitsDelivery())
        let reopen = try #require(try windows.begin(3, options: options(first)).get())
        windows.end(1, window: 1, view: view)
        #expect(await reopen.ready())
        #expect(await reopen.resize(box: large, scale: 2)?.displayID == 100)
        windows.end(3, window: 1, view: reopen)
        #expect(fixture.stages[0].sizes == [small, large])
        #expect(fixture.stages[1].sizes == [large])
        #expect(fixture.stages[0].releases == 0)
        #expect(windows.listed() == [1: first, 2: second])
        try await windows.release(first).value.get()
        try await windows.release(first).value.get()
        #expect(fixture.stages.map(\.releases) == [1, 0])
        #expect(other.permitsDelivery())
        #expect(windows.listed() == [2: second])
        windows.end(2, window: 2, view: other)
        for task in windows.shutdown() { try await task.value.get() }
        #expect(fixture.stages.map(\.releases) == [1, 1])
        #expect(windows.listed().isEmpty)
        #expect(throws: AppWindowFailure.self) { try windows.begin(4, options: CaptureOptions(window: 3)).get() }
    }

    @Test func ordinaryCapturesCanOverlapButCannotStealAnAssignment() async throws {
        let fixture = Fixture()
        let windows = fixture.make()
        let key = try binding(8)
        var plain = CaptureOptions(window: 8)
        #expect(try windows.begin(1, options: plain).get() == nil)
        plain.virtualDisplay = true
        #expect(try windows.begin(2, options: plain).get() == nil)
        windows.end(1, window: 8, view: nil)
        await #expect(throws: AppWindowFailure.busy) { try await windows.keep(key).value.get() }
        windows.end(2, window: 8, view: nil)
        #expect(throws: AppWindowFailure.unavailable) { try windows.begin(3, options: options(key)).get() }
        try await windows.keep(key).value.get()
        for virtual in [false, true] {
            plain.virtualDisplay = virtual
            #expect(throws: AppWindowFailure.busy) { try windows.begin(4, options: plain).get() }
        }
        let sameNumber = try binding(8, token: 90)
        let otherOwner = try binding(8, pid: 33)
        let otherNumber = try binding(9, token: 8)
        for wrong in [sameNumber, otherOwner, otherNumber] {
            await #expect(throws: AppWindowFailure.self) { try await windows.keep(wrong).value.get() }
            #expect(throws: AppWindowFailure.unavailable) { try windows.begin(5, options: options(wrong)).get() }
        }
        var invalid = options(key)
        invalid.virtualDisplay = false
        #expect(throws: AppWindowFailure.unavailable) { try windows.begin(5, options: invalid).get() }
        let view = try #require(try windows.begin(5, options: options(key)).get())
        #expect(throws: AppWindowFailure.busy) { try windows.begin(6, options: options(key)).get() }
        windows.end(5, window: 8, view: view)
        try await windows.release(key).value.get()
        try await windows.keep(sameNumber).value.get()
        fixture.stages[0].lost?()
        try await windows.release(key).value.get()
        #expect(windows.listed() == [8: sameNumber])
        #expect(fixture.stages.map(\.releases) == [1, 0])
        try await windows.release(sameNumber).value.get()
        await #expect(throws: AppWindowFailure.unavailable) { try await windows.keep(key).value.get() }
        #expect(try windows.begin(7, options: plain).get() == nil)
        windows.end(7, window: 8, view: nil)
    }

    @Test func releaseAndShutdownCancelSetupAndAwaitLateRollbacks() async throws {
        for shutdown in [false, true] {
            let key = try binding(71)
            let fixture = Fixture()
            let gate = Pause()
            fixture.preparing = gate
            let windows = fixture.make()
            let first = windows.keep(key)
            let duplicate = windows.keep(key)
            try await gate.reach()
            #expect(fixture.stages.count == 1)
            #expect(windows.listed().isEmpty)
            #expect(throws: AppWindowFailure.self) { try windows.begin(7, options: CaptureOptions(window: 71)).get() }
            #expect(throws: AppWindowFailure.self) { try windows.begin(7, options: options(key)).get() }
            let cleanup = shutdown ? windows.shutdown() : [windows.release(key)]
            #expect(fixture.lifetime?.allows() == false)
            let repeated = windows.release(key)
            gate.resume()
            await #expect(throws: AppWindowFailure.self) { try await first.value.get() }
            await #expect(throws: AppWindowFailure.self) { try await duplicate.value.get() }
            for task in cleanup { try await task.value.get() }
            try await repeated.value.get()
            #expect(fixture.stages.map(\.releases) == [1])
            #expect(windows.listed().isEmpty)
            #expect(windows.shutdown().isEmpty)
        }
    }

    @Test func releaseRevokesPendingDeliveryAndWaitsForTheOriginalFrame() async throws {
        let key = try binding(18)
        let fixture = Fixture()
        let windows = fixture.make()
        try await windows.keep(key).value.get()
        let stage = try #require(fixture.stages.first)
        let gate = Pause()
        stage.returning = gate
        let view = try #require(try windows.begin(4, options: options(key)).get())
        let capture = Task {
            try? await Task.sleep(for: .seconds(10))
            windows.end(4, window: 18, view: view)
        }
        view.starting(capture)
        let release = windows.release(key)
        #expect(!view.permitsDelivery())
        #expect(windows.listed().isEmpty)
        try await gate.reach()
        #expect(capture.isCancelled && view.finished)
        #expect(throws: AppWindowFailure.busy) { try windows.begin(1, options: CaptureOptions(window: 18)).get() }
        let duplicate = windows.release(key)
        gate.resume()
        try await release.value.get()
        try await duplicate.value.get()
        #expect(stage.releases == 1)
        #expect(!view.permitsInput())
        #expect(try windows.begin(1, options: CaptureOptions(window: 18)).get() == nil)
        windows.end(1, window: 18, view: nil)
    }

    @Test func disconnectDuringResizeFinishesTheModeWithoutReleasingTheWindow() async throws {
        let fixture = Fixture()
        let windows = fixture.make()
        let key = try binding(44)
        try await windows.keep(key).value.get()
        let stage = try #require(fixture.stages.first)
        let gate = Pause()
        stage.resizing = gate
        let view = try #require(try windows.begin(7, options: options(key)).get())
        let box = PixelSize(width: 1500, height: 976)
        let capture = Task {
            let placed = await view.resize(box: box, scale: 2)
            #expect(placed == nil)
            windows.end(7, window: 44, view: view)
        }
        view.starting(capture)
        try await gate.reach()
        windows.stop(7)
        gate.resume()
        await capture.value
        #expect(stage.sizes == [box])
        #expect(stage.releases == 0)
        #expect(windows.listed() == [44: key])
        try await windows.release(key).value.get()
    }

    @Test func explicitReleaseCancelsAnAdmittedResizeBeforeRestoring() async throws {
        let fixture = Fixture()
        let windows = fixture.make()
        let key = try binding(44)
        try await windows.keep(key).value.get()
        let stage = try #require(fixture.stages.first)
        let gate = Pause()
        stage.resizing = gate
        let view = try #require(try windows.begin(7, options: options(key)).get())
        let capture = Task {
            let placed = await view.resize(box: .init(width: 1024, height: 768), scale: 1)
            #expect(placed == nil)
            windows.end(7, window: 44, view: view)
        }
        view.starting(capture)
        try await gate.reach()
        let release = windows.release(key)
        #expect(!view.permitsDelivery())
        let deadline = ContinuousClock.now + .seconds(1)
        while !capture.isCancelled, .now < deadline { try await Task.sleep(for: .milliseconds(2)) }
        #expect(capture.isCancelled)
        gate.resume()
        await capture.value
        try await release.value.get()
        #expect(stage.sizes.isEmpty)
        #expect(stage.releases == 1)
    }

    @Test func aLostWindowCannotRecoverOnALateStartOrAnIdempotentKeep() async throws {
        let fixture = Fixture()
        let windows = fixture.make()
        let key = try binding(8)
        try await windows.keep(key).value.get()
        let stage = try #require(fixture.stages.first)
        let view = try #require(try windows.begin(1, options: options(key)).get())
        stage.membership.revoke()
        #expect(!view.permitsDelivery())
        #expect(!view.permitsInput())
        #expect(!(await view.ready()))
        #expect(await view.resize(box: .init(width: 500, height: 300), scale: 1) == nil)
        await #expect(throws: AppWindowFailure.unavailable) { try await windows.keep(key).value.get() }
        let task = Task {
            try? await Task.sleep(for: .seconds(10))
            windows.end(1, window: 8, view: view)
        }
        view.starting(task)
        try await windows.release(key).value.get()
        #expect(task.isCancelled)
        #expect(stage.sizes.isEmpty && stage.releases == 1)
        #expect(fixture.stages.count == 1)
    }

    @Test func aPermissionLossAlsoRevokesParkedWindowsUntilAFreshChoice() async throws {
        let fixture = Fixture()
        let windows = fixture.make()
        let active = try binding(1)
        let parked = try binding(2)
        try await windows.keep(active).value.get()
        try await windows.keep(parked).value.get()
        let view = try #require(try windows.begin(1, options: options(active)).get())
        #expect(view.permitsDelivery())
        // Even if the synthetic target still answers, a negative check on
        // another queue permanently ends its original grant.
        view.invalidate()
        #expect(!view.permitsDelivery())
        windows.revokeAll()
        #expect(windows.listed().isEmpty)
        windows.end(1, window: active.window, view: view)
        for key in [active, parked] {
            try await windows.release(key).value.get()
            await #expect(throws: AppWindowFailure.unavailable) { try await windows.keep(key).value.get() }
        }
        #expect(fixture.stages.map(\.releases) == [1, 1])
        let fresh = try binding(1, token: 3)
        try await windows.keep(fresh).value.get()
        #expect(windows.listed() == [1: fresh])
        try await windows.release(fresh).value.get()
    }

    @Test func aStuckViewCannotHoldTheWindowOrAffectANewerBorrow() async throws {
        let fixture = Fixture()
        let windows = fixture.make()
        let original = try binding(15)
        try await windows.keep(original).value.get()
        // The simulated driver never signals completion.
        let old = try #require(try windows.begin(2, options: options(original)).get())
        try await windows.release(original).value.get()
        #expect(old.finished && !old.permitsInput() && !old.permitsDelivery())
        let replacement = try binding(15, token: 16)
        try await windows.keep(replacement).value.get()
        let current = try #require(try windows.begin(2, options: options(replacement)).get())
        windows.end(2, window: 15, view: old)
        #expect(current.permitsDelivery())
        #expect(throws: AppWindowFailure.busy) { try windows.begin(3, options: options(replacement)).get() }
        windows.end(2, window: 15, view: current)
        try await windows.release(replacement).value.get()
        #expect(fixture.stages.map(\.releases) == [1, 1])
    }

    @Test func lossOfIdentityEndsTheCaptureAndNeverRecreatesTheWindow() async throws {
        for active in [false, true] {
            let key = try binding(6)
            let fixture = Fixture()
            let windows = fixture.make()
            try await windows.keep(key).value.get()
            let stage = try #require(fixture.stages.first)
            if active {
                let view = try #require(try windows.begin(12, options: options(key)).get())
                let capture = Task {
                    try? await Task.sleep(for: .seconds(10))
                    windows.end(12, window: 6, view: view)
                }
                view.starting(capture)
                stage.lost?()
                #expect(!view.permitsDelivery())
                await capture.value
                #expect(capture.isCancelled)
            } else {
                // A parked window can disappear without any control, frames
                // or list requests. Let only the idle watch observe this.
                stage.membership.revoke()
            }
            // The capture finishes before asynchronous frame restoration.
            let deadline = ContinuousClock.now + .seconds(3)
            while stage.releases == 0, .now < deadline { try await Task.sleep(for: .milliseconds(25)) }
            #expect(stage.releases == 1)
            #expect(windows.listed().isEmpty)
            #expect(throws: AppWindowFailure.unavailable) { try windows.begin(13, options: options(key)).get() }
            await #expect(throws: AppWindowFailure.self) { try await windows.keep(key).value.get() }
            #expect(fixture.stages.count == 1)
            try await windows.release(key).value.get()
        }
    }

    @Test func boundedSetupCapacityAndFailedRestoresDoNotLeakClaims() async throws {
        let key = try binding(1)
        let waiting = AppWindows(setupLimit: .milliseconds(40)) { _, _, _ in
            try await Task.sleep(for: .seconds(30))
            throw AppWindowFailure.unavailable
        }
        await #expect(throws: AppWindowFailure.cancelled) { try await waiting.keep(key).value.get() }
        #expect(waiting.shutdown().isEmpty)
        let fixture = Fixture()
        let windows = fixture.make()
        fixture.fail = .init(.permission, "Denied")
        await #expect(throws: AppWindowFailure.self) { try await windows.keep(key).value.get() }
        #expect(try windows.begin(100, options: CaptureOptions(window: 1)).get() == nil)
        windows.end(100, window: 1, view: nil)
        fixture.fail = nil
        for n in 1...AppWindows.limit { try await windows.keep(binding(UInt32(n), token: UInt32(n + 100))).value.get() }
        await #expect(throws: AppWindowFailure.self) { try await windows.keep(binding(100)).value.get() }
        let first = try #require(fixture.stages.first)
        first.restored = false
        let original = try binding(1, token: 101)
        await #expect(throws: AppWindowFailure.self) { try await windows.release(original).value.get() }
        #expect(first.releases == 1)
        try await windows.keep(binding(100)).value.get()
        for task in windows.shutdown() { try await task.value.get() }
        #expect(fixture.stages.allSatisfy { $0.releases == 1 })
    }

    @Test func aPauseCanNeverReauthorizeRevokedDelivery() {
        let permit = DeliveryPermit()
        permit.pause()
        #expect(!permit.allows())
        #expect(!permit.invalidated)
        permit.resume()
        #expect(permit.allows())
        permit.pause()
        permit.revoke()
        permit.resume()
        #expect(permit.invalidated && !permit.allows())
    }
}
