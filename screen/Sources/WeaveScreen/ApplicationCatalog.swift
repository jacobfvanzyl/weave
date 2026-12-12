import Foundation
import Security
import ScreenCore

/// Never carried over the wire. Checking a new static code object on each
/// selection also detects an in-place update between listing and launch.
struct LocalApplication: Equatable, Sendable {
    let url: URL
    let executable: URL
    let name: String
    let bundleId: String
    let signature: Data

    func matches(bundle: String?, path: URL?, binary: URL?) -> Bool {
        bundle == bundleId && path?.path == url.path && binary?.path == executable.path
    }
}

/// Take one snapshot per action. Reading the same NSRunningApplication's
/// metadata for each installed app can stall input on a large Mac.
struct RunningApplications {
    private var bundles: Set<String> = []
    private var paths: Set<String> = []
    private var processes: Set<pid_t> = []

    mutating func add(pid: pid_t, bundle: String?, path: URL?, binary: URL?) {
        processes.insert(pid)
        if let bundle { bundles.insert(bundle.lowercased()) }
        if let path { paths.insert(path.path) }
        if let binary { paths.insert(binary.path) }
    }

    func contains(_ app: LocalApplication) -> Bool {
        bundles.contains(app.bundleId.lowercased()) || paths.contains(app.url.path) || paths.contains(app.executable.path)
    }

    func isNew(pid: pid_t, launched: Date, since request: Date) -> Bool {
        pid > 0 && !processes.contains(pid) && launched >= request
    }
}

/// Exactly one menu per viewer. A selection consumes the whole menu, including
/// when the identifier is stale, foreign, or the app is no longer available.
struct ApplicationMenu {
    let expires: ContinuousClock.Instant
    private var entries: [String: LocalApplication] = [:]
    let items: [Wire.Application]

    init(_ apps: [LocalApplication], now: ContinuousClock.Instant = .now) {
        expires = now + .seconds(60)
        let counts = Dictionary(grouping: apps, by: { $0.bundleId.lowercased() })
        var choices: [Wire.Application] = []
        for app in apps where counts[app.bundleId.lowercased()]?.count == 1 {
            let id = UUID().uuidString.lowercased()
            entries[id] = app
            choices.append(Wire.Application(id: id, name: app.name, bundleId: app.bundleId))
            if choices.count == 256 { break }
        }
        items = choices
    }

    mutating func consume(id: String, now: ContinuousClock.Instant = .now) -> LocalApplication? {
        defer { entries.removeAll() }
        return now < expires ? entries[id] : nil
    }
}

/// A direct, shallow scan on explicit request, off the capture and input queues.
/// Never consult Launch Services by bundle identifier or follow a file alias.
enum ApplicationCatalog {
    private static var roots: [URL] {
        let home = FileManager.default.homeDirectoryForCurrentUser
        return [URL(fileURLWithPath: "/System/Applications", isDirectory: true),
                URL(fileURLWithPath: "/Applications", isDirectory: true),
                home.appendingPathComponent("Applications", isDirectory: true)]
            .flatMap { [$0, $0.appendingPathComponent("Utilities", isDirectory: true)] }
    }

