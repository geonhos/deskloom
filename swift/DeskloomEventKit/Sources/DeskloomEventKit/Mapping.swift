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
        let noon = calendar.date(from: DateComponents(year: year, month: month, day: day, hour: 12))!
        return calendar.startOfDay(for: calendar.date(byAdding: .day, value: days, to: noon)!)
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
        let title = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !title.isEmpty else {
            throw CalendarError(.invalidInput, "the title must not be empty")
        }
        var link: URL?
        if let url {
            guard let parsed = URL(string: url), ["http", "https"].contains(parsed.scheme?.lowercased()),
                parsed.host()?.isEmpty == false
            else {
                throw CalendarError(.invalidInput, "not a web address: \(url)")
            }
            link = parsed
        }
        switch time {
        case .timed(let start, let end, let identifier):
            guard end > start else {
                throw CalendarError(.invalidInput, "the event must end after it starts")
            }
            return (title, start, end, false, try identifier.map(namedTimeZone), link)
        case .allDay(let firstDay, let lastDay):
            let start = firstDay.midnight(after: 0, in: local)
            let end = lastDay.midnight(after: 1, in: local).addingTimeInterval(-1)
            guard end > start else {
                throw CalendarError(.invalidInput, "the last day must not be before the first")
            }
            return (title, start, end, true, nil, link)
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
