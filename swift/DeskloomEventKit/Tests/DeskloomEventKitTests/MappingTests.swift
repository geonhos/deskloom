import EventKit
import Foundation
import Testing

@testable import DeskloomEventKit

private let seoul = TimeZone(identifier: "Asia/Seoul")!
private let newYork = TimeZone(identifier: "America/New_York")!

private func at(_ text: String) -> Date {
    try! Date(text, strategy: .iso8601)
}

private func code(_ body: () throws -> Void) -> CalendarError.Code? {
    do {
        try body()
        return nil
    } catch {
        return (error as? CalendarError)?.code
    }
}

@Test(arguments: [
    ("2026-01-01T00:00:00Z", "2026-01-01T00:00:01Z", nil),
    ("2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z", .invalidRange),
    ("2026-01-02T00:00:00Z", "2026-01-01T00:00:00Z", .invalidRange),
    ("2026-01-01T00:00:00Z", "2030-01-01T00:00:00Z", nil),
    ("2026-01-01T00:00:00Z", "2030-01-01T00:00:01Z", .rangeTooLong),
] as [(String, String, CalendarError.Code?)])
func rangeMustBePositiveAndAtMostFourYears(start: String, end: String, expected: CalendarError.Code?) {
    #expect(code { try EventRange(start: at(start), end: at(end)).validate() } == expected)
}

@Test(arguments: [
    // One day in Seoul, in the form EventKit returns.
    (seoul, "2026-03-02T15:00:00Z", "2026-03-03T14:59:59Z", "2026-03-03", "2026-03-03"),
    // Three days.
    (seoul, "2026-03-02T15:00:00Z", "2026-03-05T14:59:59Z", "2026-03-03", "2026-03-05"),
    // The end is the midnight after the last day.
    (seoul, "2026-03-02T15:00:00Z", "2026-03-04T15:00:00Z", "2026-03-03", "2026-03-04"),
    // The end equals the start.
    (seoul, "2026-03-02T15:00:00Z", "2026-03-02T15:00:00Z", "2026-03-03", "2026-03-03"),
    // A 23-hour day: New York starts daylight saving time on 8 March 2026.
    (newYork, "2026-03-08T05:00:00Z", "2026-03-09T03:59:59Z", "2026-03-08", "2026-03-08"),
])
func allDayEventsBecomeLocalDatesWithAnInclusiveEnd(
    local: TimeZone, start: String, end: String, firstDay: String, lastDay: String
) {
    let time = EventTime(start: at(start), end: at(end), isAllDay: true, timeZone: nil, local: local)
    #expect(time == .allDay(firstDay: CalendarDay(firstDay)!, lastDay: CalendarDay(lastDay)!))
}

@Test func timedEventsKeepTheirInstantsAndTimeZone() {
    let (start, end) = (at("2026-03-03T00:00:00Z"), at("2026-03-03T01:00:00Z"))
    let zoned = EventTime(start: start, end: end, isAllDay: false, timeZone: newYork, local: seoul)
    #expect(zoned == .timed(start: start, end: end, timeZone: "America/New_York"))

    let floating = EventTime(start: start, end: end, isAllDay: false, timeZone: nil, local: seoul)
    #expect(floating == .timed(start: start, end: end, timeZone: nil))
}

@Test func loadedTimeZonesKeepTheirNameEvenWhenItIsNotIANA() {
    let fixed = TimeZone(secondsFromGMT: 9 * 3600)!
    let (start, end) = (at("2026-03-03T00:00:00Z"), at("2026-03-03T01:00:00Z"))
    let time = EventTime(start: start, end: end, isAllDay: false, timeZone: fixed, local: newYork)
    #expect(time == .timed(start: start, end: end, timeZone: "GMT+0900"))

    let components = DateComponents(timeZone: fixed, year: 2026, month: 3, day: 3, hour: 9)
    #expect(Due(components, local: newYork) == .dateTime(at: start, timeZone: "GMT+0900"))
}

