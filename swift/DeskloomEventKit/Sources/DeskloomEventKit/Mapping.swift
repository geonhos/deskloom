import EventKit
import Foundation

// Conversions between EventKit's values and ours. None of these touch the event store.

extension EventRange {
    /// EventKit silently cuts ranges over four years, so they are rejected here.
    func validate() throws {
        guard end > start else {
            throw CalendarError(.invalidRange, "the range must end after it starts")
        }
        let utc = Calendar.gregorian(in: .gmt)
        if let limit = utc.date(byAdding: .year, value: 4, to: start), end > limit {
            throw CalendarError(.rangeTooLong, "the range must not be longer than four years")
        }
    }
}

extension EventTime {
    /// EventKit gives all-day events as instants in the default time zone (`local`). They end at
    /// 23:59:59 on the last day, or at the midnight after it.
    init(start: Date, end: Date, isAllDay: Bool, timeZone: TimeZone?, local: TimeZone) {
        if isAllDay {
            let lastMoment = max(start, end.addingTimeInterval(-1))
            self = .allDay(
                firstDay: CalendarDay(containing: start, in: local),
                lastDay: CalendarDay(containing: lastMoment, in: local)
            )
        } else {
            self = .timed(start: start, end: end, timeZone: timeZone?.identifier)
        }
    }
}

extension EventTime {
    /// For an all-day event, the midnight that starts its first day.
    func start(local: TimeZone) -> Date {
        switch self {
        case .timed(let start, _, _): start
        case .allDay(let firstDay, _): firstDay.midnight(after: 0, in: local)
        }
    }
}

extension Alert: Comparable {
    /// Those before the start first, then the fixed times, then the places.
    public static func < (one: Alert, other: Alert) -> Bool { one.order < other.order }

    private var order: (Int, Double) {
        switch self {
        case .offset(let seconds): (0, Double(seconds))
        case .at(let date): (1, date.timeIntervalSince1970)
        case .place: (2, 0)
        }
    }
}

extension CalendarDay {
    /// The start of the day that is `days` later.
    func midnight(after days: Int, in local: TimeZone) -> Date {
        let calendar = Calendar.gregorian(in: local)
        // Noon exists on every day, midnight does not.
        return calendar.startOfDay(for: calendar.date(byAdding: .day, value: days, to: noon(in: local))!)
    }

    func noon(in local: TimeZone) -> Date {
        Calendar.gregorian(in: local).date(from: DateComponents(year: year, month: month, day: day, hour: 12))!
    }
}

extension CalendarEvent {
    /// Whether this is the one that the user saw, at the place where it was.
    func isSameOccurrence(as seen: CalendarEvent) -> Bool {
        !id.isEmpty && id == seen.id && occurrenceDate == seen.occurrenceDate && time == seen.time
    }
}

/// What the start of an event is tied to.
enum Timing {
    case allDay, floating, zoned

    init(isAllDay: Bool, timeZone: TimeZone?) {
        self = isAllDay ? .allDay : timeZone == nil ? .floating : .zoned
    }
}

extension Moment {
    /// EventKit gives every occurrence date as an instant. For all-day and floating series that
    /// instant depends on the default time zone (`local`), so it is turned back into what it means.
    ///
    /// A detached occurrence can have another timing than its series, so `series` decides. If it is
    /// unknown, the date itself decides: all-day series always place occurrences at midnight.
    init(occurrence date: Date, of event: Timing, isDetached: Bool, series: Timing?, local: TimeZone) {
        let calendar = Calendar.gregorian(in: local)
        let timing: Timing =
            if !isDetached {
                event
            } else if let series {
                series
            } else if calendar.startOfDay(for: date) == date {
                .allDay
            } else if event == .allDay {
                .zoned
            } else {
                event
            }
        switch timing {
        case .allDay: self = .day(CalendarDay(containing: date, in: local))
        case .floating:
            let style = Date.ISO8601FormatStyle(timeZone: local)
                .year().month().day().dateSeparator(.dash)
                .dateTimeSeparator(.standard).time(includingFractionalSeconds: false)
            self = .floating(date.formatted(style))
        case .zoned: self = .instant(date)
        }
    }
}

