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
            if span == .future {
                try fitRule(
                    of: event, toStart: valid.start, isAllDay: valid.isAllDay, timeZone: valid.timeZone, local: local)
            }
            event.isAllDay = valid.isAllDay
            event.startDate = valid.start
            event.endDate = valid.end
            event.timeZone = valid.timeZone
        }
        if let location { event.location = location.isEmpty ? nil : location }
        if let notes { event.notes = notes.isEmpty ? nil : notes }
    }

    /// Lets the rule follow a series to its new time, which the event does not have yet.
    private func fitRule(
        of event: EKEvent, toStart start: Date, isAllDay: Bool, timeZone: TimeZone?, local: TimeZone
    ) throws {
        let rules = event.recurrenceRules ?? []
        guard let recurrence = Recurrence(rules, local: local), var rule = rules.first else { return }
        // A rule names its days in the time zone of the event, and an all-day event is where the user is.
        let oldZone = event.isAllDay ? local : event.timeZone ?? local
        let newZone = isAllDay ? local : timeZone ?? local
        let isSameDay = CalendarDay(containing: event.startDate, in: oldZone) == CalendarDay(containing: start, in: newZone)
        if !isSameDay && recurrence.namesDays {
            // If the days say no more than the start, as Tuesday for an event on a Tuesday, the rule means
            // the same without them. Any others would not move along. A new rule would begin to count again.
            guard recurrence.namesOnlyStart(event.startDate, in: .gregorian(in: oldZone)), recurrence.count == nil
            else {
                throw CalendarError(.seriesDays, "the rule names days other than that of its start")
            }
            rule = EKRecurrenceRule(recurrenceWith: rule.frequency, interval: rule.interval, end: rule.recurrenceEnd)
            event.recurrenceRules = [rule]
        }
        if rules.count == 1, let end = rule.recurrenceEnd?.endDate {
            // Another app can end a series with the start of its last occurrence, which can be later now.
            let newEnd = event.lastDay(before: end, local: local).lastStart(isAllDay: isAllDay, in: local)
            guard newEnd >= start else {
                throw CalendarError(.invalidInput, "the series would end before it starts")
            }
            rule.recurrenceEnd = EKRecurrenceEnd(end: newEnd)
            event.recurrenceRules = [rule]
        }
    }
}

extension EKEvent {
    /// The last day here on which an occurrence at the time of this one starts by `end`.
    fileprivate func lastDay(before end: Date, local: TimeZone) -> CalendarDay {
        let calendar = Calendar.gregorian(in: local)
        let clock = { calendar.dateComponents([.hour, .minute, .second], from: $0) }
        let (start, last) = (clock(startDate), clock(end))
        let isEarly = (last.hour!, last.minute!, last.second!) < (start.hour!, start.minute!, start.second!)
        let day = CalendarDay(containing: end, in: local)
        return isEarly ? CalendarDay(containing: day.midnight(after: -1, in: local), in: local) : day
    }
}

extension CalendarDay {
    /// A moment that lets a series still take place on this day, but not on the next one.
    func lastStart(isAllDay: Bool, in local: TimeZone) -> Date {
        // An all-day series can be saved with its last day in UTC, and noon is on the same day there in
        // nearly every time zone.
        isAllDay ? noon(in: local) : midnight(after: 1, in: local).addingTimeInterval(-1)
    }
}

extension Recurrence {
    var namesDays: Bool { hasMore || !weekdays.isEmpty || !monthDays.isEmpty || !months.isEmpty }

    /// Whether the rule would mean the same without its days for an event with this start.
    func namesOnlyStart(_ start: Date, in calendar: Calendar) -> Bool {
        let parts = calendar.dateComponents([.month, .day, .weekday], from: start)
        let sameWeekday = [Weekday(weekday: parts.weekday! - 1, week: 0)]
        let isSameDay = monthDays.isEmpty || monthDays == [parts.day!]
        if hasMore { return false }
        return switch every {
        case .daily: !namesDays
        case .weekly: monthDays.isEmpty && months.isEmpty && (weekdays.isEmpty || weekdays == sameWeekday)
        case .monthly: weekdays.isEmpty && months.isEmpty && isSameDay
        case .yearly: weekdays.isEmpty && (months.isEmpty || months == [parts.month!]) && isSameDay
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
