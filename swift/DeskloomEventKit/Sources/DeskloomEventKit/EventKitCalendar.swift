import EventKit

/// Reads and writes through one long-lived event store. Calls block, so make them off the main
/// thread. No EventKit object leaves this class.
public final class EventKitCalendar: @unchecked Sendable {
    // `lock` guards the store and `staleKinds`.
    private let lock = NSLock()
    private let store = EKEventStore()
    /// Kinds that had no access when last checked. A store does not reliably show data that
    /// became available after it was created, so it is reset once when access appears.
    private var staleKinds: Set<AccessKind>

    /// Does not prompt.
    public init() {
        staleKinds = Set(AccessKind.allCases.filter { Self.status(of: $0) != .fullAccess })
    }

    public func access() -> Access {
        Access(events: Self.status(of: .events), reminders: Self.status(of: .reminders))
    }

    /// Blocks until the user answers the system prompt, if there is one.
    public func requestAccess(to kind: AccessKind) throws -> AccessStatus {
        // Not under `lock`: the answer can take minutes, and other calls must keep working.
        let error: (any Error)? = try waitForCallback { done in
            switch kind {
            case .events: store.requestFullAccessToEvents { _, error in done { error } }
            case .reminders: store.requestFullAccessToReminders { _, error in done { error } }
            }
        }
        let status = Self.status(of: kind)
        if let error, status == .notDetermined {
            throw error
        }
        return status
    }

    /// Events that overlap the range, with recurrences expanded, ordered by start.
    public func events(in range: EventRange) throws -> [CalendarEvent] {
        try range.validate()
        return try withStore(for: .events) { store in
            let predicate = store.predicateForEvents(withStart: range.start, end: range.end, calendars: nil)
            return store.events(matching: predicate)
                .sorted { $0.startDate < $1.startDate }
                .map { CalendarEvent($0, series: seriesTiming(of: $0, in: store), local: .current) }
        }
    }

    /// The occurrence that the user saw in a list, with its latest values.
    public func details(of seen: CalendarEvent) throws -> EventDetails {
        try withStore(for: .events) { try occurrence(seen, in: $0).details }
    }

    /// Never another occurrence or a similar event: if not exactly one is as `seen` says, it throws
    /// `conflict`.
    private func occurrence(
        _ seen: CalendarEvent, in store: EKEventStore
    ) throws -> (event: EKEvent, details: EventDetails) {
        let start = seen.time.start(local: .current)
        let predicate = store.predicateForEvents(
            withStart: start.addingTimeInterval(-86_400), end: start.addingTimeInterval(86_400), calendars: nil)
        let found = try store.events(matching: predicate)
            .filter { $0.eventIdentifier == seen.id }
            .map { event in
                let details = EventDetails(event, series: seriesTiming(of: event, in: store), local: .current)
                return (event: event, details: try JSON.written(details))
            }
            .filter { $0.details.event.isSameOccurrence(as: seen) }
        guard found.count == 1 else {
            throw CalendarError(.conflict, "the event changed or disappeared since it was read")
        }
        return found[0]
    }

    /// The calendars that take new events. There can be none.
    public func eventCalendars() throws -> [EventCalendar] {
        try withStore(for: .events) { eventCalendars(in: $0) }
    }

    private func eventCalendars(in store: EKEventStore) -> [EventCalendar] {
        let calendars = store.calendars(for: .event)
            .filter(\.takesEvents)
            .map {
                EventCalendar(
                    id: $0.calendarIdentifier, name: $0.title, account: $0.source?.title ?? "", isDefault: false)
            }
        return EventCalendar.arranged(calendars, defaultId: store.defaultCalendarForNewEvents?.calendarIdentifier)
    }

