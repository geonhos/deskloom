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

@Test func anEventIsChangedOnlyIfItIsStillAsTheUserSawItAndTakesChanges() throws {
    func details(
        id: String = "1", externalId: String? = "a", title: String = "회의", calendarId: String = "c",
        location: String? = nil, notes: String? = nil, link: String? = nil, recurrence: Recurrence? = nil,
        alerts: [Alert] = [], readOnly: ReadOnly? = nil
    ) -> EventDetails {
        let event = CalendarEvent(
            id: id, externalId: externalId, title: title, calendarName: "업무",
            time: .timed(start: at("2026-03-10T05:00:00Z"), end: at("2026-03-10T06:00:00Z"), timeZone: "Asia/Seoul"),
            occurrenceDate: .instant(at("2026-03-10T05:00:00Z")), isDetached: false, isRecurring: false, url: link)
        return EventDetails(
            event: event, calendarId: calendarId, location: location, notes: notes, link: link,
            recurrence: recurrence, alerts: alerts, readOnly: readOnly)
    }
    func code(_ current: EventDetails) -> CalendarError.Code? {
        do {
            try current.check(against: details())
            return nil
        } catch {
            return (error as? CalendarError)?.code
        }
    }
    #expect(code(details()) == nil)
    // A sync can set this.
    #expect(code(details(externalId: "b")) == nil)
    let changed = [
        details(id: "2"), details(title: "점검"), details(calendarId: "d"), details(location: "본관"),
        details(notes: "메모"), details(link: "https://a.example"), details(alerts: [.offset(seconds: 0)]),
        details(recurrence: Recurrence([EKRecurrenceRule(.daily)], local: seoul)),
    ]
    for current in changed {
        #expect(code(current) == .conflict, "\(current)")
    }
    #expect(code(details(readOnly: .attendees)) == .readOnly)
    #expect(code(details(title: "점검", readOnly: .attendees)) == .conflict)
}

@Test func onlyEventsWithoutAttendeesInCalendarsThatTakeEventsCanBeChanged() {
    #expect(ReadOnly(calendarTakesEvents: true, hasAttendees: false) == nil)
    #expect(ReadOnly(calendarTakesEvents: true, hasAttendees: true) == .attendees)
    #expect(ReadOnly(calendarTakesEvents: false, hasAttendees: false) == .calendar)
    #expect(ReadOnly(calendarTakesEvents: false, hasAttendees: true) == .calendar)
    #expect(EKSpan(.this) == .thisEvent)
    #expect(EKSpan(.future) == .futureEvents)
}

@Test func onlyASeriesHasLaterOccurrences() throws {
    let store = EKEventStore()
    let event = meeting(in: store)
    try details(of: event).check(.this)
    #expect(throws: CalendarError.self) { try details(of: event).check(.future) }
    event.addRecurrenceRule(EKRecurrenceRule(.weekly))
    try details(of: event).check(.future)
}

@Test func changesTouchOnlyWhatTheyName() throws {
    let store = lastingStore
    let event = meeting(in: store)
    event.location = "본관"
    event.notes = "메모"
    event.url = URL(string: "https://meet.example/a")
    event.timeZone = TimeZone(secondsFromGMT: 9 * 3600)
    event.alarms = [EKAlarm(relativeOffset: -600)]
    let before = details(of: event)

    try EventChanges().apply(to: event, span: .this, local: seoul)
    #expect(details(of: event) == before)

    try EventChanges(title: " 점검 ", location: "").apply(to: event, span: .this, local: seoul)
    var after = details(of: event)
    #expect(after.event.title == "점검")
    #expect(after.location == nil)
    #expect(after.event.time == before.event.time)
    #expect([after.notes, after.link] == ["메모", "https://meet.example/a"])
    #expect(after.alerts == [.offset(seconds: -600)])

    // The zone that it has stays, although a new event could not have it.
    let later = EventTime.timed(
        start: at("2026-03-11T05:00:00Z"), end: at("2026-03-11T06:30:00Z"), timeZone: "GMT+0900")
    try EventChanges(time: later).apply(to: event, span: .this, local: seoul)
    #expect(details(of: event).event.time == later)

    // EventKit places whole days with the time zone of the process.
    let days = EventTime.allDay(firstDay: CalendarDay("2026-03-12")!, lastDay: CalendarDay("2026-03-13")!)
    try EventChanges(time: days, notes: "").apply(to: event, span: .this, local: .current)
    after = EventDetails(event, series: nil, local: .current)
    #expect(after.event.time == days)
    #expect(after.notes == nil)

    let timed = EventTime.timed(
        start: at("2026-03-12T01:00:00Z"), end: at("2026-03-12T02:00:00Z"), timeZone: "Asia/Seoul")
    try EventChanges(time: timed).apply(to: event, span: .this, local: seoul)
    #expect(details(of: event).event.time == timed)
}

