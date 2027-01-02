// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "DraftKit",
    platforms: [.iOS(.v18), .macOS(.v15)],
    products: [.library(name: "DraftKit", targets: ["DraftKit"])],
    dependencies: [
        .package(url: "https://github.com/groue/GRDB.swift", exact: "7.12.1"),
        .package(url: "https://github.com/supabase/supabase-swift", exact: "2.56.0"),
    ],
    targets: [
        .target(name: "DraftKit", dependencies: [
            .product(name: "GRDB", package: "GRDB.swift"),
            .product(name: "Supabase", package: "supabase-swift"),
        ], resources: [.process("Resources")]),
        .testTarget(name: "DraftKitTests", dependencies: ["DraftKit"]),
    ],
    swiftLanguageModes: [.v5]
)
