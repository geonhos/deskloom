use std::fmt;

use chrono::{
    DateTime, Datelike, Months, NaiveDate, NaiveDateTime, NaiveTime, SubsecRound, TimeDelta,
    TimeZone, Utc,
};
use chrono_tz::Tz;
use serde::{Deserialize, Serialize};

use crate::todo::Day;

/// Where events and reminders come from. Calls may block, so never make them on the UI thread.
pub trait CalendarProvider: Send + Sync {
    fn access(&self) -> Result<Access, CalendarError>;
    /// May show a system prompt and block until the user answers it.
    fn request_access(&self, kind: AccessKind) -> Result<AccessStatus, CalendarError>;
    /// Events that overlap the range, with recurrences expanded, ordered by start.
    fn events(&self, range: &EventRange) -> Result<Vec<Event>, CalendarError>;
    /// Fails with [`ErrorCode::Conflict`] if there is no occurrence with the id, the original place
    /// and the time of `seen` any more.
    fn event_details(&self, seen: &Event) -> Result<EventDetails, CalendarError>;
    /// The day that weeks begin with in the settings of the system. 0 is Sunday.
    fn first_weekday(&self) -> Result<u8, CalendarError>;
    /// The calendars that take new events. One of them is the default, unless there are none.
    fn event_calendars(&self) -> Result<Vec<EventCalendar>, CalendarError>;
    /// Fails with [`ErrorCode::NoCalendar`] if the chosen calendar is gone, or if there is none.
    fn add_event(&self, event: &NewEvent) -> Result<Event, CalendarError>;
    /// Fails with [`ErrorCode::Conflict`] and changes nothing if the occurrence is not exactly as it
    /// was seen any more, and with [`ErrorCode::ReadOnly`] if it has a [`ReadOnly`]. An `external_id`
    /// that changed does not matter. For [`EventSpan::Future`] it fails with [`ErrorCode::Attendees`] if
    /// a later occurrence has attendees. Then a new start moves all later occurrences by as many days
    /// and to the same clock time, and also the end of the series. Fails with [`ErrorCode::SeriesDays`]
    /// if one of them could be lost or added in that way.
    fn edit_event(&self, edit: &EventEdit) -> Result<(), CalendarError>;
    /// Fails like [`Self::edit_event`]. Nothing brings the event back.
    fn delete_event(&self, deletion: &EventDeletion) -> Result<(), CalendarError>;
    fn incomplete_reminders(&self) -> Result<Vec<Reminder>, CalendarError>;
    /// The lists that take new reminders. One of them is the default, unless there are none.
    fn reminder_lists(&self) -> Result<Vec<ReminderList>, CalendarError>;
    /// Fails with [`ErrorCode::NoReminderList`] if the chosen list is gone, or if there is none.
    fn add_reminder(&self, reminder: &NewReminder) -> Result<Reminder, CalendarError>;
    /// Fails with [`ErrorCode::Conflict`] and changes nothing if the reminder with the id of `seen`
    /// is gone, does not look like `seen` any more, or already is `completed`. An `external_id` that
    /// changed does not matter, because a sync can set a new one.
    ///
    /// Completing a recurring reminder makes its next occurrence appear.
    fn set_reminder_completed(&self, seen: &Reminder, completed: bool)
        -> Result<(), CalendarError>;
    /// Fails like [`Self::set_reminder_completed`] if the reminder is not as `seen` and `completed`
    /// say. A recurring reminder goes with all its later occurrences.
    fn delete_reminder(&self, seen: &Reminder, completed: bool) -> Result<(), CalendarError>;
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AccessKind {
    Events,
    Reminders,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AccessStatus {
    NotDetermined,
    Restricted,
    Denied,
    WriteOnly,
    FullAccess,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct Access {
    pub events: AccessStatus,
    pub reminders: AccessStatus,
}

/// A validated time range: it is not empty and not longer than four years, because EventKit
/// silently cuts longer ranges.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct EventRange {
    start: DateTime<Utc>,
    end: DateTime<Utc>,
}

impl EventRange {
    pub fn new(start: DateTime<Utc>, end: DateTime<Utc>) -> Result<Self, CalendarError> {
        let (start, end) = (start.trunc_subsecs(0), end.trunc_subsecs(0));
        if end <= start {
            return Err(CalendarError::new(
                ErrorCode::InvalidRange,
                "the range must end after it starts",
            ));
        }
        if start
            .checked_add_months(Months::new(48))
            .is_some_and(|limit| end > limit)
        {
            return Err(CalendarError::new(
                ErrorCode::RangeTooLong,
                "the range must not be longer than four years",
            ));
        }
        Ok(Self { start, end })
    }

    pub fn start(&self) -> DateTime<Utc> {
        self.start
    }

    pub fn end(&self) -> DateTime<Utc> {
        self.end
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Event {
    /// `eventIdentifier`. Tells the copies of an event in two calendars apart, but the occurrences of
    /// a recurring event share it. Only for this device.
    pub id: String,
    /// `calendarItemExternalIdentifier`. Shared by all occurrences of a recurring event.
    pub external_id: Option<String>,
    pub title: String,
    pub calendar_name: String,
    pub time: EventTime,
    /// Where the series originally placed this occurrence. See [`OccurrenceId`].
    pub occurrence_date: Moment,
    pub is_detached: bool,
    pub is_recurring: bool,
    /// Only for telling whether an event is there already. The UI does not get it.
    #[serde(skip_serializing)]
    pub url: Option<String>,
}

impl Event {
    /// Identifies one occurrence. `None` when the source gave no external identifier.
    pub fn occurrence_id(&self) -> Option<OccurrenceId> {
        Some(OccurrenceId {
            external_id: self.external_id.clone()?,
            occurrence_date: self.occurrence_date,
        })
    }
}

/// What the user sees of one occurrence when it is opened.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EventDetails {
    pub event: Event,
    pub calendar_id: String,
    pub location: Option<String>,
    pub notes: Option<String>,
    /// Any address, not only that of a web page.
    pub link: Option<String>,
    /// `None` also for a changed occurrence, which has no rule of its own.
    pub recurrence: Option<Recurrence>,
    pub alerts: Vec<Alert>,
    /// `None` if it can be changed here.
    pub read_only: Option<ReadOnly>,
}

/// Why an event cannot be changed.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ReadOnly {
    /// Its calendar takes no changes, as that of the birthdays.
    Calendar,
    /// It has attendees, and a change can send them messages.
    Attendees,
}

/// How a series repeats. Lists that are empty limit nothing.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Recurrence {
    pub every: Repeat,
    /// 2 is every other time.
    pub interval: u32,
    pub weekdays: Vec<RecurrenceWeekday>,
    /// Negative ones count from the end of the month.
    pub month_days: Vec<i32>,
    pub months: Vec<u32>,
    /// Whether the rule has parts that are not here.
    pub has_more: bool,
    /// The last day on which it can take place.
    pub until: Option<NaiveDate>,
    /// How often it takes place in all.
    pub count: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RecurrenceWeekday {
    /// 0 is Sunday.
    pub weekday: u8,
    /// 1 is the first one in the month or the year, -1 the last one, and 0 every one.
    pub week: i32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum Alert {
    /// Seconds after the start, so before it if negative. An all-day event starts at midnight.
    Offset {
        seconds: i64,
    },
    At {
        at: DateTime<Utc>,
    },
    /// On arriving at or leaving a place.
    Place,
}

/// How much of a series a change is for.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum EventSpan {
    /// Only the occurrence that was seen. Also for an event that does not recur.
    This,
    /// That occurrence and all later ones.
    Future,
}

/// What to change of an event. `None` leaves a part as it is, and an empty text takes it away.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EventChanges {
    pub title: Option<String>,
    pub time: Option<EventTime>,
    pub calendar_id: Option<String>,
    pub location: Option<String>,
    pub notes: Option<String>,
    pub repeats: Option<SetTo<Repeats>>,
    /// As in [`NewEvent::with_alert`]. It takes the place of all alerts.
    pub alert: Option<SetTo<i64>>,
}

/// A new value. `None` is none, which is not the same as no change.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SetTo<T> {
    pub to: Option<T>,
}