@Test(arguments: [
    EventChanges(title: " "),
    EventChanges(
        time: .timed(start: at("2026-03-10T06:00:00Z"), end: at("2026-03-10T06:00:00Z"), timeZone: "Asia/Seoul")),
    EventChanges(
        time: .timed(start: at("2026-03-10T05:00:00Z"), end: at("2026-03-10T06:00:00Z"), timeZone: "GMT+0800")),
])
func aBadChangeIsRejected(changes: EventChanges) {
    let store = EKEventStore()
    #expect {
        try changes.apply(to: meeting(in: store), span: .this, local: seoul)
    } throws: { ($0 as? CalendarError)?.code == .invalidInput }
}

@Test func aChangeIsReadFromTheRequest() throws {
    let text = #"""
        {"seen":{"event":{"id":"1","externalId":null,"title":"회의","calendarName":"업무",
        "time":{"kind":"allDay","firstDay":"2026-03-10","lastDay":"2026-03-10"},"occurrenceDate":"2026-03-10",
        "isDetached":false,"isRecurring":true},"calendarId":"c","location":null,"notes":null,"link":null,
        "recurrence":{"every":"daily","interval":1,"weekdays":[],"monthDays":[],"months":[],"hasMore":false,
        "until":null,"count":null},"alerts":[{"kind":"offset","seconds":-600}],"readOnly":null},"span":"future",
        "changes":{"title":"점검","time":null,"calendarId":null,"location":null,"notes":"","repeats":{"to":null},"alert":{"to":-600}}}
        """#
    let edit: EventEdit = try JSON.decode(text)
    #expect(edit.span == .future)
    #expect(edit.seen.recurrence?.every == .daily)
    #expect(edit.seen.alerts == [.offset(seconds: -600)])
    #expect(edit.changes.title == "점검")
    #expect(edit.changes.time == nil)
    #expect(edit.changes.notes == "")
    #expect(edit.changes.repeats != nil && edit.changes.repeats?.to == nil)
    #expect(edit.changes.alert?.to == -600)
}

@Test func aSeriesMovesToAnotherDayOnlyIfItsRuleCanFollow() throws {
    let store = EKEventStore()
    func series(
        _ frequency: EKRecurrenceFrequency, weekdays: [EKRecurrenceDayOfWeek]? = nil, days: [NSNumber]? = nil,
        end: EKRecurrenceEnd? = nil
    ) -> EKEvent {
        let event = meeting(in: store)
        event.addRecurrenceRule(
            EKRecurrenceRule(
                recurrenceWith: frequency, interval: 2, daysOfTheWeek: weekdays, daysOfTheMonth: days,
                monthsOfTheYear: nil, weeksOfTheYear: nil, daysOfTheYear: nil, setPositions: nil, end: end))
        return event
    }
    func move(_ event: EKEvent, to day: String, span: EventSpan = .future) throws -> Recurrence? {
        let time = EventTime.timed(
            start: at("\(day)T05:00:00Z"), end: at("\(day)T06:00:00Z"), timeZone: "Asia/Seoul")
        try EventChanges(time: time).apply(to: event, span: span, local: seoul)
        return details(of: event).recurrence
    }
    // 10 March 2026 is a Tuesday.
    let end = EKRecurrenceEnd(end: at("2026-06-30T14:59:59Z"))
    // The last one, on Tuesday, 30 June, moves along.
    let weekly = try move(series(.weekly, weekdays: [.init(.tuesday)], end: end), to: "2026-03-11")
    #expect(weekly?.weekdays == [])
    #expect(weekly?.interval == 2)
    #expect(weekly?.until == CalendarDay("2026-07-01")!)
    #expect(try move(series(.monthly, days: [10]), to: "2026-03-11")?.monthDays == [])
    // The same day at another time, or only one occurrence.
    #expect(try move(series(.weekly, weekdays: [.init(.tuesday)]), to: "2026-03-10")?.weekdays.count == 1)
    let mixed = [EKRecurrenceDayOfWeek(.tuesday), EKRecurrenceDayOfWeek(.friday)]
    #expect(try move(series(.weekly, weekdays: mixed), to: "2026-03-11", span: .this)?.weekdays.count == 2)

    for event in [
        series(.weekly, weekdays: mixed),
        series(.monthly, weekdays: [.init(.tuesday, weekNumber: 2)]),
        series(.monthly, days: [10, 20]),
        series(.weekly, weekdays: [.init(.tuesday)], end: EKRecurrenceEnd(occurrenceCount: 10)),
    ] {
        #expect {
            _ = try move(event, to: "2026-03-11")
        } throws: { ($0 as? CalendarError)?.code == .seriesDays }
    }
}

/// An event in memory reads its days in UTC once its store is gone, so this one stays.
nonisolated(unsafe) private let lastingStore = EKEventStore()

private let newYork = TimeZone(identifier: "America/New_York")!

/// Starts on Monday, 9 March, at 21:00 in New York, which is Tuesday at 10:00 in Seoul.
private func newYorkSeries(
    _ frequency: EKRecurrenceFrequency, weekdays: [EKRecurrenceDayOfWeek]? = nil, days: [NSNumber]? = nil
) -> EKEvent {
    let event = EKEvent(eventStore: lastingStore)
    event.title = "회의"
    event.startDate = at("2026-03-10T01:00:00Z")
    event.endDate = at("2026-03-10T02:00:00Z")
    event.timeZone = newYork
    event.addRecurrenceRule(
        EKRecurrenceRule(
            recurrenceWith: frequency, interval: 1, daysOfTheWeek: weekdays, daysOfTheMonth: days,
            monthsOfTheYear: nil, weeksOfTheYear: nil, daysOfTheYear: nil, setPositions: nil, end: nil))
    return event
}

@Test func aSeriesOfAnotherTimeZoneFollowsTheDayThatItGetsHere() throws {
    // EventKit places whole days with the time zone of the process, so only the rule is looked at here.
    let day = CalendarDay("2026-03-10")!
    func allDay(_ event: EKEvent) throws -> Recurrence? {
        try EventChanges(time: .allDay(firstDay: day, lastDay: day)).apply(to: event, span: .future, local: seoul)
        return details(of: event).recurrence
    }
    #expect(try allDay(newYorkSeries(.weekly, weekdays: [.init(.monday)]))?.weekdays == [])
    #expect(try allDay(newYorkSeries(.monthly, days: [9]))?.monthDays == [])
    // The days that a rule names besides the first one would be wrong here.
    #expect {
        _ = try allDay(newYorkSeries(.weekly, weekdays: [.init(.monday), .init(.wednesday)]))
    } throws: { ($0 as? CalendarError)?.code == .seriesDays }

    // The same day there, and another one here.
    let later = EventTime.timed(
        start: at("2026-03-09T14:00:00Z"), end: at("2026-03-09T15:00:00Z"), timeZone: "America/New_York")
    let event = newYorkSeries(.weekly, weekdays: [.init(.monday), .init(.wednesday)])
    try EventChanges(time: later).apply(to: event, span: .future, local: seoul)
    #expect(details(of: event).recurrence?.weekdays.count == 2)
}

@Test func anAllDaySeriesThatGetsATimeFollowsTheDayInTheZoneOfThatTime() throws {
    func timed(_ start: String, _ zone: String) throws -> Recurrence? {
        let event = newYorkSeries(.weekly, weekdays: [.init(.tuesday)])
        let day = CalendarDay("2026-03-10")!
        // Tuesday, wherever this runs.
        event.isAllDay = true
        event.startDate = day.midnight(after: 0, in: .current)
        event.endDate = event.startDate.addingTimeInterval(3600)
        let start = at(start)
        try EventChanges(time: .timed(start: start, end: start.addingTimeInterval(3600), timeZone: zone))
            .apply(to: event, span: .future, local: .current)
        return details(of: event).recurrence
    }
    #expect(try timed("2026-03-10T03:00:00Z", "Asia/Seoul")?.weekdays == [.init(weekday: 2, week: 0)])
    // Still Monday in New York.
    #expect(try timed("2026-03-10T03:00:00Z", "America/New_York")?.weekdays == [])
}

@Test func aSeriesWithANewTimeKeepsItsLastOccurrence() throws {
    /// The day on which the series ends after its time changed, and that moment.
    func end(_ old: String, _ times: EventTime) throws -> (CalendarDay?, Date?) {
        let event = meeting(in: lastingStore)
        event.addRecurrenceRule(
            EKRecurrenceRule(recurrenceWith: .weekly, interval: 1, end: EKRecurrenceEnd(end: at(old))))
        try EventChanges(time: times).apply(to: event, span: .future, local: seoul)
        return (details(of: event).recurrence?.until, event.recurrenceRules?.first?.recurrenceEnd?.endDate)
    }
    let later = EventTime.timed(
        start: at("2026-03-10T08:00:00Z"), end: at("2026-03-10T09:00:00Z"), timeZone: "Asia/Seoul")
    // The last occurrence was at 14:00 on 30 June and is at 17:00 now. Other apps end a series with its start.
    var (day, moment) = try end("2026-06-30T05:00:00Z", later)
    #expect(day == CalendarDay("2026-06-30")!)
    #expect(moment! >= at("2026-06-30T08:00:00Z"))
    // There was none on that day, and there still is none.
    (day, moment) = try end("2026-06-30T00:00:00Z", later)
    #expect(day == CalendarDay("2026-06-29")!)
    // The end moves by as many days as the start.
    let after = EventTime.timed(
        start: at("2026-07-01T05:00:00Z"), end: at("2026-07-01T06:00:00Z"), timeZone: "Asia/Seoul")
    #expect(try end("2026-06-30T05:00:00Z", after).0 == CalendarDay("2026-10-21")!)
}

@Test func theLastDayOfASeriesIsThatOfItsLastOccurrenceHere() {
    func until(_ end: String) -> CalendarDay? {
        let event = newYorkSeries(.weekly)
        event.recurrenceRules = [
            EKRecurrenceRule(recurrenceWith: .weekly, interval: 1, end: EKRecurrenceEnd(end: at(end)))
        ]
        return details(of: event).recurrence?.until
    }
    // Monday, 7 December, at 21:00 in New York, in winter, is Tuesday at 11:00 in Seoul.
    #expect(until("2026-12-08T02:00:00Z") == CalendarDay("2026-12-08")!)
    #expect(until("2026-12-08T01:59:59Z") == CalendarDay("2026-12-07")!)
    // In summer it is at 10:00.
    #expect(until("2026-06-30T01:00:00Z") == CalendarDay("2026-06-30")!)
}

@Test func repeatsAndAnAlertAreSetAndTakenAwayAndOtherwiseStay() throws {
    let store = EKEventStore()
    let event = meeting(in: store)
    let every = [Repeat.daily, .weekly, .monthly, .yearly]
    for repeats in every {
        try EventChanges(repeats: SetTo(to: Repeats(every: repeats, until: nil)))
            .apply(to: event, span: .this, local: seoul)
        #expect(
            details(of: event).recurrence
                == Recurrence(
                    every: repeats, interval: 1, weekdays: [], monthDays: [], months: [], hasMore: false, until: nil,
                    count: nil))
    }
    try EventChanges(alert: SetTo(to: -3600)).apply(to: event, span: .this, local: seoul)
    #expect(details(of: event).alerts == [.offset(seconds: -3600)])

    try EventChanges(title: "점검").apply(to: event, span: .future, local: seoul)
    #expect(details(of: event).recurrence?.every == .yearly)
    #expect(details(of: event).alerts == [.offset(seconds: -3600)])

    try EventChanges(repeats: SetTo(to: nil), alert: SetTo(to: nil)).apply(to: event, span: .future, local: seoul)
    #expect(details(of: event).recurrence == nil)
    #expect(details(of: event).alerts == [])
}

@Test func repeatsEndWithTheChosenDayAndNotBeforeTheEventStarts() throws {
    let store = lastingStore
    func until(_ day: String, on event: EKEvent, local: TimeZone) throws -> CalendarDay? {
        try event.setRepeats(Repeats(every: .weekly, until: CalendarDay(day)!), local: local)
        return Recurrence(event.recurrenceRules ?? [], local: local)?.until
    }
    // 14:00 on 10 March in Seoul.
    #expect(try until("2026-06-30", on: meeting(in: store), local: seoul) == CalendarDay("2026-06-30")!)
    #expect(try until("2026-03-10", on: meeting(in: store), local: seoul) == CalendarDay("2026-03-10")!)
    #expect {
        _ = try until("2026-03-09", on: meeting(in: store), local: seoul)
    } throws: { ($0 as? CalendarError)?.code == .invalidInput }

    // EventKit places whole days with the time zone of the process.
    let day = CalendarDay("2026-03-10")!
    let allDay = meeting(in: store)
    try EventChanges(time: .allDay(firstDay: day, lastDay: day)).apply(to: allDay, span: .this, local: .current)
    #expect(try until("2026-03-10", on: allDay, local: .current) == day)
    #expect {
        _ = try until("2026-03-09", on: allDay, local: .current)
    } throws: { ($0 as? CalendarError)?.code == .invalidInput }
}

@Test func aNewRuleGoesAlongWithAMoveToAnotherDay() throws {
    let store = EKEventStore()
    let event = meeting(in: store)
    // On the second Tuesday, which cannot move to a Wednesday.
    event.addRecurrenceRule(
        EKRecurrenceRule(
            recurrenceWith: .monthly, interval: 1, daysOfTheWeek: [.init(.tuesday, weekNumber: 2)],
            daysOfTheMonth: nil, monthsOfTheYear: nil, weeksOfTheYear: nil, daysOfTheYear: nil, setPositions: nil,
            end: nil))
    let time = EventTime.timed(
        start: at("2026-03-11T05:00:00Z"), end: at("2026-03-11T06:00:00Z"), timeZone: "Asia/Seoul")
    try EventChanges(time: time, repeats: SetTo(to: Repeats(every: .weekly, until: nil)))
        .apply(to: event, span: .future, local: seoul)
    #expect(details(of: event).event.time == time)
    #expect(details(of: event).recurrence?.every == .weekly)
    #expect(details(of: event).recurrence?.weekdays == [])
}
