import Foundation
import Testing

@testable import DeskloomEventKit

/// Runs a blocking call on its own thread, as the app does.
private func offMainThread<Value: Sendable>(
    _ body: @escaping @Sendable () throws -> Value
) async throws -> Value {
    try await withCheckedThrowingContinuation { continuation in
        Thread.detachNewThread { continuation.resume(with: Result(catching: body)) }
    }
}

@Test func returnsTheValueFromACallbackOnAnotherThread() async throws {
    let value: Int = try await offMainThread {
        try waitForCallback { done in DispatchQueue.global().async { done { 7 } } }
    }
    #expect(value == 7)
}

@Test func aTimeoutCancelsTheRequestAndALateCallbackMakesNoAnswer() async throws {
    let events: [String] = try await offMainThread {
        var events: [String] = []
        var late: (@Sendable (() -> Int) -> Void)?
        do {
            _ = try waitForCallback(
                timeout: .milliseconds(10), onTimeout: { events.append("cancelled") }
            ) { late = $0 }
        } catch {
            events.append("\((error as? CalendarError)?.code.rawValue ?? "other error")")
        }
        late? {
            events.append("answer made")
            return 7
        }
        return events
    }
    #expect(events == ["cancelled", "timedOut"])
}

@Test func anAnswerBeingMadeWhenTheTimeoutPassesIsWaitedFor() async throws {
    let value: Int = try await offMainThread {
        let isMaking = DispatchSemaphore(value: 0)
        return try waitForCallback(timeout: .milliseconds(1)) { done in
            DispatchQueue.global().async {
                done {
                    isMaking.signal()
                    // Longer than the timeout. The result is the same if it is not.
                    Thread.sleep(forTimeInterval: 0.05)
                    return 7
                }
            }
            isMaking.wait()
        }
    }
    #expect(value == 7)
}

@Test @MainActor func refusesToBlockTheMainThreadBeforeStarting() {
    var started = false
    #expect(throws: CalendarError(.internal, "blocking EventKit call on the main thread")) {
        let _: Int = try waitForCallback { _ in started = true }
    }
    #expect(!started)
}
