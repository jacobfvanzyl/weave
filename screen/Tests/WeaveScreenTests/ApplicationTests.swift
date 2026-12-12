import Foundation
import ScreenCore
import Testing
@testable import WeaveScreen

/// Exercise the SDK's URL resource and code-signing bridges with one fixed,
/// read-only macOS fixture. Never scan a directory or open an application.
@Suite struct SystemApplicationTests {
    private static let textEdit = URL(fileURLWithPath: "/System/Applications/TextEdit.app", isDirectory: true)

    @Test(.enabled(if: FileManager.default.fileExists(atPath: textEdit.path)))
    func builtInTextEditPassesBothChecks() throws {
        let choice = try #require(ApplicationCatalog.candidate(at: Self.textEdit))
        #expect(choice.url.path == Self.textEdit.path)
        #expect(choice.bundleId.lowercased() == "com.apple.textedit")
        #expect(!choice.name.isEmpty)
        #expect(!choice.signature.isEmpty)
        #expect(ApplicationCatalog.verify(choice))
    }
}

/// Synthetic metadata, snapshots and times. No installed apps, window lists,
/// Launch Services, Accessibility, screen capture or displays.
@Suite struct ApplicationTests {
    private func sample(_ n: Int = 0) -> LocalApplication {
        LocalApplication(url: URL(fileURLWithPath: "/sample/Sample\(n).app", isDirectory: true),
                         executable: URL(fileURLWithPath: "/sample/Sample\(n).app/Contents/MacOS/Sample", isDirectory: false),
                         name: "Sample \(n)", bundleId: "org.sample.app\(n)", signature: Data([1, 2, 3]))
    }

    @Test func onlyRegularApplicationMetadata() throws {
        let info: [String: Any] = ["CFBundlePackageType": "APPL", "CFBundleIdentifier": "org.sample.App",
                                   "CFBundleDisplayName": "Éditeur", "CFBundleExecutable": "Editor"]
        let metadata = try #require(ApplicationCatalog.metadata(info, fallback: "Unknown"))
        #expect(metadata.name == "Éditeur")
        let invalid: [(String, Any)] = [
            ("LSBackgroundOnly", true), ("LSBackgroundOnly", "YES"), ("LSUIElement", 1), ("LSUIElement", "true"),
            ("LSUIElement", "maybe"), ("LSRequiresIPhoneOS", true), ("CFBundlePackageType", "BNDL"),
            ("CFBundleSupportedPlatforms", ["iPhoneOS"]), ("LSMinimumSystemVersion", "999.0"),
            ("CFBundleIdentifier", "com.veezee.weave.dev"), ("CFBundleIdentifier", "com.veezee.Weave"),
            ("CFBundleIdentifier", "com.apple.dock"), ("CFBundleIdentifier", ""), ("CFBundleIdentifier", "x\ny"),
            ("CFBundleDisplayName", " \t"), ("CFBundleDisplayName", "x\ny"), ("CFBundleDisplayName", String(repeating: "é", count: 129)),
            ("CFBundleExecutable", "../Editor"), ("CFBundleExecutable", "/bin/sh"), ("CFBundleExecutable", ".hidden"),
        ]
        for (key, value) in invalid {
            var altered = info
            altered[key] = value
            #expect(ApplicationCatalog.metadata(altered, fallback: "Unknown") == nil, "\(key)")
        }
    }

    @Test func exactApplicationAndBinary() {
        let app = sample()
        let other = sample(1)
        #expect(app.matches(bundle: app.bundleId, path: app.url, binary: app.executable))
        #expect(!app.matches(bundle: other.bundleId, path: app.url, binary: app.executable))
        #expect(!app.matches(bundle: app.bundleId, path: other.url, binary: app.executable))
        #expect(!app.matches(bundle: app.bundleId, path: app.url, binary: other.executable))
        #expect(!app.matches(bundle: nil, path: nil, binary: nil))
        let changed = LocalApplication(url: app.url, executable: app.executable, name: app.name, bundleId: app.bundleId, signature: Data([4]))
        #expect(changed != app)
    }

    @Test func runningCopiesAndReusedProcessesAreNeverNew() {
        let app = sample()
        let now = Date(timeIntervalSince1970: 100)
        var running = RunningApplications()
        #expect(!running.contains(app))
        running.add(pid: 40, bundle: app.bundleId.uppercased(), path: nil, binary: nil)
        running.add(pid: 41, bundle: nil, path: sample(1).url, binary: nil)
        running.add(pid: 42, bundle: nil, path: nil, binary: sample(2).executable)
        #expect(running.contains(app))
        #expect(running.contains(sample(1)))
        #expect(running.contains(sample(2)))
        #expect(!running.contains(sample(3)))
        #expect(!running.isNew(pid: 40, launched: now.addingTimeInterval(1), since: now))
        #expect(!running.isNew(pid: 43, launched: now.addingTimeInterval(-1), since: now))
        #expect(!running.isNew(pid: -1, launched: now, since: now))
        #expect(running.isNew(pid: 43, launched: now.addingTimeInterval(1), since: now))
    }