/// Repeats from the start of an event on, once in each period.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Repeats {
    pub every: Repeat,
    /// The last day on which it can take place. The provider checks that it is not before the start.
    pub until: Option<NaiveDate>,
}

/// A validated change of the event that the user saw. A new title and a new time are as in
/// [`NewEvent`], but the time zone can also be the one that the event has.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct EventEdit {
    seen: EventDetails,
    span: EventSpan,
    changes: EventChanges,
}

impl EventEdit {
    pub fn new(
        seen: EventDetails,
        span: EventSpan,
        changes: EventChanges,
    ) -> Result<Self, CalendarError> {
        check_span(&seen, span)?;
        let is_single = seen.event.is_recurring && span == EventSpan::This;
        if is_single && (changes.calendar_id.is_some() || changes.repeats.is_some()) {
            return Err(invalid(
                "one occurrence cannot leave the calendar or the rule of its series",
            ));
        }
        if let Some(SetTo { to: Some(repeats) }) = &changes.repeats {
            check_until(repeats)?;
        }
        let zone = match &seen.event.time {
            EventTime::Timed { time_zone, .. } => time_zone.as_deref(),
            EventTime::AllDay { .. } => None,
        };
        let changes = EventChanges {
            title: changes.title.as_deref().map(valid_title).transpose()?,
            time: changes
                .time
                .map(|time| valid_time(time, zone))
                .transpose()?,
            ..changes
        };
        Ok(Self {
            seen,
            span,
            changes,
        })
    }