extension NewReminder {
    /// Returns the trimmed title and the due date components, or throws `invalidInput`.
    func validated(local: TimeZone) throws -> (title: String, due: DateComponents?) {
        let title = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !title.isEmpty else {
            throw CalendarError(.invalidInput, "the title must not be empty")
        }
        guard repeats == nil || due != nil else {
            throw CalendarError(.invalidInput, "a recurring reminder needs a due date")
        }
        return (title, try due?.components(local: local))
    }
}

extension NewEvent {
    /// What to put into an EventKit event, or throws `invalidInput`. An all-day event starts at the
    /// midnight that starts its first day and ends a second before the one that ends its last day,
    /// which is the form EventKit returns.
    func validated(local: TimeZone) throws -> (
        title: String, start: Date, end: Date, isAllDay: Bool, timeZone: TimeZone?, url: URL?
    ) {
        let title = try trimmedTitle(title)
        var link: URL?
        if let url {
            guard let parsed = URL(string: url), ["http", "https"].contains(parsed.scheme?.lowercased()),
                parsed.host()?.isEmpty == false
            else {
                throw CalendarError(.invalidInput, "not a web address: \(url)")
            }
            link = parsed
        }
        let time = try time.validated(local: local)
        return (title, time.start, time.end, time.isAllDay, time.timeZone, link)
    }
}

private func trimmedTitle(_ title: String) throws -> String {
    let title = title.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !title.isEmpty else {
        throw CalendarError(.invalidInput, "the title must not be empty")
    }
    return title
}

extension EventTime {
    /// What to put into an EventKit event, or throws `invalidInput`. `known` is a time zone that is
    /// accepted whatever its name is.
    func validated(local: TimeZone, known: TimeZone? = nil) throws -> (
        start: Date, end: Date, isAllDay: Bool, timeZone: TimeZone?
    ) {
        switch self {
        case .timed(let start, let end, let identifier):
            guard end > start else {
                throw CalendarError(.invalidInput, "the event must end after it starts")
            }
            let timeZone = try identifier.map { $0 == known?.identifier ? known! : try namedTimeZone($0) }
            return (start, end, false, timeZone)
        case .allDay(let firstDay, let lastDay):
            let start = firstDay.midnight(after: 0, in: local)
            let end = lastDay.midnight(after: 1, in: local).addingTimeInterval(-1)
            guard end > start else {
                throw CalendarError(.invalidInput, "the last day must not be before the first")
            }
            return (start, end, true, nil)
        }
    }
}

extension EventDetails {
    /// Whether this still is what the user saw. The external identifier does not count, because a
    /// sync can set a new one. The address is in `link`. That it is read only has its own error.
    func isUnchanged(since seen: EventDetails) -> Bool {
        event.isSameOccurrence(as: seen.event) && event.title == seen.event.title
            && event.calendarName == seen.event.calendarName && event.isDetached == seen.event.isDetached
            && event.isRecurring == seen.event.isRecurring && calendarId == seen.calendarId
            && location == seen.location && notes == seen.notes && link == seen.link
            && recurrence == seen.recurrence && alerts == seen.alerts
    }

    /// Throws unless this still is what the user saw and can be changed.
    func check(against seen: EventDetails) throws {
        guard isUnchanged(since: seen) else {
            throw CalendarError(.conflict, "the event changed since it was read")
        }
        if let readOnly {
            throw CalendarError(.readOnly, "the event is read only because of its \(readOnly.rawValue)")
        }
    }

    /// A detached occurrence is no part of the later ones, and an event without a rule has none.
    func check(_ span: EventSpan) throws {
        guard span == .this || recurrence != nil else {
            throw CalendarError(.invalidInput, "the event has no later occurrences")
        }
    }
}

extension ReadOnly {
    init?(calendarTakesEvents: Bool, hasAttendees: Bool) {
        if !calendarTakesEvents {
            self = .calendar
        } else if hasAttendees {
            self = .attendees
        } else {
            return nil
        }
    }
}

