import ApplicationServices
import CoreGraphics
import Foundation
import ScreenCaptureKit

enum Permissions {
    /// Only `serve` implements keepWindow and releaseWindow. This is a
    /// capability, independent of grants the person can change at any time.
    static func serving(_ status: [String: Bool]) -> [String: Bool] {
        var reply = status
        reply["appWindows"] = true
        return reply
    }

    /// `permissions [--request]`: what this process holds, after asking for Screen Recording if
    /// `request`. macOS attributes the request to the responsible process: the app that started
    /// this one's process tree (a terminal, or the app a helper is bundled in).
    @MainActor
    static func status(request: Bool) -> [String: Bool] {
        if request, !CGPreflightScreenCaptureAccess() {
            _ = CGRequestScreenCaptureAccess()
        }
        if request, !AXIsProcessTrusted() {
            // The SDK exports this constant as mutable global state in Swift 6.
            let options = ["AXTrustedCheckOptionPrompt": true] as CFDictionary
            _ = AXIsProcessTrustedWithOptions(options)
        }
        return [
            "screenRecording": CGPreflightScreenCaptureAccess(),
            "accessibility": AXIsProcessTrusted(),
        ]
    }

    @MainActor
    static func run(request: Bool) -> Exit {
        printJSON(status(request: request))
        return .ok
    }

    /// ScreenCaptureKit's error when the user declined (or never granted) Screen Recording.
    static func isDenied(_ error: Error) -> Bool {
        let error = error as NSError
        return error.domain == SCStreamErrorDomain && error.code == SCStreamError.Code.userDeclined.rawValue
    }
}