    public func addEvent(_ new: NewEvent) throws -> CalendarEvent {
        let valid = try new.validated(local: .current)
        return try withStore(for: .events) { store in
            let target = EventCalendar.target(among: eventCalendars(in: store), chosen: new.calendarId)
            guard let target, let calendar = store.calendar(withIdentifier: target.id)
            else {
                throw CalendarError(.noCalendar, "the calendar is gone, or no calendar takes events")
            }
            let event = EKEvent(eventStore: store)
            event.title = valid.title
            event.calendar = calendar
            event.isAllDay = valid.isAllDay
            event.startDate = valid.start
            event.endDate = valid.end
            event.timeZone = valid.timeZone
            event.location = new.location
            event.notes = new.notes
            event.url = valid.url
            do {
                try store.save(event, span: .thisEvent, commit: true)
            } catch {
                // Otherwise the next save could commit this change too.
                store.reset()
                throw error
            }
            return CalendarEvent(event, series: nil, local: .current)
        }
    }

    public func edit(_ edit: EventEdit) throws {
        let changes = edit.changes
        try edit.seen.check(edit.span)
        // An occurrence cannot leave the calendar of its series.
        guard changes.calendarId == nil || edit.span == .future || !edit.seen.event.isRecurring else {
            throw CalendarError(.invalidInput, "one occurrence cannot go into another calendar")
        }
        try change(edit.seen) { store, event in
            if let id = changes.calendarId {
                let target = EventCalendar.target(among: eventCalendars(in: store), chosen: id)
                guard let target, let calendar = store.calendar(withIdentifier: target.id) else {
                    throw CalendarError(.noCalendar, "the calendar is gone")
                }
                event.calendar = calendar
            }
            try changes.apply(to: event, span: edit.span, local: .current)
            try store.save(event, span: EKSpan(edit.span), commit: true)
        }
    }

    /// Nothing brings the event back.
    public func delete(_ deletion: EventDeletion) throws {
        try deletion.seen.check(deletion.span)
        try change(deletion.seen) { store, event in
            try store.remove(event, span: EKSpan(deletion.span), commit: true)
        }
    }

    /// Runs `body` with the occurrence, if it still is exactly as `seen` says and can be changed.
    private func change(_ seen: EventDetails, _ body: (EKEventStore, EKEvent) throws -> Void) throws {
        try withStore(for: .events) { store in
            // So that nothing is compared with values that the store read before.
            store.reset()
            let (event, current) = try occurrence(seen.event, in: store)
            try current.check(against: seen)
            do {
                try body(store, event)
            } catch {
                // Otherwise the next save could commit this change too.
                store.reset()
                throw error
            }
        }
    }

    public func incompleteReminders() throws -> [ReminderItem] {
        try withStore(for: .reminders) { store in
            let predicate = store.predicateForIncompleteReminders(
                withDueDateStarting: nil, ending: nil, calendars: nil)
            var request: Any?
            // The callback runs on a thread of EventKit's and never takes `lock`. It reads the
            // reminders inside `done`, so only while this thread waits here and holds `lock`.
            let items: [ReminderItem]? = try waitForCallback(
                timeout: .seconds(30),
                onTimeout: { request.map(store.cancelFetchRequest) }
            ) { done in
                request = store.fetchReminders(matching: predicate) { reminders in
                    done { reminders?.map { ReminderItem($0, local: .current) } }
                }
            }
            guard let items else {
                throw CalendarError(.eventKit, "EventKit returned no reminder list")
            }
            return items
        }
    }

    /// The lists that take new reminders. There can be none.
    public func reminderLists() throws -> [ReminderList] {
        try withStore(for: .reminders) { reminderLists(in: $0) }
    }

    private func reminderLists(in store: EKEventStore) -> [ReminderList] {
        let lists = store.calendars(for: .reminder).filter(\.allowsContentModifications).map {
            ReminderList(
                id: $0.calendarIdentifier, name: $0.title, account: $0.source?.title ?? "", isDefault: false)
        }
        return ReminderList.arranged(
            lists, defaultId: store.defaultCalendarForNewReminders()?.calendarIdentifier)
    }

