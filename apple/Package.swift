// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "DeskCore",
    platforms: [.macOS(.v14), .iOS(.v17)],
    targets: [
        .target(name: "DeskCore", path: "ReservationDesk/Core"),
        .testTarget(name: "DeskTests", dependencies: ["DeskCore"], path: "Tests")
    ]
)