    pub fn seen(&self) -> &EventDetails {
        &self.seen
    }

    pub fn span(&self) -> EventSpan {
        self.span
    }

    pub fn changes(&self) -> &EventChanges {
        &self.changes
    }
}

/// A validated deletion of the event that the user saw.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct EventDeletion {
    seen: EventDetails,
    span: EventSpan,
}

impl EventDeletion {
    pub fn new(seen: EventDetails, span: EventSpan) -> Result<Self, CalendarError> {
        check_span(&seen, span)?;
        Ok(Self { seen, span })
    }

    pub fn seen(&self) -> &EventDetails {
        &self.seen
    }

    pub fn span(&self) -> EventSpan {
        self.span
    }
}

/// A changed occurrence is no part of the later ones any more, and an event without a rule has none.
fn check_span(seen: &EventDetails, span: EventSpan) -> Result<(), CalendarError> {
    if span == EventSpan::Future && seen.recurrence.is_none() {
        return Err(invalid("the event has no later occurrences"));
    }
    Ok(())
}

/// Tells the occurrences of a recurring event apart.
///
/// The form of `occurrence_date` follows the series, not the occurrence. So the identity stays the
/// same when the occurrence is moved, when it changes between timed and all-day, and when the
/// device changes its time zone.
///
/// EventKit's data leaves these limits:
/// - The form of a changed occurrence comes from another occurrence of its series. If EventKit
///   returns none, the form is inferred, and can be wrong for a series that starts at midnight or
///   that floats, or when the changed occurrence itself floats.
/// - Rescheduling the series, or changing it between timed, floating and all-day, gives its
///   occurrences new identities.
/// - An event that does not recur has its own start here, so moving it changes this value.
/// - Copies of one event in two calendars have the same identity.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct OccurrenceId {
    pub external_id: String,
    pub occurrence_date: Moment,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum EventTime {
    Timed {
        start: DateTime<Utc>,
        end: DateTime<Utc>,
        time_zone: Option<TimeZoneName>,
    },
    /// Calendar dates without a time zone. `last_day` is part of the event.
    AllDay {
        first_day: NaiveDate,
        last_day: NaiveDate,
    },
}

impl EventTime {
    /// How something at these local times of `zone` goes into a calendar. It is timed only if every
    /// day has a known time, and an end on the day of the start needs none. Without a later end it
    /// lasts for an hour. All else takes up its whole days.
    pub(crate) fn local(start: LocalTime, end: Option<LocalTime>, zone: Option<Tz>) -> Self {
        let timed = || {
            let zone = zone?;
            // There is none for a time that the clocks skip.
            let at = |at: LocalTime| {
                let local = at.day.0.and_time(at.time?);
                Some(zone.from_local_datetime(&local).earliest()?.to_utc())
            };
            let first = at(start)?;
            let last = match end {
                Some(end) if end.time.is_some() || end.day != start.day => at(end)?,
                _ => first,
            };
            Some(Self::Timed {
                start: first,
                end: if last > first {
                    last
                } else {
                    first + TimeDelta::hours(1)
                },
                time_zone: Some(zone.name().to_owned()),
            })
        };
        timed().unwrap_or(Self::AllDay {
            first_day: start.day.0,
            last_day: end.unwrap_or(start).day.0,
        })
    }
}