    static func scan(whileActive: () -> Bool) -> [LocalApplication] {
        var result: [LocalApplication] = []
        for root in roots {
            guard whileActive() else { return [] }
            guard local(root, directory: true), let entries = FileManager.default.enumerator(
                at: root, includingPropertiesForKeys: nil,
                options: [.skipsHiddenFiles, .skipsSubdirectoryDescendants, .skipsPackageDescendants]
            ) else { continue }
            for case let url as URL in entries {
                guard whileActive() else { return [] }
                guard url.pathExtension == "app" else { continue }
                if let app = candidate(at: url) { result.append(app) }
                if result.count >= 512 { break }
            }
            if result.count >= 512 { break }
        }
        return result.sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending }
    }

    static func verify(_ choice: LocalApplication) -> Bool {
        inspect(choice.url, full: true) == choice
    }

    static func candidate(at url: URL) -> LocalApplication? {
        inspect(url, full: false)
    }

    private static func local(_ url: URL, directory: Bool) -> Bool {
        guard url.isFileURL, url.standardizedFileURL.path == url.path,
              url.resolvingSymlinksInPath().path == url.path,
              let values = try? url.resourceValues(forKeys: [
                .volumeIsLocalKey, .isSymbolicLinkKey, .isAliasFileKey, .isHiddenKey,
                .isRegularFileKey, .isDirectoryKey
              ]), values.volumeIsLocal == true, values.isSymbolicLink == false,
              values.isAliasFile == false, values.isHidden == false else { return false }
        return directory ? values.isDirectory == true : values.isRegularFile == true
    }

    private static func label(_ text: String) -> Bool {
        !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && text.utf8.count <= 256
            && text.rangeOfCharacter(from: .controlCharacters) == nil
    }

    static func metadata(_ info: [String: Any], fallback: String) -> (id: String, name: String, executable: String)? {
        for key in ["LSBackgroundOnly", "LSUIElement", "LSRequiresIPhoneOS"] {
            guard let value = info[key] else { continue }
            if let number = value as? NSNumber, number.doubleValue == 0 { continue }
            if let string = value as? String, ["false", "no", "0"].contains(string.lowercased()) { continue }
            return nil
        }
        if let platforms = info["CFBundleSupportedPlatforms"] as? [String], !platforms.contains("MacOSX") { return nil }
        if let minimum = info["LSMinimumSystemVersion"] as? String,
           minimum.compare(ProcessInfo.processInfo.operatingSystemVersionStringForComparison, options: .numeric) == .orderedDescending {
            return nil
        }
        let name = (info["CFBundleDisplayName"] as? String) ?? (info["CFBundleName"] as? String) ?? fallback
        guard info["CFBundlePackageType"] as? String == "APPL",
              let id = info["CFBundleIdentifier"] as? String, label(id), label(name),
              id.utf8.allSatisfy({ (48...57).contains($0) || (65...90).contains($0) || (97...122).contains($0) || $0 == 46 || $0 == 45 }),
              !Windows.isWeave(bundle: id.lowercased()),
              !Windows.systemBundles.contains(where: { $0.caseInsensitiveCompare(id) == .orderedSame }),
              let executable = info["CFBundleExecutable"] as? String, label(executable),
              !executable.hasPrefix("."), !executable.contains("/"), !executable.contains(":") else { return nil }
        return (id, name, executable)
    }

    private static func inspect(_ candidate: URL, full: Bool) -> LocalApplication? {
        // Drop any cached URL resource values from the previous inspection.
        let url = URL(fileURLWithPath: candidate.path, isDirectory: true)
        let contents = url.appendingPathComponent("Contents", isDirectory: true)
        let plist = contents.appendingPathComponent("Info.plist", isDirectory: false)
        let binaries = contents.appendingPathComponent("MacOS", isDirectory: true)
        guard url.pathExtension == "app", roots.contains(where: { $0.path == url.deletingLastPathComponent().path }),
              local(url, directory: true), (try? url.resourceValues(forKeys: [.isApplicationKey]).isApplication) == true,
              local(contents, directory: true), local(plist, directory: false), local(binaries, directory: true),
              let size = try? plist.resourceValues(forKeys: [.fileSizeKey]).fileSize, size <= 2_097_152,
              let bytes = try? Data(contentsOf: plist),
              let info = try? PropertyListSerialization.propertyList(from: bytes, format: nil) as? [String: Any],
              let details = metadata(info, fallback: url.deletingPathExtension().lastPathComponent) else { return nil }
        let executable = binaries.appendingPathComponent(details.executable, isDirectory: false)
        guard local(executable, directory: false), FileManager.default.isExecutableFile(atPath: executable.path) else { return nil }

        var code: SecStaticCode?
        var requirement: SecRequirement?
        var signing: CFDictionary?
        let check = full ? kSecCSStrictValidate | kSecCSCheckAllArchitectures : kSecCSBasicValidateOnly
        let flags = SecCSFlags(rawValue: check).union(.noNetworkAccess)
        guard SecStaticCodeCreateWithPath(url as CFURL, [], &code) == errSecSuccess, let code,
              SecRequirementCreateWithString("anchor apple generic" as CFString, [], &requirement) == errSecSuccess,
              let requirement, SecStaticCodeCheckValidity(code, flags, requirement) == errSecSuccess,
              SecCodeCopySigningInformation(code, [], &signing) == errSecSuccess,
              let signed = signing as? [String: Any],
              signed[kSecCodeInfoIdentifier as String] as? String == details.id,
              (signed[kSecCodeInfoMainExecutable as String] as? URL)?.path == executable.path,
              let hash = signed[kSecCodeInfoUnique as String] as? Data, !hash.isEmpty else { return nil }
        return LocalApplication(url: url, executable: executable, name: details.name, bundleId: details.id, signature: hash)
    }
}

private extension ProcessInfo {
    var operatingSystemVersionStringForComparison: String {
        let os = operatingSystemVersion
        return "\(os.majorVersion).\(os.minorVersion).\(os.patchVersion)"
    }
}
