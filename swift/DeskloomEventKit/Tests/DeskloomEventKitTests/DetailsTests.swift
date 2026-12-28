import EventKit
import Foundation
import Testing

@testable import DeskloomEventKit

// These events exist only in memory: nothing here reads from the store or saves to it.

private let seoul = TimeZone(identifier: "Asia/Seoul")!

private func at(_ text: String) -> Date {
    try! Date(text, strategy: .iso8601)
}

private func details(of event: EKEvent) -> EventDetails {
    EventDetails(event, series: nil, local: seoul)
}

private func meeting(in store: EKEventStore) -> EKEvent {
    let event = EKEvent(eventStore: store)
    event.title = "회의"
    event.startDate = at("2026-03-10T05:00:00Z")
    event.endDate = at("2026-03-10T06:00:00Z")
    event.timeZone = seoul
    return event
}

@Test func detailsHaveThePlaceTheNotesTheLinkAndTheAlerts() {
    let store = EKEventStore()
    let event = meeting(in: store)
    event.location = "본관 3층"
    event.notes = "자료\n가져오기"
    event.url = URL(string: "https://meet.example/a?b=1")
    let place = EKAlarm()
    place.structuredLocation = EKStructuredLocation(title: "역")
    place.proximity = .enter
    event.alarms = [EKAlarm(relativeOffset: -600), EKAlarm(absoluteDate: at("2026-03-09T00:00:00Z")), place]

    let found = details(of: event)
    #expect(found.event.title == "회의")
    #expect(found.location == "본관 3층")
    #expect(found.notes == "자료\n가져오기")
    #expect(found.link == "https://meet.example/a?b=1")
    #expect(found.recurrence == nil)
    #expect(found.alerts == [.offset(seconds: -600), .at(at("2026-03-09T00:00:00Z")), .place])
}

@Test func aRuleKeepsWhatItSaysAndTellsWhatIsLeftOut() {
    func recurrence(_ rule: EKRecurrenceRule) -> Recurrence? { Recurrence([rule], local: seoul) }

    // Every other week on Monday and Friday, until the end of a day in Seoul.
    let weekly = recurrence(
        EKRecurrenceRule(
            recurrenceWith: .weekly, interval: 2, daysOfTheWeek: [.init(.monday), .init(.friday)],
            daysOfTheMonth: nil, monthsOfTheYear: nil, weeksOfTheYear: nil, daysOfTheYear: nil, setPositions: nil,
            end: EKRecurrenceEnd(end: at("2026-06-30T14:59:59Z"))))
    #expect(
        weekly
            == Recurrence(
                every: .weekly, interval: 2, weekdays: [.init(weekday: 1, week: 0), .init(weekday: 5, week: 0)],
                monthDays: [], months: [], hasMore: false, until: CalendarDay("2026-06-30")!, count: nil))

    // On the last Friday of the month, ten times.
    let monthly = recurrence(
        EKRecurrenceRule(
            recurrenceWith: .monthly, interval: 1, daysOfTheWeek: [.init(.friday, weekNumber: -1)],
            daysOfTheMonth: nil, monthsOfTheYear: nil, weeksOfTheYear: nil, daysOfTheYear: nil, setPositions: nil,
            end: EKRecurrenceEnd(occurrenceCount: 10)))
    #expect(
        monthly
            == Recurrence(
                every: .monthly, interval: 1, weekdays: [.init(weekday: 5, week: -1)], monthDays: [], months: [],
                hasMore: false, until: nil, count: 10))

    let positioned = recurrence(
        EKRecurrenceRule(
            recurrenceWith: .monthly, interval: 1, daysOfTheWeek: [.init(.monday), .init(.tuesday)],
            daysOfTheMonth: nil, monthsOfTheYear: nil, weeksOfTheYear: nil, daysOfTheYear: nil, setPositions: [1],
            end: nil))
    #expect(positioned?.hasMore == true)
}

@Test(arguments: [
    Moment.instant(at("2026-03-10T05:00:00Z")), .floating("2026-03-10T14:00:00"), .day(CalendarDay("2026-03-10")!),
])
func onlyTheOccurrenceTheUserSawIsTheSame(place: Moment) throws {
    func occurrence(
        id: String = "1", place: Moment, title: String = "회의", start: String = "2026-03-10T05:00:00Z"
    ) -> CalendarEvent {
        CalendarEvent(
            id: id, externalId: "a", title: title, calendarName: "업무",
            time: .timed(start: at(start), end: at("2026-03-10T06:00:00Z"), timeZone: "Asia/Seoul"),
            occurrenceDate: place, isDetached: false, isRecurring: true, url: nil)
    }
    // The list goes to the screen and comes back as text.
    let seen = try JSON.written(occurrence(place: place))
    #expect(occurrence(place: place).isSameOccurrence(as: seen))
    #expect(occurrence(place: place, title: "새 제목").isSameOccurrence(as: seen))
    #expect(!occurrence(id: "2", place: place).isSameOccurrence(as: seen))
    #expect(!occurrence(place: place, start: "2026-03-10T05:30:00Z").isSameOccurrence(as: seen))
    #expect(!occurrence(place: .instant(at("2026-03-17T05:00:00Z"))).isSameOccurrence(as: seen))
    // An event without an identifier is no one's.
    #expect(!occurrence(id: "", place: place).isSameOccurrence(as: occurrence(id: "", place: place)))
}

@Test func detailsComeBackEqualWhenTheyWereWritten() throws {
    let store = EKEventStore()
    let event = meeting(in: store)
    // EventKit can hold parts of a second, which the text leaves out.
    event.startDate = at("2026-03-10T05:00:00Z").addingTimeInterval(0.4)
    event.location = "본관"
    event.alarms = [EKAlarm(relativeOffset: 0), EKAlarm(absoluteDate: at("2026-03-09T00:00:00Z"))]
    event.addRecurrenceRule(EKRecurrenceRule(.weekly))
    let first = try JSON.written(details(of: event))
    #expect(first.recurrence?.every == .weekly)
    #expect(try JSON.written(first) == first)
    #expect(try JSON.written(details(of: event)) == first)
}
