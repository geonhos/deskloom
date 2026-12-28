import EventKit
import Foundation
import Testing

@testable import DeskloomEventKit

// Lists the occurrences of a series before and after a change for all later ones, with a small
// expander that shares nothing with the code under test. Each change either keeps every occurrence,
// moved by the same number of days and to the new clock time, or is refused.

/// An event in memory reads its days in UTC once its store is gone, so this one stays.
nonisolated(unsafe) private let store = EKEventStore()

private func zone(_ name: String) -> TimeZone { TimeZone(identifier: name)! }

private func calendar(_ zone: TimeZone) -> Calendar {
    var calendar = Calendar(identifier: .gregorian)
    calendar.timeZone = zone
    return calendar
}

private struct Clock { var hour = 0, minute = 0 }

private let utc = calendar(.gmt)

/// A day as a number, so that days can be counted without a time zone.
private func number(of date: Date, in calendar: Calendar) -> Int {
    let day = calendar.dateComponents([.year, .month, .day], from: date)
    return Int(utc.date(from: day)!.timeIntervalSince1970 / 86_400)
}

private func moment(_ number: Int, _ clock: Clock, in calendar: Calendar) -> Date {
    let day = Date(timeIntervalSince1970: Double(number) * 86_400)
    var parts = utc.dateComponents([.year, .month, .day], from: day)
    (parts.hour, parts.minute) = (clock.hour, clock.minute)
    return calendar.date(from: parts)!
}

/// The first occurrences of a series, at most `limit`.
private func expand(_ rule: EKRecurrenceRule, from start: Date, in zone: TimeZone, limit: Int) -> [Date] {
    let local = calendar(zone)
    let clock = local.dateComponents([.hour, .minute], from: start)
    let first = local.dateComponents([.year, .month, .day], from: start)
    let firstNumber = number(of: start, in: local)
    let firstWeekday = local.component(.weekday, from: start)
    let end = rule.recurrenceEnd?.endDate
    let count = rule.recurrenceEnd?.occurrenceCount ?? 0
    var found: [Date] = []

    /// Returns whether to go on.
    func add(_ day: Int) -> Bool {
        let date = moment(day, Clock(hour: clock.hour!, minute: clock.minute!), in: local)
        if let end, date > end { return false }
        if day >= firstNumber { found.append(date) }
        return found.count < limit && (count == 0 || found.count < count)
    }
    /// Nil for a day that its month does not have.
    func day(_ year: Int, _ month: Int, _ day: Int) -> Int? {
        let parts = DateComponents(year: year + (month - 1) / 12, month: (month - 1) % 12 + 1, day: day)
        guard let date = utc.date(from: parts), utc.component(.day, from: date) == day
        else { return nil }
        return Int(date.timeIntervalSince1970 / 86_400)
    }

    for step in 0..<5000 {
        let steps = step * rule.interval
        var days: [Int]
        switch rule.frequency {
        case .daily: days = [firstNumber + steps]
        case .weekly:
            let weekdays = rule.daysOfTheWeek?.map(\.dayOfTheWeek.rawValue) ?? [firstWeekday]
            days = weekdays.map { firstNumber - firstWeekday + $0 + 7 * steps }.sorted()
        case .monthly:
            let monthDays = rule.daysOfTheMonth?.map(\.intValue) ?? [first.day!]
            days = monthDays.compactMap { day(first.year!, first.month! + steps, $0) }.sorted()
        case .yearly:
            let monthDays = rule.daysOfTheMonth?.map(\.intValue) ?? [first.day!]
            days = monthDays.compactMap { day(first.year! + steps, first.month!, $0) }.sorted()
        @unknown default: days = []
        }
        // EventKit writes "the 31st or else the last day of the month" in this way.
        if rule.setPositions == [-1] { days = days.suffix(1) }
        for day in days where !add(day) { return found }
    }
    return found
}

private struct Series {
    let name: String
    let day: String
    let frequency: EKRecurrenceFrequency
    var interval = 1
    var weekdays: [EKWeekday]?
    var monthDays: [Int]?
    /// The number of the occurrence that is the last one. It is in another season than the first.
    let last: Int
    /// EventKit changes a rule for the 29th to the 31st, as it is put into an event, so that no month is
    /// left out. Rules of other apps can leave out months.
    var isOfAnotherApp = false

