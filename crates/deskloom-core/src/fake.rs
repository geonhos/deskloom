//! An in-memory [`CalendarProvider`] for tests.

use std::sync::Mutex;

use chrono::{DateTime, Days, NaiveDate, NaiveTime, Utc};

use crate::calendar::{
    Access, AccessKind, AccessStatus, Alert, CalendarError, CalendarProvider, ErrorCode, Event,
    EventCalendar, EventDeletion, EventDetails, EventEdit, EventRange, EventSpan, EventTime,
    Moment, NewEvent, NewReminder, ReadOnly, Recurrence, Reminder, ReminderList, Repeats, SetTo,
};

/// What another app or a failure does at a certain moment.
type Hook = Box<dyn FnOnce() -> Result<(), CalendarError> + Send>;

/// Grants access when asked for the first time. Reads all-day dates as UTC days.
pub struct FakeCalendar {
    events: Mutex<Vec<EventDetails>>,
    access: Mutex<Access>,
    /// Each with whether it is completed.
    reminders: Mutex<Vec<(Reminder, bool)>>,
    during_read: Mutex<Option<Hook>>,
    after_add: Mutex<Option<Hook>>,
}

impl FakeCalendar {
    pub fn new(access: Access, events: Vec<Event>) -> Self {
        Self {
            events: Mutex::new(events.into_iter().map(plain).collect()),
            access: Mutex::new(access),
            reminders: Mutex::default(),
            during_read: Mutex::default(),
            after_add: Mutex::default(),
        }
    }

    /// Replaces all events, as another app could.
    pub fn set_events(&self, events: Vec<Event>) {
        self.set_details(events.into_iter().map(plain).collect());
    }

    /// Like [`Self::set_events`], with all that the events have.
    pub fn set_details(&self, events: Vec<EventDetails>) {
        *self.events.lock().unwrap() = events;
    }

    /// Runs `hook` once, between the next read of the events and its answer. An error of it is the
    /// answer.
    pub fn during_next_read(
        &self,
        hook: impl FnOnce() -> Result<(), CalendarError> + Send + 'static,
    ) {
        *self.during_read.lock().unwrap() = Some(Box::new(hook));
    }

    /// Runs `hook` once, after the next event is saved. An error of it is the answer.
    pub fn after_next_add(
        &self,
        hook: impl FnOnce() -> Result<(), CalendarError> + Send + 'static,
    ) {
        *self.after_add.lock().unwrap() = Some(Box::new(hook));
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
            .lock()
            .unwrap()
            .iter()
            .map(|details| &details.event)
            .filter(|event| {
                let (start, end) = span(&event.time);
                start < range.end() && end > range.start()
            })
            .cloned()
            .collect();
        events.sort_by_key(|event| span(&event.time).0);
        run(&self.during_read)?;
        Ok(events)
    }

    fn event_details(&self, seen: &Event) -> Result<EventDetails, CalendarError> {
        self.require(AccessKind::Events)?;
        let events = self.events.lock().unwrap();
        Ok(events[place(&events, seen)?].clone())
    }

    fn first_weekday(&self) -> Result<u8, CalendarError> {
        Ok(0)
    }

    /// Always the same two calendars.
    fn event_calendars(&self) -> Result<Vec<EventCalendar>, CalendarError> {
        self.require(AccessKind::Events)?;
        let calendar = |id: &str, name: &str, is_default| EventCalendar {
            id: id.to_owned(),
            name: name.to_owned(),
            account: "iCloud".to_owned(),
            is_default,
        };
        Ok(vec![
            calendar("calendar-1", "개인", true),
            calendar("calendar-2", "업무", false),
        ])
    }

