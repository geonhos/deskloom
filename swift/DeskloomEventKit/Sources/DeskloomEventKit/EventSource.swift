import Foundation

/// The calls to a store that are needed to find, change and delete an event. What is done with them,
/// and in which order, is here, so that it can be tested without a calendar.
protocol EventSource {
    associatedtype Item

    /// Forgets what was read, and what was changed but not saved.
    func reset()
    /// The occurrences that overlap the range, which must not be longer than four years. Without a
    /// calendar, those of all calendars.
    func items(from start: Date, to end: Date, calendarId: String?) -> [Item]
    func place(of item: Item) -> SeriesPlace
    func details(of item: Item) -> EventDetails
    /// Changes the item and saves nothing.
    func apply(_ changes: EventChanges, span: EventSpan, to item: Item) throws
    func save(_ item: Item, span: EventSpan) throws
    func remove(_ item: Item, span: EventSpan) throws
}

/// Where an occurrence belongs, and whether a change of it can reach other people.
struct SeriesPlace {
    let id: String
    /// Shared by all occurrences of a series, also by those that were changed on their own.
    let externalId: String?
    let calendarId: String
    /// Where the series originally placed it.
    let original: Date
    let start: Date
    /// When the series ends, if its rule has a date for that.
    let seriesEnd: Date?
    let hasAttendees: Bool
}

extension SeriesPlace {
    /// The identifier of a changed occurrence is that of its series with an addition after a slash. That
    /// is not documented, but if an identifier has a slash elsewhere, the worst is a needless refusal.
    private var seriesId: Substring { id.prefix { $0 != "/" } }

    func isInSeries(of other: SeriesPlace) -> Bool {
        calendarId == other.calendarId && (externalId == other.externalId || seriesId == other.seriesId)
    }
}

extension EventSource {
    /// Never another occurrence or a similar event: if not exactly one is as `seen` says, it throws
    /// `conflict`.
    func occurrence(_ seen: CalendarEvent) throws -> (item: Item, details: EventDetails) {
        let start = seen.time.start(local: .current)
        let day: TimeInterval = 86_400
        let found = try items(from: start - day, to: start + day, calendarId: nil)
            .filter { place(of: $0).id == seen.id }
            .map { (item: $0, details: try JSON.written(details(of: $0))) }
            .filter { $0.details.event.isSameOccurrence(as: seen) }
        guard found.count == 1 else {
            throw CalendarError(.conflict, "the event changed or disappeared since it was read")
        }
        return found[0]
    }

    func edit(_ edit: EventEdit) throws {
        try edit.seen.check(edit.span)
        // An occurrence cannot leave the calendar or the rule of its series.
        let isForOne = edit.changes.calendarId == nil && edit.changes.repeats == nil
        guard isForOne || edit.span == .future || !edit.seen.event.isRecurring else {
            throw CalendarError(.invalidInput, "one occurrence cannot have a calendar or repeats of its own")
        }
        try change(edit.seen, span: edit.span) { item in
            try apply(edit.changes, span: edit.span, to: item)
            // A rule is for the later occurrences too, also if there were none before.
            try save(item, span: edit.changes.repeats == nil ? edit.span : .future)
        }
    }

    /// Nothing brings the event back.
    func delete(_ deletion: EventDeletion) throws {
        try deletion.seen.check(deletion.span)
        try change(deletion.seen, span: deletion.span) { try remove($0, span: deletion.span) }
    }

    /// Throws `attendees` if an occurrence that `future` reaches has some, or if that cannot be known. An
    /// endless series is searched for twelve years.
    private func checkLaterAttendees(of item: Item) throws {
        let first = place(of: item)
        let calendar = Calendar.gregorian(in: .gmt)
        func years(_ count: Int, after date: Date) -> Date { calendar.date(byAdding: .year, value: count, to: date)! }

        // One that was changed on its own can also have been moved to before this one, or to after the end.
        var limit = years(12, after: first.start)
        if let end = first.seriesEnd { limit = min(limit, years(1, after: end)) }
        var start = years(-1, after: first.start)
        var hasFoundFirst = false
        while start < limit {
            let end = min(years(4, after: start), limit)
            for place in items(from: start, to: end, calendarId: first.calendarId).map(place(of:))
            where place.isInSeries(of: first) {
                if place.start == first.start { hasFoundFirst = true }
                let isLater = place.original >= first.original || place.start >= first.start
                if isLater && place.hasAttendees {
                    throw CalendarError(.attendees, "a later occurrence has attendees")
                }
            }
            start = end
        }
        // Otherwise the search does not find what belongs to the series.
        guard first.externalId?.isEmpty == false, hasFoundFirst else {
            throw CalendarError(.attendees, "whether a later occurrence has attendees is not known")
        }
    }

    /// Runs `body` with the occurrence, if it still is exactly as `seen` says and can be changed.
    private func change(_ seen: EventDetails, span: EventSpan, _ body: (Item) throws -> Void) throws {
        // So that nothing is compared with values that the store read before.
        reset()
        let (item, current) = try occurrence(seen.event)
        try current.check(against: seen)
        if span == .future { try checkLaterAttendees(of: item) }
        do {
            try body(item)
        } catch {
            // Otherwise the next save could commit this change too.
            reset()
            throw error
        }
    }
}
