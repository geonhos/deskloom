import Foundation

/// Runs `start` and blocks the calling thread until `done` is called or the timeout passes.
///
/// `done` takes a closure that makes the answer. That closure runs only while the calling thread
/// is still in this function, so it can use objects that the caller protects. After a timeout, a
/// late `done` does nothing. `onTimeout` can cancel the request.
///
/// Refuses to run on the main thread, because EventKit may need that thread to deliver the
/// callback or to show its prompt.
func waitForCallback<Value>(
    timeout: DispatchTimeInterval = .never,
    onTimeout: () -> Void = {},
    _ start: (_ done: @escaping @Sendable (() -> Value) -> Void) -> Void
) throws -> Value {
    guard !Thread.isMainThread else {
        throw CalendarError(.internal, "blocking EventKit call on the main thread")
    }
    let answer = Answer<Value>()
    start { answer.give($0) }
    _ = answer.ready.wait(timeout: .now() + timeout)
    guard let value = answer.close() else {
        onTimeout()
        throw CalendarError(.timedOut, "EventKit did not answer in time")
    }
    return value
}

private final class Answer<Value>: @unchecked Sendable {
    let ready = DispatchSemaphore(value: 0)
    // `lock` guards `value` and `isClosed`, and is held while the answer is made.
    private let lock = NSLock()
    private var value: Value?
    private var isClosed = false

    func give(_ make: () -> Value) {
        lock.withLock {
            guard !isClosed else { return }
            value = make()
        }
        ready.signal()
    }

    /// Waits for an answer that is being made, then refuses later ones.
    func close() -> Value? {
        lock.withLock {
            isClosed = true
            return value
        }
    }
}
