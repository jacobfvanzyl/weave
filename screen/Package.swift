// swift-tools-version: 6.4
import PackageDescription

let package = Package(
    name: "weave-screen",
    platforms: [.macOS(.v14)],
    products: [
        .executable(name: "weave-screen", targets: ["WeaveScreen"]),
    ],
    targets: [
        // What is pure (framing, codec strings, sizes, commands, options), tested on its own.
        .target(name: "ScreenCore"),
        // The Mach messages that hand captured surfaces to the weave app on the same Mac.
        .target(name: "SurfacePort", linkerSettings: [.linkedFramework("IOSurface")]),
        // ScreenCaptureKit, VideoToolbox and the process around them.
        .executableTarget(name: "WeaveScreen", dependencies: ["ScreenCore", "SurfacePort"]),
        .testTarget(name: "ScreenCoreTests", dependencies: ["ScreenCore"]),
        .testTarget(name: "SurfacePortTests", dependencies: ["SurfacePort"]),
        .testTarget(name: "WeaveScreenTests", dependencies: ["ScreenCore", "SurfacePort", "WeaveScreen"]),
    ]
)