@Test(arguments: [
    // EventKit moves the occurrences of all-day and floating series with the default time zone.
    (.allDay, "2026-03-02T15:00:00Z", "2026-03-03T05:00:00Z", .day(CalendarDay("2026-03-03")!)),
    (.floating, "2026-03-03T00:30:00Z", "2026-03-03T14:30:00Z", .floating("2026-03-03T09:30:00")),
    (.zoned, "2026-03-02T15:00:00Z", "2026-03-02T15:00:00Z", .instant(at("2026-03-02T15:00:00Z"))),
] as [(Timing, String, String, Moment)])
func occurrenceIdentitySurvivesDetachingATimingChangeAndANewTimeZone(
    series: Timing, inSeoul: String, inNewYork: String, expected: Moment
) {
    for (date, local) in [(at(inSeoul), seoul), (at(inNewYork), newYork)] {
        #expect(
            Moment(occurrence: date, of: series, isDetached: false, series: nil, local: local) == expected)
        for changed in [Timing.allDay, .floating, .zoned] {
            #expect(
                Moment(occurrence: date, of: changed, isDetached: true, series: series, local: local)
                    == expected)
        }
    }
}

@Test func occurrenceIdentityIsInferredWhenTheSeriesIsUnknown() {
    let (midnight, morning) = (at("2026-03-02T15:00:00Z"), at("2026-03-03T00:30:00Z"))
    for changed in [Timing.allDay, .zoned] {
        #expect(
            Moment(occurrence: midnight, of: changed, isDetached: true, series: nil, local: seoul)
                == .day(CalendarDay("2026-03-03")!))
        #expect(
            Moment(occurrence: morning, of: changed, isDetached: true, series: nil, local: seoul)
                == .instant(morning))
    }
}

@Test func dueDateBecomesGregorianComponentsWithoutATime() throws {
    let due = Due.date(CalendarDay("2026-03-03")!)
    let components = try #require(try NewReminder(title: " 우유 ", due: due).validated(local: seoul).due)
    #expect(components.calendar?.identifier == .gregorian)
    #expect([components.year, components.month, components.day] == [2026, 3, 3])
    #expect(components.hour == nil)
    #expect(components.timeZone == nil)
    #expect(Due(components, local: seoul) == due)
}

@Test func dueTimeBecomesGregorianComponentsInItsTimeZone() throws {
    let due = Due.dateTime(at: at("2026-03-03T00:30:00Z"), timeZone: "America/New_York")
    let components = try due.components(local: seoul)
    #expect(components.calendar?.identifier == .gregorian)
    #expect(components.timeZone == newYork)
    #expect([components.year, components.month, components.day] == [2026, 3, 2])
    #expect([components.hour, components.minute, components.second] == [19, 30, 0])
    #expect(Due(components, local: seoul) == due)
}

@Test func floatingDueTimeUsesTheLocalClock() throws {
    let due = Due.dateTime(at: at("2026-03-03T00:30:00Z"), timeZone: nil)
    let components = try due.components(local: seoul)
    #expect(components.timeZone == nil)
    #expect([components.day, components.hour, components.minute] == [3, 9, 30])
    #expect(Due(components, local: seoul) == due)
}

@Test func dueComponentsWithoutADayAreIgnored() {
    #expect(Due(DateComponents(year: 2026, month: 3), local: seoul) == nil)
}

@Test func reminderInputIsRejectedBeforeEventKitSeesIt() throws {
    #expect(try NewReminder(title: "  우유\n", due: nil).validated(local: seoul).title == "우유")
    #expect(code { _ = try NewReminder(title: " \n", due: nil).validated(local: seoul) } == .invalidInput)

}

@Test(arguments: [
    ("Asia/Seoul", nil), ("Asia/Kolkata", nil), ("UTC", nil),
    ("Mars/Base", .invalidInput), ("GMT+0900", .invalidInput), ("GMT+9", .invalidInput),
    ("PST", .invalidInput), ("", .invalidInput),
] as [(String, CalendarError.Code?)])
func dueTimeZoneMustBeAnIANAName(name: String, expected: CalendarError.Code?) {
    let due = Due.dateTime(at: at("2026-03-03T00:30:00Z"), timeZone: name)
    #expect(code { _ = try due.components(local: seoul) } == expected)
}