    func event(_ start: Date, _ length: TimeInterval, _ zone: TimeZone?, _ end: EKRecurrenceEnd?) -> EKEvent {
        let event = EKEvent(eventStore: store)
        if isOfAnotherApp { event.recurrenceRules = [rule(end)] }
        event.isAllDay = zone == nil
        event.timeZone = zone
        event.startDate = start
        event.endDate = start + length
        if !isOfAnotherApp { event.recurrenceRules = [rule(end)] }
        return event
    }

    func lastStart(from start: Date, _ zone: TimeZone?) -> Date {
        let rule = event(start, 3600, zone, nil).recurrenceRules![0]
        return expand(rule, from: start, in: zone ?? .current, limit: last + 1).last!
    }

    private func rule(_ end: EKRecurrenceEnd?) -> EKRecurrenceRule {
        EKRecurrenceRule(
            recurrenceWith: frequency, interval: interval,
            daysOfTheWeek: weekdays?.map { EKRecurrenceDayOfWeek($0) },
            daysOfTheMonth: monthDays?.map { NSNumber(value: $0) }, monthsOfTheYear: nil, weeksOfTheYear: nil,
            daysOfTheYear: nil, setPositions: nil, end: end)
    }
}

/// 13 January 2026 is a Tuesday.
private let allSeries = [
    Series(name: "daily", day: "2026-01-13", frequency: .daily, last: 100),
    Series(name: "weekly", day: "2026-01-13", frequency: .weekly, last: 24),
    Series(name: "weekly on Tuesday", day: "2026-01-13", frequency: .weekly, weekdays: [.tuesday], last: 24),
    Series(name: "every other week", day: "2026-01-13", frequency: .weekly, interval: 2, last: 12),
    Series(
        name: "weekly on Tuesday and Friday", day: "2026-01-13", frequency: .weekly,
        weekdays: [.tuesday, .friday], last: 47),
    Series(name: "monthly on the 13th", day: "2026-01-13", frequency: .monthly, last: 5),
    Series(name: "monthly on day 13", day: "2026-01-13", frequency: .monthly, monthDays: [13], last: 5),
    Series(name: "monthly on the 28th", day: "2026-01-28", frequency: .monthly, last: 5),
    Series(name: "monthly on the 29th", day: "2026-01-29", frequency: .monthly, last: 5),
    Series(name: "monthly on the 30th", day: "2026-01-30", frequency: .monthly, last: 5),
    Series(name: "monthly on the 31st", day: "2026-01-31", frequency: .monthly, last: 5),
    Series(name: "only on a 29th", day: "2026-01-29", frequency: .monthly, last: 5, isOfAnotherApp: true),
    Series(name: "only on a 30th", day: "2026-01-30", frequency: .monthly, last: 5, isOfAnotherApp: true),
    Series(name: "only on a 31st", day: "2026-01-31", frequency: .monthly, last: 3, isOfAnotherApp: true),
    Series(name: "yearly on 13 January", day: "2026-01-13", frequency: .yearly, last: 3),
    Series(name: "yearly on 31 December", day: "2026-12-31", frequency: .yearly, last: 3),
    Series(name: "yearly on 27 February", day: "2026-02-27", frequency: .yearly, last: 3),
    Series(name: "yearly on 29 February", day: "2028-02-29", frequency: .yearly, last: 2),
    Series(name: "only on a 29 February", day: "2028-02-29", frequency: .yearly, last: 2, isOfAnotherApp: true),
]

private enum End: CaseIterable {
    case never, atTheLastStart, aMinuteLater, atMidnightBefore, atTheEndOfTheDay, count

    func rule(last: Date, number: Int, in zone: TimeZone) -> EKRecurrenceEnd? {
        let midnight = calendar(zone).startOfDay(for: last)
        let nextMidnight = calendar(zone).date(byAdding: .day, value: 1, to: midnight)!
        return switch self {
        case .never: nil
        case .atTheLastStart: EKRecurrenceEnd(end: last)
        case .aMinuteLater: EKRecurrenceEnd(end: last + 60)
        case .atMidnightBefore: EKRecurrenceEnd(end: midnight)
        case .atTheEndOfTheDay: EKRecurrenceEnd(end: nextMidnight - 1)
        case .count: EKRecurrenceEnd(occurrenceCount: number + 1)
        }
    }
}

private struct Move {
    let name: String
    var days = 0
    /// Nil keeps the clock time.
    var clock: Clock?
    var length: TimeInterval = 3600
}