    /// Makes no later occurrences.
    fn add_event(&self, new: &NewEvent) -> Result<Event, CalendarError> {
        self.require(AccessKind::Events)?;
        let chosen = self.event_calendars()?.into_iter().find(|calendar| {
            new.calendar_id()
                .map_or(calendar.is_default, |id| calendar.id == id)
        });
        let Some(calendar) = chosen else {
            return Err(CalendarError::new(ErrorCode::NoCalendar, "gone"));
        };
        let mut events = self.events.lock().unwrap();
        let id = format!("fake-event-{}", events.len() + 1);
        let event = Event {
            id: id.clone(),
            external_id: Some(id),
            title: new.title().to_owned(),
            calendar_name: calendar.name,
            time: new.time().clone(),
            occurrence_date: match new.time() {
                EventTime::Timed { start, .. } => Moment::Instant(*start),
                EventTime::AllDay { first_day, .. } => Moment::Day(*first_day),
            },
            is_detached: false,
            is_recurring: new.repeats().is_some(),
            url: new.url().map(str::to_owned),
        };
        events.push(EventDetails {
            calendar_id: calendar.id,
            location: new.location().map(str::to_owned),
            notes: new.notes().map(str::to_owned),
            recurrence: new.repeats().map(rule),
            alerts: alerts(new.alert()),
            ..plain(event.clone())
        });
        drop(events);
        run(&self.after_add)?;
        Ok(event)
    }

    /// Moves only the occurrence that was seen, also for [`EventSpan::Future`].
    fn edit_event(&self, edit: &EventEdit) -> Result<(), CalendarError> {
        self.require(AccessKind::Events)?;
        let (seen, changes) = (edit.seen(), edit.changes());
        let calendar = match &changes.calendar_id {
            Some(id) => {
                let calendars = self.event_calendars()?;
                let found = calendars.into_iter().find(|calendar| calendar.id == *id);
                Some(found.ok_or_else(|| CalendarError::new(ErrorCode::NoCalendar, "gone"))?)
            }
            None => None,
        };
        let mut events = self.events.lock().unwrap();
        let index = unchanged(&events, seen)?;
        check_later(&events, seen, edit.span())?;
        if let Some(time) = &changes.time {
            events[index].event.time = time.clone();
        }
        let is_meant = is_in(seen, edit.span());
        for (other, details) in events.iter_mut().enumerate() {
            if other != index && !is_meant(details) {
                continue;
            }
            if let Some(title) = &changes.title {
                details.event.title = title.clone();
            }
            if let Some(calendar) = &calendar {
                details.calendar_id = calendar.id.clone();
                details.event.calendar_name = calendar.name.clone();
            }
            let text = |text: &String| Some(text.clone()).filter(|text| !text.is_empty());
            if let Some(location) = &changes.location {
                details.location = text(location);
            }
            if let Some(notes) = &changes.notes {
                details.notes = text(notes);
            }
            if let Some(SetTo { to }) = &changes.repeats {
                details.recurrence = to.as_ref().map(rule);
                details.event.is_recurring = to.is_some();
            }
            if let Some(SetTo { to }) = changes.alert {
                details.alerts = alerts(to);
            }
        }
        Ok(())
    }

    fn delete_event(&self, deletion: &EventDeletion) -> Result<(), CalendarError> {
        self.require(AccessKind::Events)?;
        let mut events = self.events.lock().unwrap();
        unchanged(&events, deletion.seen())?;
        check_later(&events, deletion.seen(), deletion.span())?;
        let is_meant = is_in(deletion.seen(), deletion.span());
        events.retain(|details| !is_meant(details));
        Ok(())
    }

    fn incomplete_reminders(&self) -> Result<Vec<Reminder>, CalendarError> {
        self.require(AccessKind::Reminders)?;
        let reminders = self.reminders.lock().unwrap();
        let incomplete = reminders.iter().filter(|(_, completed)| !completed);
        Ok(incomplete.map(|(reminder, _)| reminder.clone()).collect())
    }

    /// Always the same two lists.
    fn reminder_lists(&self) -> Result<Vec<ReminderList>, CalendarError> {
        self.require(AccessKind::Reminders)?;
        let list = |id: &str, name: &str, is_default| ReminderList {
            id: id.to_owned(),
            name: name.to_owned(),
            account: "iCloud".to_owned(),
            is_default,
        };
        Ok(vec![
            list("list-1", "미리 알림", true),
            list("list-2", "회사", false),
        ])
    }

