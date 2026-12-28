import Foundation

public enum AccessKind: String, Codable, CaseIterable, Sendable {
    case events, reminders
}

public enum AccessStatus: String, Codable, Sendable {
    case notDetermined, restricted, denied, writeOnly, fullAccess
}

public struct Access: Encodable, Sendable {
    public let events: AccessStatus
    public let reminders: AccessStatus
}

public struct EventRange: Decodable, Sendable {
    public let start: Date
    public let end: Date

    public init(start: Date, end: Date) {
        self.start = start
        self.end = end
    }
}

public struct CalendarEvent: Codable, Equatable, Sendable {
    /// Tells copies in two calendars apart, but occurrences of a recurring event share it. Only for
    /// this device.
    public let id: String
    /// Shared by all occurrences of a recurring event. Together with `occurrenceDate` it
    /// identifies one occurrence. `OccurrenceId` in crates/deskloom-core lists the limits.
    public let externalId: String?
    public let title: String
    public let calendarName: String
    public let time: EventTime
    public let occurrenceDate: Moment
    public let isDetached: Bool
    public let isRecurring: Bool
    /// The web page that the event links to, or any other address.
    public let url: String?
}

/// What the user sees of one occurrence when it is opened.
public struct EventDetails: Codable, Equatable, Sendable {
    public let event: CalendarEvent
    public let calendarId: String
    public let location: String?
    public let notes: String?
    /// Any address, not only that of a web page.
    public let link: String?
    /// Nil also for a detached occurrence, which has no rule of its own.
    public let recurrence: Recurrence?
    public let alerts: [Alert]
    /// Nil if it can be changed here.
    public let readOnly: ReadOnly?
}

/// Why an event cannot be changed.
public enum ReadOnly: String, Codable, Sendable {
    /// Its calendar takes no changes, as that of the birthdays.
    case calendar
    /// It has attendees, and a change can send them messages.
    case attendees
}

/// How much of a series a change is for.
public enum EventSpan: String, Decodable, Sendable {
    /// Only the occurrence that was seen. Also for an event that does not recur.
    case this
    /// That occurrence and all later ones.
    case future
}

/// What to change of an event. Nil leaves a part as it is, and an empty text takes it away.
public struct EventChanges: Decodable, Sendable {
    public let title: String?
    public let time: EventTime?
    public let calendarId: String?
    public let location: String?
    public let notes: String?
    public let repeats: SetTo<Repeats>?
    /// As in `NewEvent`. It takes the place of all alerts.
    public let alert: SetTo<Int>?

    public init(
        title: String? = nil, time: EventTime? = nil, calendarId: String? = nil, location: String? = nil,
        notes: String? = nil, repeats: SetTo<Repeats>? = nil, alert: SetTo<Int>? = nil
    ) {
        self.title = title
        self.time = time
        self.calendarId = calendarId
        self.location = location
        self.notes = notes
        self.repeats = repeats
        self.alert = alert
    }
}

/// A new value. Nil in it is none, which is not the same as no change.
public struct SetTo<Value: Decodable & Sendable>: Decodable, Sendable {
    public let to: Value?
}

/// Repeats from the start of an event on, once in each period.
public struct Repeats: Decodable, Sendable {
    public let every: Repeat
    /// The last day on which it can take place.
    public let until: CalendarDay?
}

/// Asks to change an event if it still is as the user saw it.
public struct EventEdit: Decodable, Sendable {
    public let seen: EventDetails
    public let span: EventSpan
    public let changes: EventChanges
}

/// Asks to delete an event if it still is as the user saw it.
public struct EventDeletion: Decodable, Sendable {
    public let seen: EventDetails
    public let span: EventSpan
}

/// How a series repeats. Lists that are empty limit nothing.
public struct Recurrence: Codable, Equatable, Sendable {
    public struct Weekday: Codable, Equatable, Sendable {
        /// 0 is Sunday.
        public let weekday: Int
        /// 1 is the first one in the month or the year, -1 the last one, and 0 every one.
        public let week: Int
    }

    public let every: Repeat
    /// 2 is every other time.
    public let interval: Int
    public let weekdays: [Weekday]
    /// Negative ones count from the end of the month.
    public let monthDays: [Int]
    public let months: [Int]
    /// Whether the rule has parts that are not here.
    public let hasMore: Bool
    /// The last day on which it can take place.
    public let until: CalendarDay?
    /// How often it takes place in all.
    public let count: Int?
}

public enum Alert: Equatable, Sendable {
    /// Seconds after the start, so before it if negative. An all-day event starts at midnight.
    case offset(seconds: Int)
    case at(Date)
    /// On arriving at or leaving a place.
    case place
}

public enum EventTime: Equatable, Sendable {
    case timed(start: Date, end: Date, timeZone: TimeZoneName?)
    /// `lastDay` is part of the event.
    case allDay(firstDay: CalendarDay, lastDay: CalendarDay)
}