    @Test func boundedFreshMenusOmitDuplicateApplications() {
        let apps = (0..<300).map(sample)
        let menu = ApplicationMenu([sample()] + apps)
        #expect(menu.items.count == 256)
        #expect(!menu.items.contains(where: { $0.bundleId == sample().bundleId }))
        let ids = Set(menu.items.map(\.id))
        #expect(ids.count == 256)
        #expect(ids.isDisjoint(with: ApplicationMenu(apps).items.map(\.id)))
        #expect(ids.allSatisfy { id in
            guard let uuid = UUID(uuidString: id) else { return false }
            return uuid.uuidString.lowercased() == id && uuid.uuid.6 >> 4 == 4 && uuid.uuid.8 >> 6 == 2
        })
    }

    @Test func scopedSelectionConsumesAllChoicesAndExpires() throws {
        let registry = ApplicationRequests()
        let now = ContinuousClock.now
        let stamp = DesktopReadiness().current
        let menu = ApplicationMenu([sample(), sample(1)], now: now)
        let request = try #require(registry.begin(viewer: 1, id: nil, stamp: stamp, now: now))
        #expect(registry.complete(request, menu: menu, now: now))
        let id = try #require(menu.items.first?.id)
        let other = try #require(registry.begin(viewer: 2, id: id, stamp: stamp, now: now))
        #expect(other.selected == nil)
        let choice = try #require(registry.begin(viewer: 1, id: id, stamp: stamp, now: now + .seconds(59)))
        #expect(choice.selected == sample())
        let replay = try #require(registry.begin(viewer: 1, id: menu.items[1].id, stamp: stamp, now: now + .seconds(59)))
        #expect(replay.selected == nil)
        #expect(!choice.permit.allows())
        let relist = try #require(registry.begin(viewer: 1, id: nil, stamp: stamp, now: now))
        #expect(registry.complete(relist, menu: menu, now: now))
        let expired = try #require(registry.begin(viewer: 1, id: id, stamp: stamp, now: now + .seconds(60)))
        #expect(expired.selected == nil)
    }

    @Test func cancellationAndLateCompletions() throws {
        let registry = ApplicationRequests()
        let readiness = DesktopReadiness()
        let stamp = readiness.current
        let menu = ApplicationMenu([sample()])
        let id = try #require(menu.items.first?.id)
        let old = try #require(registry.begin(viewer: 1, id: nil, stamp: stamp))
        registry.forget(1)
        let replacement = try #require(registry.begin(viewer: 1, id: nil, stamp: stamp))
        #expect(!old.permit.allows())
        #expect(!registry.complete(old, menu: menu))
        #expect(registry.complete(replacement, menu: menu))
        #expect(!registry.complete(replacement, menu: menu))
        let pending = try #require(registry.begin(viewer: 2, id: nil, stamp: stamp))
        registry.clear(pendingOnly: true)
        #expect(!pending.permit.allows())
        #expect(replacement.permit.allows())
        let choice = try #require(registry.begin(viewer: 1, id: id, stamp: stamp))
        #expect(choice.selected == sample())
        registry.forget(1)
        #expect(!choice.permit.allows())
        #expect(!registry.complete(choice))
        let relist = try #require(registry.begin(viewer: 1, id: nil, stamp: stamp))
        #expect(registry.complete(relist, menu: menu))
        let afterResize = try #require(registry.begin(viewer: 1, id: id, stamp: readiness.resize(generation: 1)))
        #expect(afterResize.selected == nil)
        registry.clear()
        #expect(!afterResize.permit.allows())
    }

    @Test func unresponsiveWorkerAndCapacity() throws {
        let registry = ApplicationRequests()
        let stamp = DesktopReadiness().current
        let now = ContinuousClock.now
        for viewer: UInt64 in 1...16 {
            #expect(registry.begin(viewer: viewer, id: nil, stamp: stamp, now: now) != nil)
        }
        #expect(registry.begin(viewer: 17, id: nil, stamp: stamp, now: now) == nil)
        let failed = registry.expire(now: now + .seconds(6))
        #expect(failed.count == 16)
        #expect(failed.allSatisfy { !$0.permit.allows() })
        let open = try #require(registry.begin(viewer: 1, id: "stale", stamp: stamp, now: now))
        #expect(registry.expire(now: now + .seconds(7)).isEmpty)
        #expect(registry.expire(now: now + .seconds(8)).first === open)
        #expect(!registry.complete(open))
    }

    @Test func onlyOneNewStableMainWindow() {
        let before = ApplicationWindow.Snapshot(ids: [1, 2], owners: [20], visible: [])
        func first(_ ids: [UInt32], main: UInt32?) -> ApplicationWindow.Selection.Outcome {
            var selection = ApplicationWindow.Selection(previous: before)
            return selection.observe(ids, main: main)
        }
        #expect(first([], main: nil) == .wait)
        #expect(first([1], main: 1) == .reject)
        #expect(first([3, 4], main: 3) == .reject)
        #expect(first([3], main: 4) == .reject)
        var pending = ApplicationWindow.Selection(previous: before)
        #expect(pending.observe([3], main: nil) == .wait)
        #expect(pending.observe([4], main: 4) == .reject)
        var stable = ApplicationWindow.Selection(previous: before)
        #expect(stable.observe([3], main: nil) == .wait)
        #expect(stable.observe([3], main: 3) == .wait)
        #expect(stable.observe([3], main: 3) == .ready(3))
        #expect(stable.observe([], main: nil) == .reject)
    }
}