@Test(arguments: [
    ("0000-06-01T00:00:00Z", "UTC", .invalidInput),
    ("0001-01-01T00:00:00Z", "UTC", nil),
    // Still year 0 in New York.
    ("0001-01-01T00:00:00Z", "America/New_York", .invalidInput),
    ("9999-12-31T23:59:59Z", "UTC", nil),
    // Already year 10000 in Seoul.
    ("9999-12-31T23:59:59Z", "Asia/Seoul", .invalidInput),
] as [(String, String, CalendarError.Code?)])
func dueYearMustBeFrom1To9999InItsTimeZone(time: String, zone: String, expected: CalendarError.Code?) throws {
    let due: Due = try JSON.decode(#"{"kind":"dateTime","at":"\#(time)","timeZone":"\#(zone)"}"#)
    #expect(code { _ = try due.components(local: seoul) } == expected)
}

@Test(arguments: ["2026-02-29", "2026-13-01", "2026-3-3", "0000-01-01", "2026-03-03T00:00:00Z", ""])
func datesThatDoNotExistAreRejected(text: String) {
    #expect(CalendarDay(text) == nil)
}

@Test func onlyTheReminderTheUserSawFits() {
    func item(
        id: String = "1", externalId: String? = nil, title: String = "우유", listName: String = "집",
        due: Due? = nil, isRecurring: Bool = false
    ) -> ReminderItem {
        ReminderItem(
            id: id, externalId: externalId, title: title, listName: listName, due: due,
            isRecurring: isRecurring)
    }
    let complete = CompletionChange(seen: item(), completed: true)
    #expect(complete.fits(item(), isCompleted: false))
    // Completed elsewhere.
    #expect(!complete.fits(item(), isCompleted: true))
    #expect(CompletionChange(seen: item(), completed: false).fits(item(), isCompleted: true))
    // The first sync of a new reminder can set this.
    #expect(complete.fits(item(externalId: "a"), isCompleted: false))

    let changed = [
        item(id: "2"), item(title: "빵"), item(listName: "회사"),
        item(due: .date(CalendarDay("2026-03-10")!)), item(isRecurring: true),
    ]
    let delete = ReminderDeletion(seen: item(), completed: false)
    let deleteDone = ReminderDeletion(seen: item(), completed: true)
    #expect(delete.fits(item(externalId: "a"), isCompleted: false))
    #expect(!delete.fits(item(), isCompleted: true))
    #expect(deleteDone.fits(item(), isCompleted: true))
    #expect(!deleteDone.fits(item(), isCompleted: false))
    for current in changed {
        #expect(!complete.fits(current, isCompleted: false), "\(current)")
        #expect(!delete.fits(current, isCompleted: false), "\(current)")
    }
}

@Test(arguments: [("2", "2"), (nil, "3"), ("gone", "3")] as [(String?, String)])
func listsAreOrderedAndOneIsTheDefaultEvenWhenEventKitNamesNone(defaultId: String?, expected: String) {
    let list = { (id: String, name: String, account: String) in
        ReminderList(id: id, name: name, account: account, isDefault: false)
    }
    let lists = ReminderList.arranged(
        [list("1", "나", "iCloud"), list("2", "가", "iCloud"), list("3", "가", "Exchange")],
        defaultId: defaultId)
    #expect(lists.map(\.id) == ["3", "2", "1"])
    #expect(lists.filter(\.isDefault).map(\.id) == [expected])
}

@Test func withoutListsThereIsNoDefault() {
    #expect(ReminderList.arranged([], defaultId: nil).isEmpty)
}

@Test(arguments: [(nil, "2"), ("1", "1"), ("gone", nil)] as [(String?, String?)])
func aReminderGoesToTheChosenListOrTheDefaultButNeverInsteadOfAListThatIsGone(
    chosen: String?, expected: String?
) {
    let lists = [
        ReminderList(id: "1", name: "가", account: "", isDefault: false),
        ReminderList(id: "2", name: "나", account: "", isDefault: true),
    ]
    #expect(ReminderList.target(among: lists, chosen: chosen)?.id == expected)
}

@Test func aRecurringReminderNeedsADueDate() throws {
    let day = Due.date(CalendarDay("2026-03-10")!)
    #expect(try NewReminder(title: "물", due: day, repeats: .daily).validated(local: seoul).due != nil)
    #expect(
        code { _ = try NewReminder(title: "물", due: nil, repeats: .daily).validated(local: seoul) }
            == .invalidInput)
}