/// The name of a time zone, exactly as EventKit gives it. Nil in its place means floating: the same
/// clock time everywhere.
///
/// Loaded data usually has an IANA name (`Asia/Seoul`), but can have a fixed offset (`GMT+0900`) or
/// another name. `NewReminder` accepts only the IANA names `Area/Location`, `UTC` and `GMT`.
public typealias TimeZoneName = String

/// The original place of an occurrence, in the form that does not depend on the device's time zone.
public enum Moment: Equatable, Sendable {
    /// For a series with a time zone.
    case instant(Date)
    /// For a floating series: the clock time, written as `YYYY-MM-DDTHH:MM:SS`.
    case floating(String)
    /// For an all-day series.
    case day(CalendarDay)
}

public struct ReminderItem: Codable, Sendable {
    /// Unique on this device, but a full sync can replace it.
    public let id: String
    public let externalId: String?
    public let title: String
    public let listName: String
    public let due: Due?
    public let isRecurring: Bool
}

/// Asks to complete a reminder, or to make it incomplete again, if it still is as the user saw it.
public struct CompletionChange: Decodable, Sendable {
    public let seen: ReminderItem
    public let completed: Bool
}

/// Asks to delete a reminder if it still is as the user saw it.
public struct ReminderDeletion: Decodable, Sendable {
    public let seen: ReminderItem
    /// Whether the user saw it as completed.
    public let completed: Bool
}

/// A list that takes new reminders.
public struct ReminderList: Encodable, Equatable, Sendable {
    public let id: String
    public let name: String
    /// The account it is in, because two accounts can have lists of the same name.
    public let account: String
    /// Whether new reminders go here when the user chose no list.
    public var isDefault: Bool
}

/// A calendar that takes new events. It is chosen and ordered like a reminder list.
public typealias EventCalendar = ReminderList

public struct NewEvent: Decodable, Sendable {
    public let title: String
    /// For an all-day event only the days count.
    public let time: EventTime
    /// The calendar the user chose, if any.
    public let calendarId: String?
    public let location: String?
    public let notes: String?
    /// A web address.
    public let url: String?
    public let repeats: Repeats?
    /// Seconds after the start, so before it if negative. An all-day event starts at midnight.
    public let alert: Int?

    public init(
        title: String, time: EventTime, calendarId: String? = nil, location: String? = nil, notes: String? = nil,
        url: String? = nil, repeats: Repeats? = nil, alert: Int? = nil
    ) {
        self.title = title
        self.time = time
        self.calendarId = calendarId
        self.location = location
        self.notes = notes
        self.url = url
        self.repeats = repeats
        self.alert = alert
    }
}

public enum Repeat: String, Codable, CaseIterable, Sendable {
    case daily, weekly, monthly, yearly
}

public struct NewReminder: Decodable, Sendable {
    public let title: String
    public let due: Due?
    /// The list the user chose, if any.
    public let listId: String?
    /// How often it comes back. Needs a due date.
    public let repeats: Repeat?

    public init(title: String, due: Due?, listId: String? = nil, repeats: Repeat? = nil) {
        self.title = title
        self.due = due
        self.listId = listId
        self.repeats = repeats
    }
}

public enum Due: Equatable, Sendable {
    case date(CalendarDay)
    case dateTime(at: Date, timeZone: TimeZoneName?)
}

/// A Gregorian date without a time or a time zone, written as `YYYY-MM-DD`.
public struct CalendarDay: Hashable, Sendable {
    public let year: Int
    public let month: Int
    public let day: Int

    /// Returns nil for text in another format and for dates that do not exist.
    public init?(_ text: String) {
        guard let match = text.wholeMatch(of: /([0-9]{4})-([0-9]{2})-([0-9]{2})/),
            let year = Int(match.1), let month = Int(match.2), let day = Int(match.3),
            year > 0,
            DateComponents(calendar: .gregorian, year: year, month: month, day: day).isValidDate
        else { return nil }
        (self.year, self.month, self.day) = (year, month, day)
    }

    init(containing date: Date, in timeZone: TimeZone) {
        let parts = Calendar.gregorian(in: timeZone).dateComponents([.year, .month, .day], from: date)
        (year, month, day) = (parts.year!, parts.month!, parts.day!)
    }
}

public struct CalendarError: Error, Codable, Equatable, Sendable {
    public enum Code: String, Codable, Sendable {
        case invalidRange, rangeTooLong, invalidInput, notAuthorized, noReminderList, noCalendar, conflict, readOnly, seriesDays
        case attendees
        case timedOut
        case eventKit, `internal`
    }

    public let code: Code
    public let message: String

    public init(_ code: Code, _ message: String) {
        self.code = code
        self.message = message
    }
}

extension Calendar {
    static let gregorian = Calendar(identifier: .gregorian)

    static func gregorian(in timeZone: TimeZone) -> Calendar {
        var calendar = Calendar.gregorian
        calendar.timeZone = timeZone
        return calendar
    }
}
