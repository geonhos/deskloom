fn main() {
    // Xcode sets it to the SDK of iOS, but Swift compiles the package's manifest for the Mac.
    std::env::remove_var("SDKROOT");
    swift_rs::SwiftLinker::new("14.0")
        .with_ios("17.0")
        .with_package("DeskloomEventKitBridge", "../../swift/DeskloomEventKit")
        .link();
}
