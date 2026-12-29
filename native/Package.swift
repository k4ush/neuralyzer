// swift-tools-version: 5.10
import PackageDescription

let package = Package(
    name: "Detect",
    platforms: [.macOS(.v14)],
    dependencies: [
        .package(url: "https://github.com/maziyarpanahi/openmed.git", revision: "ae625da232320d6310b28f9ea71524df0a3d4aa1")
    ],
    targets: [
        .executableTarget(name: "Detect", dependencies: [
            .product(name: "OpenMedKit", package: "openmed")
        ])
    ]
)