private let moves = [
    Move(name: "longer", length: 5400),
    Move(name: "later on the day", clock: Clock(hour: 22)),
    Move(name: "earlier on the day", clock: Clock(hour: 0, minute: 15)),
    Move(name: "over midnight, later", days: 1, clock: Clock(hour: 0, minute: 30)),
    Move(name: "over midnight, earlier", days: -1, clock: Clock(hour: 23, minute: 30)),
    Move(name: "a day later", days: 1),
    Move(name: "two days earlier", days: -2),
    Move(name: "a week later", days: 7),
]

/// What came of a table of changes.
private struct Outcome {
    /// The occurrences before the change that was made last. The next one is often of the same series.
    private var last: (key: String, dates: [Date]) = ("", [])
    var cases = 0
    var kept: Set<String> = []
    var refused: Set<String> = []
    var broken: [String] = []

    /// Makes one change and compares the occurrences. `name` says what decides whether it is refused.
    mutating func add(
        _ name: String, detail: String, event: EKEvent, zone old: TimeZone, time: EventTime, zone new: TimeZone,
        days: Int, local: TimeZone
    ) {
        cases += 1
        let limit = 110
        // Without the address of the rule in memory.
        let rule = "\(event.recurrenceRules![0])".split(separator: ">").last ?? ""
        let key = "\(old.identifier) \(event.startDate!) \(rule)"
        if last.key != key {
            last = (key, expand(event.recurrenceRules![0], from: event.startDate, in: old, limit: limit))
        }
        let before = last.dates
        let (oldStart, wasAllDay, oldRule) = (event.startDate!, event.isAllDay, event.recurrenceRules![0])
        let oldEnd = oldRule.recurrenceEnd?.endDate
        do {
            try EventChanges(time: time).apply(to: event, span: .future, local: local)
        } catch {
            if (error as? CalendarError)?.code == .seriesDays {
                refused.insert(name)
            } else {
                broken.append("\(name), \(detail): \(error)")
            }
            return
        }
        kept.insert(name)
        let after = expand(event.recurrenceRules![0], from: event.startDate, in: new, limit: limit)
        let (there, here) = (calendar(old), calendar(new))
        let clock = { here.dateComponents([.hour, .minute], from: $0) }
        let start = clock(event.startDate)
        var isSame =
            before.count == after.count
            && zip(before, after).allSatisfy {
                number(of: $1, in: here) - number(of: $0, in: there) == days && clock($1) == start
            }
        // Without a new start the rule stays as it was.
        if event.startDate == oldStart && event.isAllDay == wasAllDay {
            let rule = event.recurrenceRules![0]
            isSame =
                isSame && rule.recurrenceEnd?.endDate == oldEnd && rule.daysOfTheWeek == oldRule.daysOfTheWeek
                && rule.daysOfTheMonth == oldRule.daysOfTheMonth
        }
        if !isSame { broken.append("\(name), \(detail): \(before.count) -> \(after.count)") }
    }
}

private func number(_ day: String) -> Int {
    number(of: try! Date("\(day)T00:00:00Z", strategy: .iso8601), in: utc)
}

private func text(_ number: Int) -> CalendarDay {
    CalendarDay(containing: Date(timeIntervalSince1970: Double(number) * 86_400), in: .gmt)
}

/// Names a change by what decides whether it is refused.
private func label(_ series: Series, _ end: End, _ move: Move) -> String {
    if end == .count && move.days != 0 { return "counted, \(move.name)" }
    if series.isOfAnotherApp && move.days == 0 && move.clock != nil && ![.never, .count].contains(end) {
        return "leaves out months until a date, \(move.name)"
    }
    return "\(series.name), \(move.name)"
}

private let refused: Set<String> = {
    // Those that name more than their start, those whose months or years do not all have the old and
    // the new day, and those that would begin to count again.
    let toAnotherDay = [
        "weekly on Tuesday and Friday", "monthly on the 29th", "monthly on the 30th", "monthly on the 31st",
        "yearly on 29 February", "only on a 29th", "only on a 30th", "only on a 31st", "only on a 29 February",
        "counted",
    ]
    let all = toAnotherDay.flatMap { name in moves.filter { $0.days != 0 }.map { "\(name), \($0.name)" } }
    return Set(all).union([
        "monthly on the 28th, over midnight, later", "monthly on the 28th, a day later",
        "monthly on the 28th, a week later", "yearly on 27 February, a week later",
        // A new end would make EventKit fill in the months.
        "leaves out months until a date, later on the day", "leaves out months until a date, earlier on the day",
    ])
}()