extension EventChanges {
    /// Puts the changes into an event, but not its calendar, and saves nothing.
    func apply(to event: EKEvent, span: EventSpan, local: TimeZone) throws {
        if let title { event.title = try trimmedTitle(title) }
        if let time {
            let known = event.isAllDay ? nil : event.timeZone
            let valid = try time.validated(local: local, known: known)
            // A new rule names no days.
            if span == .future, repeats == nil {
                let new = Timetable(
                    start: valid.start, isAllDay: valid.isAllDay, timeZone: valid.timeZone, local: local)
                try fitRule(of: event, to: new, local: local)
            }
            event.isAllDay = valid.isAllDay
            event.startDate = valid.start
            event.endDate = valid.end
            event.timeZone = valid.timeZone
        }
        if let location { event.location = location.isEmpty ? nil : location }
        if let notes { event.notes = notes.isEmpty ? nil : notes }
        if let repeats { try event.setRepeats(repeats.to, local: local) }
        if let alert { event.setAlert(alert.to) }
    }

    /// Makes the rule of a series fit its new time, which the event does not have yet. After that the
    /// series has as many occurrences as before, each moved by the same number of days and to the new
    /// clock time. Throws `seriesDays` if that is not certain.
    private func fitRule(of event: EKEvent, to new: Timetable, local: TimeZone) throws {
        let old = Timetable(event, local: local)
        let rules = event.recurrenceRules ?? []
        // A new length or title is no reason to touch the rule.
        guard new != old, let rule = rules.first, let recurrence = Recurrence(rules, local: local) else { return }
        let refusal = CalendarError(.seriesDays, "the rule cannot follow the series to its new time")
        guard rules.count == 1 else { throw refusal }

        let days = old.firstDay.days(until: new.firstDay)
        if days != 0 {
            // A series that is counted would begin to count again. Days that a rule names do not move
            // along, but those that say no more than the start can be left out.
            guard recurrence.count == nil, recurrence.namesOnlyStart(old.firstDay),
                recurrence.movesEvenly(from: old.firstDay, by: days)
            else { throw refusal }
        }
        var end = rule.recurrenceEnd
        if let date = end?.endDate {
            let lastDay = old.lastDay(by: date)
            // The end means something else in another time zone, and for whole days.
            guard old.isSameKind(as: new), old.firstDay.days(until: lastDay) >= 0 else { throw refusal }
            end = EKRecurrenceEnd(end: new.end(of: lastDay.adding(days)))
        }
        if days != 0 && recurrence.namesDays {
            event.recurrenceRules = [
                EKRecurrenceRule(recurrenceWith: rule.frequency, interval: rule.interval, end: end)
            ]
        } else if end?.endDate != nil {
            rule.recurrenceEnd = end
            event.recurrenceRules = [rule]
            // EventKit turns a rule for the 31st that leaves out the short months into one that does not.
            guard Recurrence(event.recurrenceRules ?? [], local: local)?.monthDays == recurrence.monthDays
            else { throw refusal }
        }
    }
}

/// When the occurrences of a series start: at a clock time in a time zone of its own, or with the
/// days of the device. All days here are those of that time zone.
struct Timetable: Equatable {
    private let isAllDay: Bool
    /// Nil for a floating series, which follows the clocks of the device.
    private let named: TimeZone?
    private let zone: TimeZone
    let firstDay: CalendarDay
    private let clock: DateComponents

    init(start: Date, isAllDay: Bool, timeZone: TimeZone?, local: TimeZone) {
        self.isAllDay = isAllDay
        named = isAllDay ? nil : timeZone
        zone = named ?? local
        firstDay = CalendarDay(containing: start, in: zone)
        // Without parts of a second, which do not come back from the screen.
        clock =
            isAllDay
            ? DateComponents() : Calendar.gregorian(in: zone).dateComponents([.hour, .minute, .second], from: start)
    }

    func isSameKind(as other: Timetable) -> Bool {
        isAllDay == other.isAllDay && named?.identifier == other.named?.identifier
    }

