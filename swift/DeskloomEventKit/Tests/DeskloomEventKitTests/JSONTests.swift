import Foundation
import Testing

@testable import DeskloomEventKit

private func at(_ text: String) -> Date {
    try! Date(text, strategy: .iso8601)
}

@Test func eventsAreWrittenInTheAgreedShape() {
    let timed = CalendarEvent(
        id: "1", externalId: "a", title: "회의", calendarName: "업무",
        time: .timed(start: at("2026-03-10T05:00:00Z"), end: at("2026-03-10T06:00:00Z"), timeZone: nil),
        occurrenceDate: .instant(at("2026-03-09T01:00:00Z")), isDetached: true, isRecurring: true,
        url: "https://exam.example/a?b=1")
    #expect(
        JSON.reply { [timed] } == """
            {"ok":[{"calendarName":"업무","externalId":"a","id":"1","isDetached":true,"isRecurring":true,\
            "occurrenceDate":"2026-03-09T01:00:00Z","time":{"end":"2026-03-10T06:00:00Z","kind":"timed",\
            "start":"2026-03-10T05:00:00Z","timeZone":null},"title":"회의","url":"https://exam.example/a?b=1"}]}
            """)

    let allDay = EventTime.allDay(firstDay: CalendarDay("2026-03-10")!, lastDay: CalendarDay("2026-03-12")!)
    #expect(
        JSON.reply { allDay } == #"{"ok":{"firstDay":"2026-03-10","kind":"allDay","lastDay":"2026-03-12"}}"#)
}

@Test func errorsAreWrittenWithACodeAndAMessage() {
    let typed = JSON.reply { () throws -> [Int] in throw CalendarError(.notAuthorized, "no") }
    #expect(typed == #"{"error":{"code":"notAuthorized","message":"no"}}"#)

    let other = JSON.reply { () throws -> [Int] in throw CocoaError(.featureUnsupported) }
    #expect(other.hasPrefix(#"{"error":{"code":"eventKit","message":"#))
}

@Test func requestsFromRustAreRead() throws {
    let range: EventRange = try JSON.decode(#"{"start":"2026-03-10T00:00:00Z","end":"2026-03-17T00:00:00Z"}"#)
    #expect(range.start == at("2026-03-10T00:00:00Z"))
    #expect(range.end == at("2026-03-17T00:00:00Z"))

    #expect(try JSON.decode(#""reminders""#) as AccessKind == .reminders)

    let plain: NewReminder = try JSON.decode(#"{"title":"우유","due":null}"#)
    #expect(plain.due == nil)
    #expect(plain.listId == nil)
    let listed: NewReminder = try JSON.decode(#"{"title":"우유","due":null,"listId":"a"}"#)
    #expect(listed.listId == "a")
    #expect(listed.repeats == nil)
    for repeats in Repeat.allCases {
        let new: NewReminder = try JSON.decode(#"{"title":"물","due":null,"repeats":"\#(repeats)"}"#)
        #expect(new.repeats == repeats)
    }
    let dated: NewReminder = try JSON.decode(#"{"title":"우유","due":{"kind":"date","date":"2026-03-10"}}"#)
    #expect(dated.due == .date(CalendarDay("2026-03-10")!))
    let timed: NewReminder = try JSON.decode(
        #"{"title":"우유","due":{"kind":"dateTime","at":"2026-03-10T00:00:00Z","timeZone":"Asia/Seoul"}}"#)
    #expect(timed.due == .dateTime(at: at("2026-03-10T00:00:00Z"), timeZone: "Asia/Seoul"))
}

@Test func aReminderSentBackUnchangedFitsWhatItWasReadFrom() throws {
    let components = DateComponents(
        timeZone: TimeZone(identifier: "Asia/Seoul"),
        year: 2026, month: 3, day: 10, hour: 9, minute: 0, second: 30, nanosecond: 500_000_000)
    let dues: [Due?] = [
        nil, .date(CalendarDay("2026-03-10")!), Due(components, local: .gmt),
    ]
    for due in dues {
        let current = ReminderItem(
            id: "1", externalId: "a", title: "우유", listName: "집", due: due, isRecurring: true)
        let reply = JSON.reply { current }
        let seen = reply.dropFirst(#"{"ok":"#.count).dropLast()
        let change: CompletionChange = try JSON.decode(#"{"seen":\#(seen),"completed":true}"#)
        #expect(change.fits(current, isCompleted: false), "\(reply)")
    }
}

@Test(arguments: [
    "", "{}", #"{"title":"우유","due":{"kind":"date","date":"2026-02-30"}}"#,
    #"{"title":"우유","due":{"kind":"someday"}}"#,
])
func unreadableRequestsAreInvalidInput(text: String) {
    #expect {
        _ = try JSON.decode(text) as NewReminder
    } throws: { ($0 as? CalendarError)?.code == .invalidInput }
}

@Test func aNewEventIsReadFromTheRequest() throws {
    let timed: NewEvent = try JSON.decode(
        #"{"title":"회의","time":{"kind":"timed","start":"2026-03-10T14:00:00Z","end":"2026-03-10T15:00:00Z","timeZone":"Asia/Seoul"},"calendarId":"a","notes":null,"url":null}"#)
    #expect(timed.calendarId == "a")
    #expect(
        timed.time
            == .timed(
                start: try Date("2026-03-10T14:00:00Z", strategy: .iso8601),
                end: try Date("2026-03-10T15:00:00Z", strategy: .iso8601), timeZone: "Asia/Seoul"))
    let allDay: NewEvent = try JSON.decode(
        #"{"title":"시험","time":{"kind":"allDay","firstDay":"2026-03-10","lastDay":"2026-03-12"},"calendarId":null,"notes":"메모","url":"https://example.com"}"#)
    #expect(allDay.time == .allDay(firstDay: CalendarDay("2026-03-10")!, lastDay: CalendarDay("2026-03-12")!))
    #expect(allDay.notes == "메모")
    #expect(allDay.url == "https://example.com")
}