/// A day at some place, with its local time if that is known.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub struct LocalTime {
    pub day: Day,
    pub time: Option<NaiveTime>,
}

impl LocalTime {
    /// Reads `YYYY-MM-DD` or `YYYY-MM-DDTHH:MM`, and leaves out a time that is not valid.
    pub(crate) fn parse(text: &str) -> Option<Self> {
        let text = text.trim();
        let (day, time) = match text.split_once('T') {
            Some((day, time)) => (day, NaiveTime::parse_from_str(time, "%H:%M").ok()),
            None => (text, None),
        };
        let day = Day::parse(day)?;
        Some(Self { day, time })
    }
}

/// What [`LocalTime::parse`] reads.
impl fmt::Display for LocalTime {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.day.fmt(f)?;
        match self.time {
            Some(time) => write!(f, "T{}", time.format("%H:%M")),
            None => Ok(()),
        }
    }
}

/// The name of a time zone, exactly as the source gives it. `None` in its place means floating:
/// the same clock time everywhere.
///
/// Loaded data usually has an IANA name (`Asia/Seoul`), but can have a fixed offset (`GMT+0900`)
/// or another name that only the source knows. The instants next to it are always exact, so check
/// the name before you give it to a date library. [`NewReminder`] accepts only IANA names.
pub type TimeZoneName = String;

