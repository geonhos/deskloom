//! An in-memory [`CalendarProvider`] for tests.

use std::sync::Mutex;

use chrono::{DateTime, Days, NaiveDate, NaiveTime, Utc};

use crate::calendar::{
    Access, AccessKind, AccessStatus, CalendarError, CalendarProvider, ErrorCode, Event,
    EventRange, EventTime, NewReminder, Reminder,
};

/// Grants access when asked for the first time. Reads all-day dates as UTC days.
pub struct FakeCalendar {
    events: Vec<Event>,
    access: Mutex<Access>,
    /// Each with whether it is completed.
    reminders: Mutex<Vec<(Reminder, bool)>>,
}

impl FakeCalendar {
    pub fn new(access: Access, events: Vec<Event>) -> Self {
        Self {
            events,
            access: Mutex::new(access),
            reminders: Mutex::default(),
        }
    }

    /// Replaces all reminders, as another app could.
    pub fn set_reminders(&self, reminders: Vec<(Reminder, bool)>) {
        *self.reminders.lock().unwrap() = reminders;
    }

    fn require(&self, kind: AccessKind) -> Result<(), CalendarError> {
        let access = self.access()?;
        let status = match kind {
            AccessKind::Events => access.events,
            AccessKind::Reminders => access.reminders,
        };
        if status == AccessStatus::FullAccess {
            Ok(())
        } else {
            Err(CalendarError::new(ErrorCode::NotAuthorized, "no access"))
        }
    }
}

impl CalendarProvider for FakeCalendar {
    fn access(&self) -> Result<Access, CalendarError> {
        Ok(*self.access.lock().unwrap())
    }

    fn request_access(&self, kind: AccessKind) -> Result<AccessStatus, CalendarError> {
        let mut access = self.access.lock().unwrap();
        let status = match kind {
            AccessKind::Events => &mut access.events,
            AccessKind::Reminders => &mut access.reminders,
        };
        if *status == AccessStatus::NotDetermined {
            *status = AccessStatus::FullAccess;
        }
        Ok(*status)
    }

    fn events(&self, range: &EventRange) -> Result<Vec<Event>, CalendarError> {
        self.require(AccessKind::Events)?;
        let mut events: Vec<_> = self
            .events
            .iter()
            .filter(|event| {
                let (start, end) = span(&event.time);
                start < range.end() && end > range.start()
            })
            .cloned()
            .collect();
        events.sort_by_key(|event| span(&event.time).0);
        Ok(events)
    }

    fn incomplete_reminders(&self) -> Result<Vec<Reminder>, CalendarError> {
        self.require(AccessKind::Reminders)?;
        let reminders = self.reminders.lock().unwrap();
        let incomplete = reminders.iter().filter(|(_, completed)| !completed);
        Ok(incomplete.map(|(reminder, _)| reminder.clone()).collect())
    }

    fn add_reminder(&self, new: &NewReminder) -> Result<Reminder, CalendarError> {
        self.require(AccessKind::Reminders)?;
        let mut reminders = self.reminders.lock().unwrap();
        let id = format!("fake-{}", reminders.len() + 1);
        let reminder = Reminder {
            id: id.clone(),
            external_id: Some(id),
            title: new.title().to_owned(),
            list_name: "미리 알림".to_owned(),
            due: new.due().cloned(),
            is_recurring: false,
        };
        reminders.push((reminder.clone(), false));
        Ok(reminder)
    }

    /// Does not make a next occurrence.
    fn set_reminder_completed(
        &self,
        seen: &Reminder,
        completed: bool,
    ) -> Result<(), CalendarError> {
        self.require(AccessKind::Reminders)?;
        let mut reminders = self.reminders.lock().unwrap();
        let found = reminders
            .iter_mut()
            .find(|(reminder, is_completed)| reminder == seen && *is_completed != completed);
        let Some((_, is_completed)) = found else {
            return Err(CalendarError::new(ErrorCode::Conflict, "changed or gone"));
        };
        *is_completed = completed;
        Ok(())
    }
}

fn span(time: &EventTime) -> (DateTime<Utc>, DateTime<Utc>) {
    let midnight = |day: NaiveDate| day.and_time(NaiveTime::MIN).and_utc();
    match time {
        EventTime::Timed { start, end, .. } => (*start, *end),
        EventTime::AllDay {
            first_day,
            last_day,
        } => (midnight(*first_day), midnight(*last_day + Days::new(1))),
    }
}