    public func add(_ new: NewReminder) throws -> ReminderItem {
        let (title, due) = try new.validated(local: .current)
        return try withStore(for: .reminders) { store in
            let target = ReminderList.target(among: reminderLists(in: store), chosen: new.listId)
            guard let target, let list = store.calendar(withIdentifier: target.id)
            else {
                throw CalendarError(.noReminderList, "the list is gone, or no list takes reminders")
            }
            let reminder = EKReminder(eventStore: store)
            reminder.title = title
            reminder.calendar = list
            if let due {
                #if os(iOS)
                    // iOS refuses a due date without a start date (EKErrorNoStartDate).
                    reminder.startDateComponents = due
                #endif
                reminder.dueDateComponents = due
            }
            if let repeats = new.repeats {
                reminder.addRecurrenceRule(EKRecurrenceRule(repeats))
            }
            try save(reminder, in: store)
            return ReminderItem(reminder, local: .current)
        }
    }

    public func apply(_ change: CompletionChange) throws {
        try withStore(for: .reminders) { store in
            let reminder = try reminder(change.seen.id, in: store, if: change.fits)
            reminder.isCompleted = change.completed
            try save(reminder, in: store)
        }
    }

    /// Deletes a recurring reminder with all its later occurrences.
    public func delete(_ deletion: ReminderDeletion) throws {
        try withStore(for: .reminders) { store in
            let reminder = try reminder(deletion.seen.id, in: store, if: deletion.fits)
            do {
                try store.remove(reminder, commit: true)
            } catch {
                // Otherwise the next save could commit this deletion too.
                store.reset()
                throw error
            }
        }
    }

    /// The reminder with its latest values, if it `fits` what the user saw.
    private func reminder(
        _ id: String, in store: EKEventStore, if fits: (ReminderItem, Bool) -> Bool
    ) throws -> EKReminder {
        // `refresh` is false if the reminder was deleted.
        guard let reminder = store.calendarItem(withIdentifier: id) as? EKReminder, reminder.refresh(),
            fits(ReminderItem(reminder, local: .current), reminder.isCompleted)
        else {
            throw CalendarError(.conflict, "the reminder changed or disappeared since it was read")
        }
        return reminder
    }

    private func save(_ reminder: EKReminder, in store: EKEventStore) throws {
        do {
            try store.save(reminder, commit: true)
        } catch {
            // Otherwise the next save could commit this change too.
            store.reset()
            throw error
        }
    }

    /// Calls `handler` when the store changes, on whichever thread EventKit uses.
    public func observeChanges(_ handler: @escaping @Sendable () -> Void) {
        NotificationCenter.default.addObserver(
            forName: .EKEventStoreChanged, object: store, queue: nil
        ) { _ in handler() }
    }

    private func withStore<Value>(for kind: AccessKind, _ body: (EKEventStore) throws -> Value) throws -> Value {
        try lock.withLock {
            guard Self.status(of: kind) == .fullAccess else {
                staleKinds.insert(kind)
                throw CalendarError(.notAuthorized, "no full access to \(kind.rawValue)")
            }
            if staleKinds.remove(kind) != nil {
                store.reset()
            }
            return try body(store)
        }
    }

    /// The timing of the series that a detached occurrence comes from, if EventKit still has an
    /// unchanged occurrence to read it from.
    private func seriesTiming(of event: EKEvent, in store: EKEventStore) -> Timing? {
        guard event.isDetached, let identifier = event.calendarItemExternalIdentifier else { return nil }
        // The same event can also be in other calendars.
        return store.calendarItems(withExternalIdentifier: identifier).lazy
            .compactMap { $0 as? EKEvent }
            .first {
                !$0.isDetached
                    && $0.calendar?.calendarIdentifier == event.calendar?.calendarIdentifier
            }
            .map(Timing.init)
    }

    private static func status(of kind: AccessKind) -> AccessStatus {
        switch EKEventStore.authorizationStatus(for: kind == .events ? .event : .reminder) {
        case .notDetermined: .notDetermined
        case .restricted: .restricted
        case .denied: .denied
        case .writeOnly: .writeOnly
        case .fullAccess: .fullAccess
        @unknown default: .denied
        }
    }
}

extension EKRecurrenceRule {
    /// Every day, week, month or year, without an end.
    convenience init(_ repeats: Repeat) {
        let frequency: EKRecurrenceFrequency =
            switch repeats {
            case .daily: .daily
            case .weekly: .weekly
            case .monthly: .monthly
            case .yearly: .yearly
            }
        self.init(recurrenceWith: frequency, interval: 1, end: nil)
    }
}