    fn add_reminder(&self, new: &NewReminder) -> Result<Reminder, CalendarError> {
        self.require(AccessKind::Reminders)?;
        let chosen = self.reminder_lists()?.into_iter().find(|list| {
            new.list_id()
                .map_or(list.is_default, |list_id| list.id == list_id)
        });
        let Some(list) = chosen else {
            return Err(CalendarError::new(ErrorCode::NoReminderList, "gone"));
        };
        let mut reminders = self.reminders.lock().unwrap();
        let id = format!("fake-{}", reminders.len() + 1);
        let reminder = Reminder {
            id: id.clone(),
            external_id: Some(id),
            title: new.title().to_owned(),
            list_name: list.name,
            due: new.due().cloned(),
            is_recurring: new.repeats().is_some(),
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

    fn delete_reminder(&self, seen: &Reminder, completed: bool) -> Result<(), CalendarError> {
        self.require(AccessKind::Reminders)?;
        let mut reminders = self.reminders.lock().unwrap();
        let index = reminders
            .iter()
            .position(|(reminder, is_completed)| reminder == seen && *is_completed == completed)
            .ok_or_else(|| CalendarError::new(ErrorCode::Conflict, "changed or gone"))?;
        reminders.remove(index);
        Ok(())
    }
}

/// The index of the occurrence with the id, the original place and the time of `seen`.
fn place(events: &[EventDetails], seen: &Event) -> Result<usize, CalendarError> {
    let key = |event: &Event| (event.id.clone(), event.occurrence_date, event.time.clone());
    events
        .iter()
        .position(|details| key(&details.event) == key(seen))
        .ok_or_else(|| CalendarError::new(ErrorCode::Conflict, "changed or gone"))
}

/// The index of `seen`, if it is still the same in all and can be changed.
fn unchanged(events: &[EventDetails], seen: &EventDetails) -> Result<usize, CalendarError> {
    let index = place(events, &seen.event)?;
    // The UI does not get the address of the event itself.
    let mut current = events[index].clone();
    current.event.url = seen.event.url.clone();
    if current != *seen {
        return Err(CalendarError::new(ErrorCode::Conflict, "changed"));
    }
    if current.read_only.is_some() {
        return Err(CalendarError::new(ErrorCode::ReadOnly, "read only"));
    }
    Ok(index)
}

/// Fails if a change reaches an occurrence with attendees.
fn check_later(
    events: &[EventDetails],
    seen: &EventDetails,
    span: EventSpan,
) -> Result<(), CalendarError> {
    let is_meant = is_in(seen, span);
    let has_attendees = |details: &EventDetails| details.read_only == Some(ReadOnly::Attendees);
    if events
        .iter()
        .any(|details| is_meant(details) && has_attendees(details))
    {
        return Err(CalendarError::new(ErrorCode::Attendees, "attendees"));
    }
    Ok(())
}

/// Whether an event is the occurrence that was seen or, for [`EventSpan::Future`], a later one.
fn is_in(seen: &EventDetails, span: EventSpan) -> impl Fn(&EventDetails) -> bool {
    let (id, start) = (seen.event.id.clone(), span_start(&seen.event));
    move |other| {
        let other = &other.event;
        other.id == id
            && match span {
                EventSpan::This => span_start(other) == start,
                EventSpan::Future => span_start(other) >= start,
            }
    }
}

fn rule(repeats: &Repeats) -> Recurrence {
    Recurrence {
        every: repeats.every,
        interval: 1,
        weekdays: vec![],
        month_days: vec![],
        months: vec![],
        has_more: false,
        until: repeats.until,
        count: None,
    }
}

fn alerts(seconds: Option<i64>) -> Vec<Alert> {
    let alert = |seconds| Alert::Offset { seconds };
    seconds.map(alert).into_iter().collect()
}

fn span_start(event: &Event) -> DateTime<Utc> {
    span(&event.time).0
}

/// An event in the default calendar with nothing but what a list shows.
fn plain(event: Event) -> EventDetails {
    EventDetails {
        calendar_id: "calendar-1".to_owned(),
        location: None,
        notes: None,
        link: event.url.clone(),
        recurrence: None,
        alerts: vec![],
        read_only: None,
        event,
    }
}

/// Without the lock during the hook, so that it can use the calendar.
fn run(hook: &Mutex<Option<Hook>>) -> Result<(), CalendarError> {
    let hook = hook.lock().unwrap().take();
    hook.map_or(Ok(()), |hook| hook())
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