    /// The last day on which an occurrence starts by `end`.
    func lastDay(by end: Date) -> CalendarDay {
        let day = CalendarDay(containing: end, in: zone)
        return start(on: day) <= end ? day : day.adding(-1)
    }

    func start(on day: CalendarDay) -> Date {
        if isAllDay { return day.midnight(after: 0, in: zone) }
        var parts = clock
        (parts.year, parts.month, parts.day) = (day.year, day.month, day.day)
        return Calendar.gregorian(in: zone).date(from: parts)!
    }

    /// An end for a series whose last occurrence is on this day.
    func end(of day: CalendarDay) -> Date { day.lastStart(isAllDay: isAllDay, in: zone) }
}

extension Timetable {
    init(_ event: EKEvent, local: TimeZone) {
        self.init(start: event.startDate, isAllDay: event.isAllDay, timeZone: event.timeZone, local: local)
    }
}

extension CalendarDay {
    func adding(_ days: Int) -> CalendarDay {
        CalendarDay(containing: midnight(after: days, in: .gmt), in: .gmt)
    }

    func days(until other: CalendarDay) -> Int {
        let day: TimeInterval = 86_400
        return Int((other.noon(in: .gmt).timeIntervalSince(noon(in: .gmt)) / day).rounded())
    }

    /// A moment that lets a series still take place on this day, but not on the next one.
    func lastStart(isAllDay: Bool, in zone: TimeZone) -> Date {
        // An all-day series can be saved with its last day in UTC, and noon is on the same day there in
        // nearly every time zone.
        isAllDay ? noon(in: zone) : midnight(after: 1, in: zone).addingTimeInterval(-1)
    }
}

extension EKEvent {
    /// The event has its time already, because the repeats begin with it.
    func setRepeats(_ repeats: Repeats?, local: TimeZone) throws {
        guard let repeats else {
            recurrenceRules = nil
            return
        }
        var end: Date?
        if let until = repeats.until {
            end = until.lastStart(isAllDay: isAllDay, in: local)
            guard end! >= startDate else {
                throw CalendarError(.invalidInput, "the repeats must not end before the event starts")
            }
        }
        recurrenceRules = [EKRecurrenceRule(repeats.every, end: end.map(EKRecurrenceEnd.init(end:)))]
    }

    /// Takes the place of all alerts.
    func setAlert(_ seconds: Int?) {
        alarms = seconds.map { [EKAlarm(relativeOffset: TimeInterval($0))] }
    }
}

extension Recurrence {
    var namesDays: Bool { hasMore || !weekdays.isEmpty || !monthDays.isEmpty || !months.isEmpty }

    /// Whether the rule would mean the same without its days for an event that starts on this day.
    func namesOnlyStart(_ start: CalendarDay) -> Bool {
        let weekday = Calendar.gregorian(in: .gmt).component(.weekday, from: start.noon(in: .gmt)) - 1
        let isSameDay = monthDays.isEmpty || monthDays == [start.day]
        if hasMore { return false }
        return switch every {
        case .daily: !namesDays
        case .weekly:
            monthDays.isEmpty && months.isEmpty && (weekdays.isEmpty || weekdays == [Weekday(weekday: weekday, week: 0)])
        case .monthly: weekdays.isEmpty && months.isEmpty && isSameDay
        case .yearly: weekdays.isEmpty && (months.isEmpty || months == [start.month]) && isSameDay
        }
    }

    /// Whether all occurrences move by as many days as the first one. The 31st is not in every month, and
    /// the days from the 27th of February to the 6th of March are not as many in every year.
    func movesEvenly(from start: CalendarDay, by days: Int) -> Bool {
        switch every {
        case .daily, .weekly: return true
        case .monthly: return start.day <= 28 && (1...28).contains(start.day + days)
        case .yearly:
            // One of four years in a row is a leap year.
            let moved = (2001...2004).map { year in
                CalendarDay(String(format: "%04d-%02d-%02d", year, start.month, start.day))?.adding(days)
            }
            return moved.allSatisfy { $0 != nil && $0?.month == moved[0]?.month && $0?.day == moved[0]?.day }
        }
    }
}