extension EKSpan {
    init(_ span: EventSpan) {
        self =
            switch span {
            case .this: .thisEvent
            case .future: .futureEvents
            }
    }
}

extension EKCalendar {
    /// Whether events can be added and changed in it.
    var takesEvents: Bool {
        EventCalendar.takesEvents(
            allowsChanges: allowsContentModifications, isSubscribed: isSubscribed, type: type)
    }
}

extension Timing {
    init(_ event: EKEvent) {
        self.init(isAllDay: event.isAllDay, timeZone: event.timeZone)
    }
}

extension CalendarEvent {
    init(_ event: EKEvent, series: Timing?, local: TimeZone) {
        // Nil only for an event that was never saved.
        id = event.eventIdentifier ?? ""
        externalId = event.calendarItemExternalIdentifier
        title = event.title ?? ""
        calendarName = event.calendar?.title ?? ""
        time = EventTime(
            start: event.startDate, end: event.endDate, isAllDay: event.isAllDay,
            timeZone: event.timeZone, local: local)
        occurrenceDate = Moment(
            occurrence: event.occurrenceDate ?? event.startDate, of: Timing(event),
            isDetached: event.isDetached, series: series, local: local)
        isDetached = event.isDetached
        // A detached occurrence has no rules of its own but still belongs to a series.
        isRecurring = event.hasRecurrenceRules || event.isDetached
        url = event.url?.absoluteString
    }
}

extension EventDetails {
    init(_ event: EKEvent, series: Timing?, local: TimeZone) {
        self.event = CalendarEvent(event, series: series, local: local)
        calendarId = event.calendar?.calendarIdentifier ?? ""
        location = event.location
        notes = event.notes
        link = event.url?.absoluteString
        recurrence = Recurrence(event.recurrenceRules ?? [], local: local)
        // EventKit gives them in any order.
        alerts = (event.alarms ?? []).map(Alert.init).sorted()
        readOnly = ReadOnly(
            calendarTakesEvents: event.calendar?.takesEvents ?? false, hasAttendees: event.hasAttendees)
    }
}

extension Recurrence {
    /// Nil without a rule.
    init?(_ rules: [EKRecurrenceRule], local: TimeZone) {
        guard let rule = rules.first else { return nil }
        var hasMore =
            rules.count > 1 || rule.daysOfTheYear?.isEmpty == false || rule.weeksOfTheYear?.isEmpty == false
            || rule.setPositions?.isEmpty == false
        switch rule.frequency {
        case .daily: every = .daily
        case .weekly: every = .weekly
        case .monthly: every = .monthly
        case .yearly: every = .yearly
        @unknown default:
            every = .daily
            hasMore = true
        }
        self.hasMore = hasMore
        interval = rule.interval
        weekdays = (rule.daysOfTheWeek ?? []).map {
            Weekday(weekday: $0.dayOfTheWeek.rawValue - 1, week: $0.weekNumber)
        }.sorted { ($0.week, $0.weekday) < ($1.week, $1.weekday) }
        monthDays = (rule.daysOfTheMonth ?? []).map(\.intValue).sorted()
        months = (rule.monthsOfTheYear ?? []).map(\.intValue).sorted()
        until = rule.recurrenceEnd?.endDate.map { CalendarDay(containing: $0, in: local) }
        count = rule.recurrenceEnd.flatMap { $0.occurrenceCount > 0 ? $0.occurrenceCount : nil }
    }
}

extension Alert {
    init(_ alarm: EKAlarm) {
        if let date = alarm.absoluteDate {
            self = .at(date)
        } else if alarm.structuredLocation != nil, alarm.proximity != .none {
            self = .place
        } else {
            self = .offset(seconds: Int(alarm.relativeOffset))
        }
    }
}

extension ReminderItem {
    init(_ reminder: EKReminder, local: TimeZone) {
        id = reminder.calendarItemIdentifier
        externalId = reminder.calendarItemExternalIdentifier
        title = reminder.title ?? ""
        listName = reminder.calendar?.title ?? ""
        due = reminder.dueDateComponents.flatMap { Due($0, local: local) }
        isRecurring = reminder.hasRecurrenceRules
    }
}