@Test(arguments: [
    (.daily, .daily), (.weekly, .weekly), (.monthly, .monthly), (.yearly, .yearly),
] as [(Repeat, EKRecurrenceFrequency)])
func aRuleRepeatsEveryTimeWithoutAnEnd(repeats: Repeat, expected: EKRecurrenceFrequency) {
    let rule = EKRecurrenceRule(repeats)
    #expect(rule.frequency == expected)
    #expect(rule.interval == 1)
    #expect(rule.recurrenceEnd == nil)
}

private func allDay(_ first: String, _ last: String) -> EventTime {
    .allDay(firstDay: CalendarDay(first)!, lastDay: CalendarDay(last)!)
}

@Test(arguments: [
    (seoul, "2026-03-03", "2026-03-03", "2026-03-02T15:00:00Z", "2026-03-03T14:59:59Z"),
    (seoul, "2026-03-03", "2026-03-05", "2026-03-02T15:00:00Z", "2026-03-05T14:59:59Z"),
    // A 23-hour day.
    (newYork, "2026-03-08", "2026-03-08", "2026-03-08T05:00:00Z", "2026-03-09T03:59:59Z"),
])
func newAllDayEventsCoverTheirDaysAndReadBackAsTheSameDays(
    local: TimeZone, first: String, last: String, start: String, end: String
) throws {
    let time = allDay(first, last)
    let valid = try NewEvent(title: "휴가", time: time).validated(local: local)
    #expect(valid.start == at(start))
    #expect(valid.end == at(end))
    #expect(valid.isAllDay)
    #expect(valid.timeZone == nil)
    #expect(EventTime(start: valid.start, end: valid.end, isAllDay: true, timeZone: nil, local: local) == time)
}

@Test func aNewTimedEventKeepsItsInstantsAcrossMidnight() throws {
    let time = EventTime.timed(
        start: at("2026-03-10T14:00:00Z"), end: at("2026-03-10T15:00:00Z"), timeZone: "Asia/Seoul")
    let valid = try NewEvent(title: " 회의\n", time: time, url: "https://example.com/a")
        .validated(local: newYork)
    #expect(valid.title == "회의")
    #expect(valid.start == at("2026-03-10T14:00:00Z"))
    #expect(valid.end == at("2026-03-10T15:00:00Z"))
    #expect(!valid.isAllDay)
    #expect(valid.timeZone?.identifier == "Asia/Seoul")
    #expect(valid.url?.absoluteString == "https://example.com/a")
}

@Test func aNewEventWithABadTitleOrderZoneOrAddressIsRejected() {
    let (start, end) = (at("2026-03-10T14:00:00Z"), at("2026-03-10T15:00:00Z"))
    let good = EventTime.timed(start: start, end: end, timeZone: nil)
    let bad = [
        NewEvent(title: " ", time: good),
        NewEvent(title: "a", time: .timed(start: start, end: start, timeZone: nil)),
        NewEvent(title: "a", time: .timed(start: end, end: start, timeZone: nil)),
        NewEvent(title: "a", time: .timed(start: start, end: end, timeZone: "PST")),
        NewEvent(title: "a", time: allDay("2026-03-10", "2026-03-09")),
        NewEvent(title: "a", time: good, url: "file:///tmp/a"),
        NewEvent(title: "a", time: good, url: "example.com"),
        NewEvent(title: "a", time: good, url: "https://"),
    ]
    for event in bad {
        #expect(code { _ = try event.validated(local: seoul) } == .invalidInput, "\(event)")
    }
}

@Test(arguments: [
    (true, false, .calDAV, true), (true, false, .local, true), (true, false, .exchange, true),
    (false, false, .calDAV, false), (true, true, .calDAV, false), (true, false, .subscription, false),
    (true, false, .birthday, false),
] as [(Bool, Bool, EKCalendarType, Bool)])
func onlyWritableCalendarsThatAreNotSubscribedOrBirthdaysTakeEvents(
    allowsChanges: Bool, isSubscribed: Bool, type: EKCalendarType, expected: Bool
) {
    #expect(
        EventCalendar.takesEvents(allowsChanges: allowsChanges, isSubscribed: isSubscribed, type: type)
            == expected)
}
