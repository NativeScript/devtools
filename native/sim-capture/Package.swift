// swift-tools-version:5.9
import PackageDescription

let package = Package(
  name: "sim-capture",
  platforms: [.macOS(.v13)],
  targets: [
    .target(
      name: "CoreSimShim",
      path: "Sources/CoreSimShim",
      linkerSettings: [.linkedFramework("Foundation"), .linkedFramework("IOSurface")]
    ),
    .executableTarget(
      name: "sim-capture",
      dependencies: ["CoreSimShim"],
      path: "Sources/sim-capture",
      linkerSettings: [
        .linkedFramework("CoreMedia"),
        .linkedFramework("CoreVideo"),
        .linkedFramework("VideoToolbox"),
        .linkedFramework("ImageIO"),
        .linkedFramework("CoreGraphics"),
      ]
    ),
  ]
)
