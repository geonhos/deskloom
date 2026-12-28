import DeskloomEventKit
import Foundation
import SwiftRs

// The C functions that crates/deskloom-eventkit calls. JSON strings in, JSON strings out.

private let calendar = EventKitCalendar()

@_cdecl("deskloom_access")
public func access() -> SRString {
    reply { calendar.access() }
}

@_cdecl("deskloom_request_access")
public func requestAccess(kind: SRString) -> SRString {
    reply { try calendar.requestAccess(to: JSON.decode(kind.toString())) }
}

@_cdecl("deskloom_events")
public func events(range: SRString) -> SRString {
    reply { try calendar.events(in: JSON.decode(range.toString())) }
}

@_cdecl("deskloom_event_details")
public func eventDetails(seen: SRString) -> SRString {
    reply { try calendar.details(of: JSON.decode(seen.toString())) }
}

@_cdecl("deskloom_first_weekday")
public func firstWeekday() -> SRString {
    reply { Calendar.current.firstWeekday - 1 }
}

@_cdecl("deskloom_event_calendars")
public func eventCalendars() -> SRString {
    reply { try calendar.eventCalendars() }
}

@_cdecl("deskloom_add_event")
public func addEvent(event: SRString) -> SRString {
    reply { try calendar.addEvent(JSON.decode(event.toString())) }
}

@_cdecl("deskloom_edit_event")
public func editEvent(edit: SRString) -> SRString {
    reply { () throws -> Bool? in
        try calendar.edit(JSON.decode(edit.toString()))
        return nil
    }
}

@_cdecl("deskloom_delete_event")
public func deleteEvent(deletion: SRString) -> SRString {
    reply { () throws -> Bool? in
        let deletion: EventDeletion = try JSON.decode(deletion.toString())
        try calendar.delete(deletion)
        return nil
    }
}

@_cdecl("deskloom_incomplete_reminders")
public func incompleteReminders() -> SRString {
    reply { try calendar.incompleteReminders() }
}

@_cdecl("deskloom_reminder_lists")
public func reminderLists() -> SRString {
    reply { try calendar.reminderLists() }
}

@_cdecl("deskloom_add_reminder")
public func addReminder(reminder: SRString) -> SRString {
    reply { try calendar.add(JSON.decode(reminder.toString())) }
}

@_cdecl("deskloom_set_reminder_completed")
public func setReminderCompleted(change: SRString) -> SRString {
    reply { () throws -> Bool? in
        try calendar.apply(JSON.decode(change.toString()))
        return nil
    }
}

@_cdecl("deskloom_delete_reminder")
public func deleteReminder(deletion: SRString) -> SRString {
    reply { () throws -> Bool? in
        let deletion: ReminderDeletion = try JSON.decode(deletion.toString())
        try calendar.delete(deletion)
        return nil
    }
}

@_cdecl("deskloom_observe_changes")
public func observeChanges(callback: @escaping @convention(c) @Sendable () -> Void) {
    calendar.observeChanges { callback() }
}

private func reply(_ body: () throws -> some Encodable) -> SRString {
    SRString(JSON.reply(body))
}