/// The original place of an occurrence, in the form that does not depend on the device's time zone.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(untagged)]
pub enum Moment {
    /// For a series with a time zone.
    Instant(DateTime<Utc>),
    /// For a floating series: the clock time.
    Floating(NaiveDateTime),
    /// For an all-day series.
    Day(NaiveDate),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Reminder {
    /// `calendarItemIdentifier`. Unique on this device, but a full sync can replace it.
    pub id: String,
    pub external_id: Option<String>,
    pub title: String,
    pub list_name: String,
    pub due: Option<Due>,
    pub is_recurring: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum Due {
    Date {
        date: NaiveDate,
    },
    DateTime {
        at: DateTime<Utc>,
        time_zone: Option<TimeZoneName>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReminderList {
    pub id: String,
    pub name: String,
    /// Two accounts can have lists of the same name.
    pub account: String,
    pub is_default: bool,
}

/// A calendar that takes new events. It has what a list has.
pub type EventCalendar = ReminderList;

/// A validated event to add. The title is trimmed and not empty, the years are from 1 to 9999, a
/// timed event ends after it starts, an all-day one does not end before its first day, a time zone
/// is an IANA name, and the address is a web address.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NewEvent {
    title: String,
    time: EventTime,
    calendar_id: Option<String>,
    location: Option<String>,
    notes: Option<String>,
    url: Option<String>,
    repeats: Option<Repeats>,
    alert: Option<i64>,
}

impl NewEvent {
    pub fn new(title: &str, time: EventTime) -> Result<Self, CalendarError> {
        Ok(Self {
            title: valid_title(title)?,
            time: valid_time(time, None)?,
            calendar_id: None,
            location: None,
            notes: None,
            url: None,
            repeats: None,
            alert: None,
        })
    }

    /// Without a chosen calendar, it goes to the default one.
    pub fn in_calendar(self, calendar_id: Option<String>) -> Self {
        Self {
            calendar_id,
            ..self
        }
    }

    pub fn with_location(self, location: Option<String>) -> Self {
        Self { location, ..self }
    }

    pub fn with_notes(self, notes: Option<String>) -> Self {
        Self { notes, ..self }
    }

    /// Takes only `http` and `https` addresses.
    pub fn with_url(self, url: Option<String>) -> Result<Self, CalendarError> {
        if url.as_deref().is_some_and(|url| !is_web_address(url)) {
            return Err(CalendarError::new(
                ErrorCode::InvalidInput,
                "not a web address",
            ));
        }
        Ok(Self { url, ..self })
    }

    pub fn repeating(self, repeats: Option<Repeats>) -> Result<Self, CalendarError> {
        if let Some(repeats) = &repeats {
            check_until(repeats)?;
        }
        Ok(Self { repeats, ..self })
    }

    /// Seconds after the start, so before it if negative. An all-day event starts at midnight.
    pub fn with_alert(self, alert: Option<i64>) -> Self {
        Self { alert, ..self }
    }

    pub fn title(&self) -> &str {
        &self.title
    }

    pub fn time(&self) -> &EventTime {
        &self.time
    }

    pub fn calendar_id(&self) -> Option<&str> {
        self.calendar_id.as_deref()
    }

    pub fn location(&self) -> Option<&str> {
        self.location.as_deref()
    }

    pub fn notes(&self) -> Option<&str> {
        self.notes.as_deref()
    }

    pub fn url(&self) -> Option<&str> {
        self.url.as_deref()
    }

    pub fn repeats(&self) -> Option<&Repeats> {
        self.repeats.as_ref()
    }

    pub fn alert(&self) -> Option<i64> {
        self.alert
    }
}

fn invalid(message: &str) -> CalendarError {
    CalendarError::new(ErrorCode::InvalidInput, message)
}

fn valid_title(title: &str) -> Result<String, CalendarError> {
    let title = title.trim();
    if title.is_empty() {
        return Err(invalid("the title must not be empty"));
    }
    Ok(title.to_owned())
}

/// `known_zone` is the name of a time zone that is accepted in any form.
fn valid_time(time: EventTime, known_zone: Option<&str>) -> Result<EventTime, CalendarError> {
    let (time, years) = match time {
        EventTime::Timed {
            start,
            end,
            time_zone,
        } => {
            let (start, end) = (start.trunc_subsecs(0), end.trunc_subsecs(0));
            if end <= start {
                return Err(invalid("the event must end after it starts"));
            }
            let is_valid = |name: &str| looks_like_iana(name) || known_zone == Some(name);
            if !time_zone.as_deref().is_none_or(is_valid) {
                return Err(invalid("not an IANA time zone name"));
            }
            let years = [start.year(), end.year()];
            let time = EventTime::Timed {
                start,
                end,
                time_zone,
            };
            (time, years)
        }
        EventTime::AllDay {
            first_day,
            last_day,
        } => {
            if last_day < first_day {
                return Err(invalid("the last day must not be before the first"));
            }
            (time, [first_day.year(), last_day.year()])
        }
    };
    if !years.iter().all(|year| (1..=9999).contains(year)) {
        return Err(invalid("the years must be from 1 to 9999"));
    }
    Ok(time)
}

fn check_until(repeats: &Repeats) -> Result<(), CalendarError> {
    let is_valid = |until: NaiveDate| (1..=9999).contains(&until.year());
    if !repeats.until.is_none_or(is_valid) {
        return Err(invalid("the last year must be from 1 to 9999"));
    }
    Ok(())
}

fn is_web_address(url: &str) -> bool {
    let Some((scheme, rest)) = url.split_once("://") else {
        return false;
    };
    (scheme.eq_ignore_ascii_case("http") || scheme.eq_ignore_ascii_case("https"))
        && !rest.is_empty()
        && !rest.starts_with(['/', '?', '#'])
        && !url.contains(|c: char| c.is_whitespace() || c.is_control())
}

/// A validated reminder to add. The title is trimmed and not empty, the due year is from 1 to 9999,
/// and a time zone is an IANA name: `Area/Location`, `UTC` or `GMT`. The provider also checks that
/// the zone exists, and checks the year in that zone.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NewReminder {
    title: String,
    due: Option<Due>,
    list_id: Option<String>,
    repeats: Option<Repeat>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Repeat {
    Daily,
    Weekly,
    Monthly,
    Yearly,
}

impl NewReminder {
    pub fn new(title: &str, due: Option<Due>) -> Result<Self, CalendarError> {
        let title = title.trim();
        if title.is_empty() {
            return Err(CalendarError::new(
                ErrorCode::InvalidInput,
                "the title must not be empty",
            ));
        }
        let year = match &due {
            None => None,
            Some(Due::Date { date }) => Some(date.year()),
            Some(Due::DateTime { at, .. }) => Some(at.year()),
        };
        if year.is_some_and(|year| !(1..=9999).contains(&year)) {
            return Err(CalendarError::new(
                ErrorCode::InvalidInput,
                "the due year must be from 1 to 9999",
            ));
        }
        let due = match due {
            Some(Due::DateTime { at, time_zone }) => {
                if let Some(name) = time_zone.as_ref().filter(|name| !looks_like_iana(name)) {
                    return Err(CalendarError::new(
                        ErrorCode::InvalidInput,
                        format!("not an IANA time zone name: {name}"),
                    ));
                }
                Some(Due::DateTime {
                    at: at.trunc_subsecs(0),
                    time_zone,
                })
            }
            due => due,
        };
        Ok(Self {
            title: title.to_owned(),
            due,
            list_id: None,
            repeats: None,
        })
    }

    /// Fails without a due date, because the repeats are counted from it.
    pub fn repeating(self, repeats: Option<Repeat>) -> Result<Self, CalendarError> {
        if repeats.is_some() && self.due.is_none() {
            return Err(CalendarError::new(
                ErrorCode::InvalidInput,
                "a recurring reminder needs a due date",
            ));
        }
        Ok(Self { repeats, ..self })
    }

    pub fn repeats(&self) -> Option<Repeat> {
        self.repeats
    }

    /// Without a chosen list, it goes to the default one.
    pub fn in_list(self, list_id: Option<String>) -> Self {
        Self { list_id, ..self }
    }

    pub fn list_id(&self) -> Option<&str> {
        self.list_id.as_deref()
    }

    pub fn title(&self) -> &str {
        &self.title
    }

    pub fn due(&self) -> Option<&Due> {
        self.due.as_ref()
    }
}

/// Rules out offsets (`GMT+0900`) and abbreviations (`PST`) without a time zone database.
fn looks_like_iana(name: &str) -> bool {
    name.contains('/') || matches!(name, "UTC" | "GMT")
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ErrorCode {
    InvalidRange,
    RangeTooLong,
    InvalidInput,
    NotAuthorized,
    /// The list to add a reminder to is gone, or there is none.
    NoReminderList,
    /// The calendar to add an event to is gone, or there is none.
    NoCalendar,
    /// The item is gone or is not as the user saw it.
    Conflict,
    /// The event cannot be changed here. See [`ReadOnly`].
    ReadOnly,
    /// A later occurrence that the change would reach has attendees, or that cannot be known.
    Attendees,
    /// The rule of a series cannot follow it to its new time, as one for the last Friday of the month.
    SeriesDays,
    TimedOut,
    EventKit,
    Internal,
}

/// `message` is for developers. The UI chooses its own text from `code`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CalendarError {
    pub code: ErrorCode,
    pub message: String,
}

impl CalendarError {
    pub fn new(code: ErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}

impl fmt::Display for CalendarError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{:?}: {}", self.code, self.message)
    }
}

impl std::error::Error for CalendarError {}

#[cfg(test)]
mod tests {
    use super::*;

    fn at(text: &str) -> DateTime<Utc> {
        text.parse().unwrap()
    }

    #[test]
    fn range_must_be_positive_and_at_most_four_years() {
        let cases = [
            ("2026-01-01T00:00:00Z", "2026-01-01T00:00:01Z", None),
            (
                "2026-01-01T00:00:00Z",
                "2026-01-01T00:00:00Z",
                Some(ErrorCode::InvalidRange),
            ),
            (
                "2026-01-02T00:00:00Z",
                "2026-01-01T00:00:00Z",
                Some(ErrorCode::InvalidRange),
            ),
            ("2026-01-01T00:00:00Z", "2030-01-01T00:00:00Z", None),
            (
                "2026-01-01T00:00:00Z",
                "2030-01-01T00:00:01Z",
                Some(ErrorCode::RangeTooLong),
            ),
        ];
        for (start, end, expected) in cases {
            let error = EventRange::new(at(start), at(end)).err().map(|e| e.code);
            assert_eq!(error, expected, "{start} to {end}");
        }
    }

    #[test]
    fn new_reminder_trims_the_title_and_rejects_a_blank_one() {
        assert_eq!(
            NewReminder::new("  우유 사기\n", None).unwrap().title(),
            "우유 사기"
        );
        for title in ["", "   ", "\n\t"] {
            let error = NewReminder::new(title, None).unwrap_err();
            assert_eq!(error.code, ErrorCode::InvalidInput, "{title:?}");
        }
    }

    #[test]
    fn new_reminder_accepts_only_due_years_1_to_9999_and_iana_time_zones() {
        let date = |year| Due::Date {
            date: NaiveDate::from_ymd_opt(year, 6, 1).unwrap(),
        };
        let time = |year, zone: Option<&str>| Due::DateTime {
            at: NaiveDate::from_ymd_opt(year, 6, 1)
                .unwrap()
                .and_hms_opt(9, 0, 0)
                .unwrap()
                .and_utc(),
            time_zone: zone.map(Into::into),
        };
        let accepted = [
            date(1),
            date(9999),
            time(1, None),
            time(9999, None),
            time(2026, Some("Asia/Seoul")),
            time(2026, Some("UTC")),
        ];
        for due in accepted {
            assert!(
                NewReminder::new("우유", Some(due.clone())).is_ok(),
                "{due:?}"
            );
        }
        let rejected = [
            date(0),
            date(10000),
            time(0, None),
            time(-1, None),
            time(10000, None),
            time(2026, Some("GMT+0900")),
            time(2026, Some("+09:00")),
            time(2026, Some("PST")),
            time(2026, Some("")),
        ];
        for due in rejected {
            let error = NewReminder::new("우유", Some(due.clone())).unwrap_err();
            assert_eq!(error.code, ErrorCode::InvalidInput, "{due:?}");
        }
    }

    #[test]
    fn new_event_needs_a_title_and_an_end_after_its_start() {
        let timed = |start: &str, end: &str, zone: Option<&str>| EventTime::Timed {
            start: at(start),
            end: at(end),
            time_zone: zone.map(Into::into),
        };
        let days = |first: &str, last: &str| EventTime::AllDay {
            first_day: first.parse().unwrap(),
            last_day: last.parse().unwrap(),
        };
        let start = "2026-03-10T14:00:00Z";
        let later = "2026-03-10T15:00:00Z";
        let accepted = [
            timed(start, later, Some("Asia/Seoul")),
            timed(start, later, None),
            days("2026-03-10", "2026-03-10"),
            days("2026-03-10", "2026-03-12"),
        ];
        for time in accepted {
            assert!(NewEvent::new("회의", time.clone()).is_ok(), "{time:?}");
        }
        let rejected = [
            ("  ", timed(start, later, None)),
            ("회의", timed(start, start, None)),
            ("회의", timed(later, start, None)),
            ("회의", timed(start, later, Some("GMT+0900"))),
            ("회의", days("2026-03-10", "2026-03-09")),
            ("회의", days("0000-03-10", "2026-03-09")),
            ("회의", days("2026-03-10", "+10000-01-01")),
        ];
        for (title, time) in rejected {
            let error = NewEvent::new(title, time.clone()).unwrap_err();
            assert_eq!(error.code, ErrorCode::InvalidInput, "{title:?} {time:?}");
        }
    }

    fn seen(recurrence: Option<Recurrence>, zone: &str) -> EventDetails {
        EventDetails {
            event: Event {
                id: "id".into(),
                external_id: None,
                title: "회의".into(),
                calendar_name: "업무".into(),
                time: EventTime::Timed {
                    start: at("2026-03-10T01:00:00Z"),
                    end: at("2026-03-10T02:00:00Z"),
                    time_zone: Some(zone.into()),
                },
                occurrence_date: Moment::Instant(at("2026-03-10T01:00:00Z")),
                is_detached: false,
                is_recurring: recurrence.is_some(),
                url: None,
            },
            calendar_id: "a".into(),
            location: None,
            notes: None,
            link: None,
            recurrence,
            alerts: vec![],
            read_only: None,
        }
    }

    fn weekly() -> Option<Recurrence> {
        Some(Recurrence {
            every: Repeat::Weekly,
            interval: 1,
            weekdays: vec![],
            month_days: vec![],
            months: vec![],
            has_more: false,
            until: None,
            count: None,
        })
    }

    #[test]
    fn a_change_is_checked_like_a_new_event_and_only_a_series_has_later_occurrences() {
        let time = |zone: &str| EventChanges {
            time: Some(EventTime::Timed {
                start: at("2026-03-10T03:00:00Z"),
                end: at("2026-03-10T04:00:00Z"),
                time_zone: Some(zone.into()),
            }),
            ..Default::default()
        };
        let title = |title: &str| EventChanges {
            title: Some(title.into()),
            ..Default::default()
        };
        let calendar = EventChanges {
            calendar_id: Some("b".into()),
            ..Default::default()
        };
        let once = || seen(None, "GMT+0900");
        let series = || seen(weekly(), "Asia/Seoul");
        let detached = || {
            let mut occurrence = seen(None, "Asia/Seoul");
            occurrence.event.is_recurring = true;
            occurrence.event.is_detached = true;
            occurrence
        };
        use EventSpan::{Future, This};
        let accepted = [
            (once(), This, title("점검")),
            // The zone that it has, although a new event could not have it.
            (once(), This, time("GMT+0900")),
            (once(), This, time("Asia/Seoul")),
            (once(), This, calendar.clone()),
            (series(), This, title("점검")),
            (series(), Future, calendar.clone()),
            (detached(), This, title("점검")),
        ];
        for (seen, span, changes) in accepted {
            let edit = EventEdit::new(seen, span, changes.clone()).unwrap();
            assert_eq!(edit.changes(), &changes);
        }
        let rejected = [
            (once(), This, title(" ")),
            (once(), This, time("PST")),
            (once(), Future, title("점검")),
            // It would leave its series.
            (series(), This, calendar.clone()),
            (detached(), This, calendar),
            (detached(), Future, title("점검")),
        ];
        for (seen, span, changes) in rejected {
            let error = EventEdit::new(seen, span, changes.clone()).unwrap_err();
            assert_eq!(error.code, ErrorCode::InvalidInput, "{span:?} {changes:?}");
        }
        assert!(EventDeletion::new(series(), Future).is_ok());
        assert!(EventDeletion::new(once(), Future).is_err());
    }

    #[test]
    fn new_event_takes_only_web_addresses() {
        let day = "2026-03-10".parse().unwrap();
        let event = NewEvent::new(
            "시험",
            EventTime::AllDay {
                first_day: day,
                last_day: day,
            },
        )
        .unwrap();
        for url in ["https://example.com/a?b=1", "HTTP://example.com"] {
            let added = event.clone().with_url(Some(url.into())).unwrap();
            assert_eq!(added.url(), Some(url));
        }
        for url in [
            "",
            "example.com",
            "https://",
            "https:///path",
            "file:///etc/hosts",
            "javascript:alert(1)",
            "ftp://example.com",
            "https://example.com/a b",
        ] {
            let error = event.clone().with_url(Some(url.into())).unwrap_err();
            assert_eq!(error.code, ErrorCode::InvalidInput, "{url:?}");
        }
    }

    #[test]
    fn occurrences_of_one_series_differ_and_a_moved_one_keeps_its_identity() {
        let occurrence = |start: &str, original: &str| Event {
            id: "id".into(),
            external_id: Some("series".into()),
            title: "회의".into(),
            calendar_name: "업무".into(),
            time: EventTime::Timed {
                start: at(start),
                end: at("2026-03-31T00:00:00Z"),
                time_zone: None,
            },
            occurrence_date: Moment::Instant(at(original)),
            is_detached: start != original,
            is_recurring: true,
            url: None,
        };
        let first = occurrence("2026-03-02T01:00:00Z", "2026-03-02T01:00:00Z");
        let second = occurrence("2026-03-09T01:00:00Z", "2026-03-09T01:00:00Z");
        let second_moved = occurrence("2026-03-10T05:00:00Z", "2026-03-09T01:00:00Z");

        assert_ne!(first.occurrence_id(), second.occurrence_id());
        assert_eq!(second.occurrence_id(), second_moved.occurrence_id());

        let unidentified = Event {
            external_id: None,
            ..first
        };
        assert_eq!(unidentified.occurrence_id(), None);
    }
}
