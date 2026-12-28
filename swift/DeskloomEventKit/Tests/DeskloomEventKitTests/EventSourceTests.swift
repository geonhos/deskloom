import Foundation
import Testing

@testable import DeskloomEventKit

private func at(_ text: String) -> Date {
    try! Date(text, strategy: .iso8601)
}

private struct Failure: Error {}

/// One occurrence in a store that exists only in a test.
private struct Occurrence {
    var id = "1"
    var externalId: String? = "a"
    var calendarId = "c"
    var title = "운동"
    var start: Date
    /// Where the series placed it, if it was moved.
    var original: Date?
    var hasAttendees = false
    var isSingle = false
    var seriesEnd: Date?

    var details: EventDetails {
        let event = CalendarEvent(
            id: id, externalId: externalId, title: title, calendarName: "개인",
            time: .timed(start: start, end: start + 3600, timeZone: "Asia/Seoul"),
            occurrenceDate: .instant(original ?? start), isDetached: false, isRecurring: !isSingle, url: nil)
        let rule = Recurrence(
            every: .weekly, interval: 1, weekdays: [], monthDays: [], months: [], hasMore: false, until: nil,
            count: nil)
        return EventDetails(
            event: event, calendarId: calendarId, location: nil, notes: nil, link: nil,
            recurrence: isSingle ? nil : rule, alerts: [], readOnly: hasAttendees ? .attendees : nil)
    }
}

/// Writes down the calls that it gets.
private final class FakeSource: EventSource {
    /// What is saved. A store can have read other values before, which `reset` drops.
    var saved: [Occurrence]
    var stale: [Occurrence]?
    var calls: [String] = []
    /// The call that fails.
    var failing: String?
    var longestRange: TimeInterval = 0
    var lastEnd = Date.distantPast

    init(_ saved: [Occurrence]) { self.saved = saved }

    private func call(_ name: String) throws {
        calls.append(name)
        if name == failing { throw Failure() }
    }

    func reset() {
        calls.append("reset")
        stale = nil
    }

    func items(from start: Date, to end: Date, calendarId: String?) -> [Occurrence] {
        longestRange = max(longestRange, end.timeIntervalSince(start))
        lastEnd = max(lastEnd, end)
        return (stale ?? saved).filter {
            $0.start < end && $0.start + 3600 > start && (calendarId == nil || calendarId == $0.calendarId)
        }
    }

    func place(of item: Occurrence) -> SeriesPlace {
        SeriesPlace(
            id: item.id, externalId: item.externalId, calendarId: item.calendarId,
            original: item.original ?? item.start, start: item.start, seriesEnd: item.seriesEnd,
            hasAttendees: item.hasAttendees)
    }

    func details(of item: Occurrence) -> EventDetails { item.details }

    func apply(_ changes: EventChanges, span: EventSpan, to item: Occurrence) throws { try call("apply") }
    func save(_ item: Occurrence, span: EventSpan) throws { try call("save \(span)") }
    func remove(_ item: Occurrence, span: EventSpan) throws { try call("remove \(span)") }
}

private let first = Occurrence(start: at("2026-03-10T01:00:00Z"))
private let second = Occurrence(start: at("2026-03-17T01:00:00Z"))

/// Tries an edit and a delete, each on a fresh source. Returns what each threw and which calls it made.
private func change(
    _ saved: [Occurrence], seen: Occurrence = first, span: EventSpan = .this,
    prepare: (FakeSource) -> Void = { _ in }
) -> [(error: (any Error)?, calls: [String])] {
    let bodies: [(FakeSource) throws -> Void] = [
        { try $0.edit(EventEdit(seen: seen.details, span: span, changes: EventChanges(title: "수영"))) },
        { try $0.delete(EventDeletion(seen: seen.details, span: span)) },
    ]
    return bodies.map { body in
        let source = FakeSource(saved)
        prepare(source)
        do {
            try body(source)
            return (nil, source.calls)
        } catch {
            return (error, source.calls)
        }
    }
}

private func code(_ error: (any Error)?) -> CalendarError.Code? { (error as? CalendarError)?.code }

@Test func anEventIsWrittenAfterTheStoreForgotWhatItHadRead() {
    let done = change([first, second])
    #expect(done.map(\.calls) == [["reset", "apply", "save this"], ["reset", "remove this"]])
    #expect(done.allSatisfy { $0.error == nil })

    // The store still has what the user saw, but another app has saved something else.
    var other = first
    other.title = "수영"
    let old = change([other]) { $0.stale = [first] }
    #expect(old.map { code($0.error) } == [.conflict, .conflict])
    #expect(old.map(\.calls) == [["reset"], ["reset"]])
}

