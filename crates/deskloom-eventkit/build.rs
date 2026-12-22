fn main() {
    swift_rs::SwiftLinker::new("14.0")
        .with_ios("17.0")
        .with_package("DeskloomEventKitBridge", "../../swift/DeskloomEventKit")
        .link();
}
