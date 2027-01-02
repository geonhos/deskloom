// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "DeskloomEventKit",
    platforms: [.macOS(.v14), .iOS(.v17)],
    products: [
        .library(name: "DeskloomEventKit", targets: ["DeskloomEventKit"]),
        // Linked into Rust by crates/deskloom-eventkit.
        .library(name: "DeskloomEventKitBridge", type: .static, targets: ["DeskloomEventKitBridge"]),
    ],
    dependencies: [
        // Keep the same version as the swift-rs crate.
        .package(url: "https://github.com/Brendonovich/swift-rs", exact: "1.0.9"),
    ],
    targets: [
        .target(name: "DeskloomEventKit"),
        .target(name: "DeskloomSpeech"),
        .target(name: "DeskloomCloud"),
        .target(
            name: "DeskloomEventKitBridge",
            dependencies: [
                "DeskloomEventKit", "DeskloomSpeech", "DeskloomCloud", .product(name: "SwiftRs", package: "swift-rs"),
            ]
        ),
        .testTarget(name: "DeskloomEventKitTests", dependencies: ["DeskloomEventKit"]),
        .testTarget(name: "DeskloomCloudTests", dependencies: ["DeskloomCloud"]),
        .testTarget(
            name: "DeskloomSpeechTests", dependencies: ["DeskloomSpeech"], resources: [.copy("Fixtures")]
        ),
    ]
)