@Test func aTimedSeriesKeepsEveryOccurrenceOrIsRefused() {
    var outcome = Outcome()
    let zones = ["Asia/Seoul", "America/New_York", "Europe/London", "America/Los_Angeles", "UTC", "Australia/Sydney"]
    for name in zones {
        for device in ["Asia/Seoul", "America/New_York", "UTC", "Australia/Sydney"] {
            for clock in [Clock(hour: 21), Clock(hour: 0, minute: 30)] {
                for series in allSeries {
                    let start = moment(number(series.day), clock, in: calendar(zone(name)))
                    let last = series.lastStart(from: start, zone(name))
                    for end in End.allCases {
                        for move in moves {
                            let rule = end.rule(last: last, number: series.last, in: zone(name))
                            let new = moment(number(series.day) + move.days, move.clock ?? clock, in: calendar(zone(name)))
                            outcome.add(
                                label(series, end, move),
                                detail: "\(name) \(clock.hour)h on a device in \(device), \(end)",
                                event: series.event(start, 3600, zone(name), rule), zone: zone(name),
                                time: .timed(start: new, end: new + move.length, timeZone: name), zone: zone(name),
                                days: move.days, local: zone(device))
                        }
                    }
                }
            }
        }
    }
    #expect(outcome.cases == 6 * 4 * 2 * 19 * 6 * 8)
    #expect(outcome.broken.count == 0, "\(outcome.broken.prefix(5))")
    #expect(outcome.refused == refused)
    // Neither the time zones nor the kind of end date decide it.
    #expect(outcome.kept.isDisjoint(with: outcome.refused))
}

/// EventKit places whole days with the time zone of the process, so run this in several.
@Test func anAllDaySeriesKeepsEveryOccurrenceOrIsRefused() {
    var outcome = Outcome()
    let local = TimeZone.current
    for series in allSeries {
        let first = number(series.day)
        let start = moment(first, Clock(), in: calendar(local))
        let last = series.lastStart(from: start, nil)
        for end in End.allCases {
            for move in moves where move.clock == nil {
                let rule = end.rule(last: last, number: series.last, in: local)
                outcome.add(
                    label(series, end, move), detail: "\(end)",
                    event: series.event(start, 86_399, nil, rule), zone: local,
                    time: .allDay(
                        firstDay: text(first + move.days),
                        lastDay: text(first + move.days + (move.name == "longer" ? 1 : 0))),
                    zone: local, days: move.days, local: local)
            }
        }
    }
    #expect(outcome.cases == 19 * 6 * 4)
    #expect(outcome.broken.count == 0, "\(outcome.broken.prefix(5))")
    #expect(outcome.refused == refused.filter { !$0.contains("midnight") && !$0.contains("on the day") })
    #expect(outcome.kept.isDisjoint(with: outcome.refused))
}

@Test func aSeriesBecomesAllDayOrTimedOnlyWithoutAnEndDate() {
    var outcome = Outcome()
    let local = TimeZone.current
    for series in allSeries where series.weekdays?.count != 2 && series.day == "2026-01-13" {
        for end in End.allCases {
            let kind = [.never, .count].contains(end) ? "without an end date" : "with an end date"
            for name in ["Asia/Seoul", "America/New_York", "UTC"] {
                let start = moment(number(series.day), Clock(hour: 21), in: calendar(zone(name)))
                let last = series.lastStart(from: start, zone(name))
                let day = number(series.day)
                outcome.add(
                    "to all-day \(kind)", detail: "\(series.name), \(name), \(end)",
                    event: series.event(
                        start, 3600, zone(name), end.rule(last: last, number: series.last, in: zone(name))),
                    zone: zone(name), time: .allDay(firstDay: text(day), lastDay: text(day)), zone: local, days: 0,
                    local: local)
                let midnight = moment(day, Clock(), in: calendar(local))
                let lastMidnight = moment(number(of: last, in: calendar(zone(name))), Clock(), in: calendar(local))
                outcome.add(
                    "to timed \(kind)", detail: "\(series.name), \(name), \(end)",
                    event: series.event(
                        midnight, 86_399, nil, end.rule(last: lastMidnight, number: series.last, in: local)),
                    zone: local, time: .timed(start: start, end: start + 3600, timeZone: name), zone: zone(name),
                    days: 0, local: local)
            }
        }
    }
    #expect(outcome.broken.count == 0, "\(outcome.broken.prefix(5))")
    #expect(outcome.refused == ["to all-day with an end date", "to timed with an end date"])
    #expect(outcome.kept == ["to all-day without an end date", "to timed without an end date"])
}