@Test func nothingIsWrittenUnlessExactlyOneOccurrenceIsAsItWasSeen() {
    var renamed = first
    renamed.title = "수영"
    var moved = first
    moved.start += 1800
    moved.original = first.start
    var copy = first
    copy.id = "2"
    let guests = {
        var event = first
        event.hasAttendees = true
        return event
    }()
    let cases: [(String, [Occurrence], CalendarError.Code)] = [
        ("gone", [second], .conflict), ("two that match", [first, first], .conflict),
        ("another title", [renamed], .conflict), ("another time", [moved], .conflict),
        ("only a copy with another id", [copy], .conflict), ("attendees", [guests], .readOnly),
    ]
    for (name, saved, expected) in cases {
        for (error, calls) in change(saved) {
            #expect(code(error) == expected, "\(name)")
            #expect(calls == ["reset"], "\(name)")
        }
    }
}

@Test(arguments: ["apply", "save this", "remove this"])
func aWriteThatFailsLeavesNothingForTheNextOneToSave(call: String) {
    let failed = change([first]) { $0.failing = call }.filter { $0.calls.contains(call) }
    #expect(failed.count == 1)
    #expect(failed[0].error is Failure)
    #expect(failed[0].calls.suffix(2) == [call, "reset"])
}

@Test func laterOccurrencesWithAttendeesAreNotReachedByAChangeOfAllLaterOnes() {
    func guest(_ start: String, original: String? = nil, id: String = "1/RID=2", externalId: String? = "a")
        -> Occurrence
    {
        Occurrence(
            id: id, externalId: externalId, start: at(start), original: original.map(at), hasAttendees: true)
    }
    let refused: [(String, [Occurrence])] = [
        ("next week", [guest("2026-03-17T01:00:00Z")]),
        ("after eleven years", [guest("2037-03-10T01:00:00Z")]),
        ("a later one that was moved to before", [guest("2026-03-05T01:00:00Z", original: "2026-03-24T01:00:00Z")]),
        ("known only by its id", [guest("2026-03-17T01:00:00Z", externalId: nil)]),
    ]
    for (name, others) in refused {
        for (error, calls) in change([first] + others, span: .future) {
            #expect(code(error) == .attendees, "\(name)")
            #expect(calls == ["reset"], "\(name)")
        }
        #expect(change([first] + others).allSatisfy { $0.error == nil }, "\(name)")
    }
    var elsewhere = guest("2026-03-17T01:00:00Z")
    elsewhere.calendarId = "d"
    let allowed: [(String, [Occurrence])] = [
        ("an earlier one", [guest("2026-03-03T01:00:00Z")]),
        ("another series", [guest("2026-03-17T01:00:00Z", id: "2", externalId: "b")]),
        ("a copy in another calendar", [elsewhere]),
    ]
    for (name, others) in allowed {
        for (error, calls) in change([first] + others, span: .future) {
            #expect(error == nil, "\(name)")
            #expect(calls.last?.hasSuffix("future") == true, "\(name)")
        }
    }
}

@Test func allLaterOccurrencesStayIfTheirAttendeesCannotBeKnown() {
    var unnamed = first
    unnamed.externalId = nil
    for (error, calls) in change([unnamed], seen: unnamed, span: .future) {
        #expect(code(error) == .attendees)
        #expect(calls == ["reset"])
    }
}

@Test func theSearchForAttendeesStaysWithinWhatEventKitReadsAtOnce() throws {
    let source = FakeSource([first])
    try source.delete(EventDeletion(seen: first.details, span: .future))
    #expect(source.longestRange <= 4 * 366 * 86_400)
    #expect(source.lastEnd == at("2038-03-10T01:00:00Z"))

    var ending = first
    ending.seriesEnd = at("2026-06-30T00:00:00Z")
    let short = FakeSource([ending])
    try short.delete(EventDeletion(seen: ending.details, span: .future))
    // An occurrence can have been moved to after the end.
    #expect(short.lastEnd == at("2027-06-30T00:00:00Z"))
}

@Test func aNewRuleIsNeverForOneOccurrenceOfASeries() throws {
    let weekly = EventChanges(repeats: SetTo(to: Repeats(every: .weekly, until: nil)))
    let series = FakeSource([first])
    #expect {
        try series.edit(EventEdit(seen: first.details, span: .this, changes: weekly))
    } throws: { code($0) == .invalidInput }
    #expect(series.calls == [])

    var single = first
    single.isSingle = true
    let source = FakeSource([single])
    try source.edit(EventEdit(seen: single.details, span: .this, changes: weekly))
    #expect(source.calls == ["reset", "apply", "save future"])
}