private func namedTimeZone(_ identifier: String) throws -> TimeZone {
    // Foundation also accepts offsets (`GMT+9`) and abbreviations (`PST`), and its list of known
    // names lacks valid ones such as `Asia/Kolkata`.
    guard identifier.contains("/") || ["UTC", "GMT"].contains(identifier),
        let known = TimeZone(identifier: identifier)
    else {
        throw CalendarError(.invalidInput, "not an IANA time zone name: \(identifier)")
    }
    return known
}

extension EventCalendar {
    /// Whether new events can go into a calendar with these properties.
    static func takesEvents(allowsChanges: Bool, isSubscribed: Bool, type: EKCalendarType) -> Bool {
        allowsChanges && !isSubscribed && type != .subscription && type != .birthday
    }
}

extension ReminderList {
    /// Orders the lists and marks the default one. EventKit can have no default list although there
    /// are lists, so then it is the first one.
    static func arranged(_ lists: [ReminderList], defaultId: String?) -> [ReminderList] {
        var lists = lists.sorted { ($0.name, $0.account, $0.id) < ($1.name, $1.account, $1.id) }
        let index = lists.firstIndex { $0.id == defaultId } ?? lists.indices.first
        for i in lists.indices { lists[i].isDefault = i == index }
        return lists
    }

    /// The list that a new reminder goes to. A chosen list that is gone gives none, so that the
    /// reminder does not land in another one.
    static func target(among lists: [ReminderList], chosen id: String?) -> ReminderList? {
        lists.first { if let id { $0.id == id } else { $0.isDefault } }
    }
}

extension ReminderItem {
    /// Whether this still is what the user saw. The external identifier does not count, because a
    /// sync can set a new one.
    func isUnchanged(since seen: ReminderItem) -> Bool {
        id == seen.id && title == seen.title && listName == seen.listName && due == seen.due
            && isRecurring == seen.isRecurring
    }
}

extension CompletionChange {
    /// Whether the reminder still is as the user saw it and is not `completed` yet.
    func fits(_ current: ReminderItem, isCompleted: Bool) -> Bool {
        isCompleted != completed && current.isUnchanged(since: seen)
    }
}

extension ReminderDeletion {
    /// Whether the reminder still is as the user saw it.
    func fits(_ current: ReminderItem, isCompleted: Bool) -> Bool {
        isCompleted == completed && current.isUnchanged(since: seen)
    }
}

extension Due {
    /// Returns nil when the components do not form a date.
    init?(_ components: DateComponents, local: TimeZone) {
        let calendar = Calendar.gregorian(in: components.timeZone ?? local)
        // The JSON has whole seconds, and what comes back must be equal.
        var components = components
        components.nanosecond = nil
        guard components.year != nil, components.month != nil, components.day != nil,
            let date = calendar.date(from: components)
        else { return nil }
        if components.hour == nil {
            self = .date(CalendarDay(containing: date, in: calendar.timeZone))
        } else {
            self = .dateTime(at: date, timeZone: components.timeZone?.identifier)
        }
    }

    /// The calendar is always Gregorian: EventKit raises an Objective-C exception for any other,
    /// and Swift cannot catch it.
    func components(local: TimeZone) throws -> DateComponents {
        switch self {
        case .date(let day):
            return DateComponents(calendar: .gregorian, year: day.year, month: day.month, day: day.day)
        case .dateTime(let at, let identifier):
            let timeZone = try identifier.map(namedTimeZone)
            let calendar = Calendar.gregorian(in: timeZone ?? local)
            // Without the era, the year before 1 would silently become year 1.
            let year = calendar.dateComponents([.era, .year], from: at)
            guard year.era == 1, let number = year.year, number <= 9999 else {
                throw CalendarError(.invalidInput, "the due year must be from 1 to 9999")
            }
            var components = calendar.dateComponents(
                [.year, .month, .day, .hour, .minute, .second], from: at)
            components.calendar = calendar
            components.timeZone = timeZone
            return components
        }
    }
}
