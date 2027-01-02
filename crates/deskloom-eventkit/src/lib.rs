//! [`CalendarProvider`] backed by EventKit, through the Swift package in `swift/DeskloomEventKit`. The
//! same library also holds [`speech`], because two of them would bring the Swift runtime glue twice.
//!
//! Only JSON strings cross the boundary. Every reply is `{"ok": value}` or
//! `{"error": {"code", "message"}}`.

pub mod cloud;
pub mod speech;

use std::sync::OnceLock;

use deskloom_core::calendar::{
    Access, AccessKind, AccessStatus, CalendarError, CalendarProvider, ErrorCode, Event,
    EventCalendar, EventDeletion, EventDetails, EventEdit, EventRange, NewEvent, NewReminder,
    Reminder, ReminderList,
};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use swift_rs::{autoreleasepool, swift, SRString};

swift!(fn deskloom_access() -> SRString);
swift!(fn deskloom_request_access(kind: &SRString) -> SRString);
swift!(fn deskloom_events(range: &SRString) -> SRString);
swift!(fn deskloom_event_details(seen: &SRString) -> SRString);
swift!(fn deskloom_first_weekday() -> SRString);
swift!(fn deskloom_event_calendars() -> SRString);
swift!(fn deskloom_add_event(event: &SRString) -> SRString);
swift!(fn deskloom_edit_event(edit: &SRString) -> SRString);
swift!(fn deskloom_delete_event(deletion: &SRString) -> SRString);
swift!(fn deskloom_incomplete_reminders() -> SRString);
swift!(fn deskloom_reminder_lists() -> SRString);
swift!(fn deskloom_add_reminder(reminder: &SRString) -> SRString);
swift!(fn deskloom_set_reminder_completed(change: &SRString) -> SRString);
swift!(fn deskloom_delete_reminder(deletion: &SRString) -> SRString);

extern "C" {
    fn deskloom_observe_changes(callback: extern "C" fn());
}

pub struct EventKitCalendar;

impl CalendarProvider for EventKitCalendar {
    fn access(&self) -> Result<Access, CalendarError> {
        call(|| unsafe { deskloom_access() })
    }

    fn request_access(&self, kind: AccessKind) -> Result<AccessStatus, CalendarError> {
        call_with(&kind, |json| unsafe { deskloom_request_access(json) })
    }

    fn events(&self, range: &EventRange) -> Result<Vec<Event>, CalendarError> {
        call_with(range, |json| unsafe { deskloom_events(json) })
    }

    fn event_details(&self, seen: &Event) -> Result<EventDetails, CalendarError> {
        call_with(seen, |json| unsafe { deskloom_event_details(json) })
    }

    fn first_weekday(&self) -> Result<u8, CalendarError> {
        call(|| unsafe { deskloom_first_weekday() })
    }

    fn event_calendars(&self) -> Result<Vec<EventCalendar>, CalendarError> {
        call(|| unsafe { deskloom_event_calendars() })
    }

    fn add_event(&self, event: &NewEvent) -> Result<Event, CalendarError> {
        call_with(event, |json| unsafe { deskloom_add_event(json) })
    }

    fn edit_event(&self, edit: &EventEdit) -> Result<(), CalendarError> {
        call_with(edit, |json| unsafe { deskloom_edit_event(json) })
    }

    fn delete_event(&self, deletion: &EventDeletion) -> Result<(), CalendarError> {
        call_with(deletion, |json| unsafe { deskloom_delete_event(json) })
    }

    fn incomplete_reminders(&self) -> Result<Vec<Reminder>, CalendarError> {
        call(|| unsafe { deskloom_incomplete_reminders() })
    }

    fn reminder_lists(&self) -> Result<Vec<ReminderList>, CalendarError> {
        call(|| unsafe { deskloom_reminder_lists() })
    }

    fn add_reminder(&self, reminder: &NewReminder) -> Result<Reminder, CalendarError> {
        call_with(reminder, |json| unsafe { deskloom_add_reminder(json) })
    }

    fn set_reminder_completed(
        &self,
        seen: &Reminder,
        completed: bool,
    ) -> Result<(), CalendarError> {
        let change = SeenReminder { seen, completed };
        call_with(&change, |json| unsafe {
            deskloom_set_reminder_completed(json)
        })
    }

    fn delete_reminder(&self, seen: &Reminder, completed: bool) -> Result<(), CalendarError> {
        let deletion = SeenReminder { seen, completed };
        call_with(&deletion, |json| unsafe { deskloom_delete_reminder(json) })
    }
}

/// `CompletionChange` and `ReminderDeletion` in Swift.
#[derive(Serialize)]
struct SeenReminder<'a> {
    seen: &'a Reminder,
    completed: bool,
}

static ON_CHANGE: OnceLock<Box<dyn Fn() + Send + Sync>> = OnceLock::new();

/// Calls `handler` whenever the event store changes, on whichever thread EventKit uses.
/// Only the first call has an effect.
pub fn on_change(handler: impl Fn() + Send + Sync + 'static) {
    extern "C" fn changed() {
        if let Some(handler) = ON_CHANGE.get() {
            handler();
        }
    }
    if ON_CHANGE.set(Box::new(handler)).is_ok() {
        unsafe { deskloom_observe_changes(changed) };
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
enum Reply<T> {
    Ok(T),
    Error(CalendarError),
}

fn call<T: DeserializeOwned>(function: impl FnOnce() -> SRString) -> Result<T, CalendarError> {
    // Rust threads have no autorelease pool, and Swift returns autoreleased objects.
    autoreleasepool!(decode(&function()))
}

fn call_with<T: DeserializeOwned>(
    argument: &impl Serialize,
    function: impl FnOnce(&SRString) -> SRString,
) -> Result<T, CalendarError> {
    let json = serde_json::to_string(argument)
        .map_err(|error| CalendarError::new(ErrorCode::Internal, error.to_string()))?;
    call(|| function(&json.as_str().into()))
}

fn decode<T: DeserializeOwned>(json: &str) -> Result<T, CalendarError> {
    match serde_json::from_str(json) {
        Ok(Reply::Ok(value)) => Ok(value),
        Ok(Reply::Error(error)) => Err(error),
        Err(error) => Err(CalendarError::new(ErrorCode::Internal, error.to_string())),
    }
}

#[cfg(test)]
mod tests {
    use deskloom_core::calendar::{
        Alert, Due, EventChanges, EventSpan, EventTime, Moment, ReadOnly, Recurrence,
        RecurrenceWeekday, Repeat, Repeats, SetTo,
    };

    use super::*;

    #[test]
    fn decodes_timed_all_day_floating_and_fixed_offset_events() {
        let events: Vec<Event> = decode(
            r#"{"ok":[
                {"id":"1","externalId":"a","title":"회의","calendarName":"업무","isDetached":true,"isRecurring":true,
                 "time":{"kind":"timed","start":"2026-03-10T05:00:00Z","end":"2026-03-10T06:00:00Z","timeZone":"Asia/Seoul"},
                 "occurrenceDate":"2026-03-09T01:00:00Z","url":"https://exam.example/a"},
                {"id":"2","externalId":null,"title":"휴가","calendarName":"개인","isDetached":false,"isRecurring":false,
                 "time":{"kind":"allDay","firstDay":"2026-03-10","lastDay":"2026-03-12"},
                 "occurrenceDate":"2026-03-10"},
                {"id":"3","externalId":"c","title":"약","calendarName":"개인","isDetached":false,"isRecurring":false,
                 "time":{"kind":"timed","start":"2026-03-11T00:00:00Z","end":"2026-03-11T00:30:00Z","timeZone":null},
                 "occurrenceDate":"2026-03-11T09:00:00"},
                {"id":"4","externalId":"d","title":"통화","calendarName":"업무","isDetached":false,"isRecurring":false,
                 "time":{"kind":"timed","start":"2026-03-12T00:00:00Z","end":"2026-03-12T00:30:00Z","timeZone":"GMT+0900"},
                 "occurrenceDate":"2026-03-12T00:00:00Z"}
            ]}"#,
        )
        .unwrap();

        assert_eq!(
            events[0],
            Event {
                id: "1".into(),
                external_id: Some("a".into()),
                title: "회의".into(),
                calendar_name: "업무".into(),
                time: EventTime::Timed {
                    start: "2026-03-10T05:00:00Z".parse().unwrap(),
                    end: "2026-03-10T06:00:00Z".parse().unwrap(),
                    time_zone: Some("Asia/Seoul".into()),
                },
                occurrence_date: Moment::Instant("2026-03-09T01:00:00Z".parse().unwrap()),
                is_detached: true,
                is_recurring: true,
                url: Some("https://exam.example/a".into()),
            }
        );
        assert_eq!(events[1].external_id, None);
        assert_eq!(events[1].url, None);
        assert_eq!(
            events[1].time,
            EventTime::AllDay {
                first_day: "2026-03-10".parse().unwrap(),
                last_day: "2026-03-12".parse().unwrap(),
            }
        );
        assert_eq!(
            events[1].occurrence_date,
            Moment::Day("2026-03-10".parse().unwrap())
        );
        assert!(matches!(
            events[2].time,
            EventTime::Timed {
                time_zone: None,
                ..
            }
        ));
        assert_eq!(
            events[2].occurrence_date,
            Moment::Floating("2026-03-11T09:00:00".parse().unwrap())
        );
        assert_eq!(
            events[3].time,
            EventTime::Timed {
                start: "2026-03-12T00:00:00Z".parse().unwrap(),
                end: "2026-03-12T00:30:00Z".parse().unwrap(),
                time_zone: Some("GMT+0900".into()),
            }
        );
    }

    #[test]
    fn decodes_the_details_of_an_event() {
        let details: EventDetails = decode(
            r#"{"ok":{
                "event":{"id":"1","externalId":"a","title":"회의","calendarName":"업무","isDetached":false,"isRecurring":true,
                    "time":{"kind":"allDay","firstDay":"2026-03-10","lastDay":"2026-03-10"},"occurrenceDate":"2026-03-10"},
                "calendarId":"c","location":"본관",
                "recurrence":{"every":"monthly","interval":2,"weekdays":[{"weekday":2,"week":-1}],"monthDays":[],"months":[],
                    "hasMore":false,"until":"2026-12-31"},
                "alerts":[{"kind":"offset","seconds":-600},{"kind":"at","at":"2026-03-09T00:00:00Z"},{"kind":"place"}],
                "readOnly":"attendees"
            }}"#,
        )
        .unwrap();

        assert_eq!(details.event.id, "1");
        assert_eq!(details.location.as_deref(), Some("본관"));
        assert_eq!((&details.notes, &details.link), (&None, &None));
        assert_eq!(details.read_only, Some(ReadOnly::Attendees));
        assert_eq!(
            details.recurrence,
            Some(Recurrence {
                every: Repeat::Monthly,
                interval: 2,
                weekdays: vec![RecurrenceWeekday {
                    weekday: 2,
                    week: -1
                }],
                month_days: vec![],
                months: vec![],
                has_more: false,
                until: Some("2026-12-31".parse().unwrap()),
                count: None,
            })
        );
        assert_eq!(
            details.alerts,
            [
                Alert::Offset { seconds: -600 },
                Alert::At {
                    at: "2026-03-09T00:00:00Z".parse().unwrap()
                },
                Alert::Place,
            ]
        );
    }

    #[test]
    fn decodes_reminders_with_each_kind_of_due_date() {
        let reminders: Vec<Reminder> = decode(
            r#"{"ok":[
                {"id":"1","externalId":"a","title":"가","listName":"할 일","due":null,"isRecurring":false},
                {"id":"2","externalId":"b","title":"나","listName":"할 일","due":{"kind":"date","date":"2026-03-10"},"isRecurring":true},
                {"id":"3","externalId":"c","title":"다","listName":"할 일","due":{"kind":"dateTime","at":"2026-03-10T00:00:00Z","timeZone":"Asia/Seoul"},"isRecurring":false}
            ]}"#,
        )
        .unwrap();
        assert_eq!(reminders[1].id, "2");
        assert!(reminders[1].is_recurring);
        let dues: Vec<_> = reminders.into_iter().map(|r| r.due).collect();
        assert_eq!(
            dues,
            [
                None,
                Some(Due::Date {
                    date: "2026-03-10".parse().unwrap()
                }),
                Some(Due::DateTime {
                    at: "2026-03-10T00:00:00Z".parse().unwrap(),
                    time_zone: Some("Asia/Seoul".into())
                }),
            ]
        );
    }

    #[test]
    fn typed_errors_keep_their_code_and_unreadable_replies_become_internal_errors() {
        let error = decode::<Access>(r#"{"error":{"code":"notAuthorized","message":"no"}}"#);
        assert_eq!(
            error,
            Err(CalendarError::new(ErrorCode::NotAuthorized, "no"))
        );

        for reply in ["", "{}", r#"{"ok":{"events":"maybe"}}"#] {
            let error = decode::<Access>(reply).unwrap_err();
            assert_eq!(error.code, ErrorCode::Internal, "{reply:?}");
        }
    }

    #[test]
    fn requests_have_the_json_shape_the_swift_side_reads() {
        let range = EventRange::new(
            "2026-03-10T00:00:00.500Z".parse().unwrap(),
            "2026-03-17T00:00:00Z".parse().unwrap(),
        )
        .unwrap();
        assert_eq!(
            serde_json::to_string(&range).unwrap(),
            r#"{"start":"2026-03-10T00:00:00Z","end":"2026-03-17T00:00:00Z"}"#
        );
        let reminder = NewReminder::new(
            "우유",
            Some(Due::DateTime {
                at: "2026-03-10T00:00:00.123Z".parse().unwrap(),
                time_zone: Some("Asia/Seoul".into()),
            }),
        )
        .unwrap()
        .in_list(Some("a".into()))
        .repeating(Some(Repeat::Weekly))
        .unwrap();
        assert_eq!(
            serde_json::to_string(&reminder).unwrap(),
            r#"{"title":"우유","due":{"kind":"dateTime","at":"2026-03-10T00:00:00Z","timeZone":"Asia/Seoul"},"listId":"a","repeats":"weekly"}"#
        );
        assert_eq!(
            serde_json::to_string(&AccessKind::Reminders).unwrap(),
            r#""reminders""#
        );
        let seen = Reminder {
            id: "1".into(),
            external_id: None,
            title: "우유".into(),
            list_name: "집".into(),
            due: None,
            is_recurring: true,
        };
        let change = SeenReminder {
            seen: &seen,
            completed: true,
        };
        assert_eq!(
            serde_json::to_string(&change).unwrap(),
            r#"{"seen":{"id":"1","externalId":null,"title":"우유","listName":"집","due":null,"isRecurring":true},"completed":true}"#
        );
    }

    #[test]
    fn new_events_have_the_json_shape_the_swift_side_reads() {
        let timed = NewEvent::new(
            "회의",
            EventTime::Timed {
                start: "2026-03-10T14:00:00.500Z".parse().unwrap(),
                end: "2026-03-10T15:00:00Z".parse().unwrap(),
                time_zone: Some("Asia/Seoul".into()),
            },
        )
        .unwrap()
        .in_calendar(Some("a".into()));
        assert_eq!(
            serde_json::to_string(&timed).unwrap(),
            r#"{"title":"회의","time":{"kind":"timed","start":"2026-03-10T14:00:00Z","end":"2026-03-10T15:00:00Z","timeZone":"Asia/Seoul"},"calendarId":"a","location":null,"notes":null,"url":null,"repeats":null,"alert":null}"#
        );
        let all_day = NewEvent::new(
            "시험",
            EventTime::AllDay {
                first_day: "2026-03-10".parse().unwrap(),
                last_day: "2026-03-12".parse().unwrap(),
            },
        )
        .unwrap()
        .with_location(Some("본관".into()))
        .with_notes(Some("메모".into()))
        .with_url(Some("https://example.com".into()))
        .unwrap()
        .repeating(Some(Repeats {
            every: Repeat::Weekly,
            until: Some("2026-06-30".parse().unwrap()),
        }))
        .unwrap()
        .with_alert(Some(-600));
        assert_eq!(
            serde_json::to_string(&all_day).unwrap(),
            r#"{"title":"시험","time":{"kind":"allDay","firstDay":"2026-03-10","lastDay":"2026-03-12"},"calendarId":null,"location":"본관","notes":"메모","url":"https://example.com","repeats":{"every":"weekly","until":"2026-06-30"},"alert":-600}"#
        );
    }

    #[test]
    fn changes_of_an_event_have_the_json_shape_the_swift_side_reads() {
        let seen: EventDetails = decode(
            r#"{"ok":{"event":{"id":"1","title":"회의","calendarName":"업무","isDetached":false,"isRecurring":true,
                "time":{"kind":"allDay","firstDay":"2026-03-10","lastDay":"2026-03-10"},"occurrenceDate":"2026-03-10",
                "url":"https://exam.example/a"},"calendarId":"c",
                "recurrence":{"every":"daily","interval":1,"weekdays":[],"monthDays":[],"months":[],"hasMore":false},
                "alerts":[{"kind":"offset","seconds":-600}]}}"#,
        )
        .unwrap();
        let written = concat!(
            r#""seen":{"event":{"id":"1","externalId":null,"title":"회의","calendarName":"업무","#,
            r#""time":{"kind":"allDay","firstDay":"2026-03-10","lastDay":"2026-03-10"},"#,
            r#""occurrenceDate":"2026-03-10","isDetached":false,"isRecurring":true},"calendarId":"c","#,
            r#""location":null,"notes":null,"link":null,"recurrence":{"every":"daily","interval":1,"#,
            r#""weekdays":[],"monthDays":[],"months":[],"hasMore":false,"until":null,"count":null},"#,
            r#""alerts":[{"kind":"offset","seconds":-600}],"readOnly":null},"span":"future""#
        );
        let changes = EventChanges {
            title: Some("점검".into()),
            notes: Some("".into()),
            repeats: Some(SetTo { to: None }),
            alert: Some(SetTo { to: Some(0) }),
            ..Default::default()
        };
        let edit = EventEdit::new(seen.clone(), EventSpan::Future, changes).unwrap();
        assert_eq!(
            serde_json::to_string(&edit).unwrap(),
            format!(
                r#"{{{written},"changes":{{"title":"점검","time":null,"calendarId":null,"location":null,"notes":"","repeats":{{"to":null}},"alert":{{"to":0}}}}}}"#
            )
        );
        let deletion = EventDeletion::new(seen, EventSpan::Future).unwrap();
        assert_eq!(
            serde_json::to_string(&deletion).unwrap(),
            format!("{{{written}}}")
        );
    }

    #[test]
    fn decodes_reminder_lists() {
        let lists: Vec<ReminderList> =
            decode(r#"{"ok":[{"id":"1","name":"할 일","account":"iCloud","isDefault":true}]}"#)
                .unwrap();
        assert_eq!(lists[0].name, "할 일");
        assert!(lists[0].is_default);
    }

    /// Goes through the real Swift library. The request is unreadable, so EventKit is not reached.
    #[test]
    fn swift_answers_an_unreadable_request_with_a_typed_error() {
        let error = call_with::<Vec<Event>>(&"읽을 수 없음", |json| unsafe {
            deskloom_events(json)
        })
        .unwrap_err();
        assert_eq!(error.code, ErrorCode::InvalidInput);
        let error = call_with::<EventDetails>(&"읽을 수 없음", |json| unsafe {
            deskloom_event_details(json)
        })
        .unwrap_err();
        assert_eq!(error.code, ErrorCode::InvalidInput);
        let error = call_with::<Event>(&"읽을 수 없음", |json| unsafe {
            deskloom_add_event(json)
        })
        .unwrap_err();
        assert_eq!(error.code, ErrorCode::InvalidInput);
        let error = call_with::<()>(&"읽을 수 없음", |json| unsafe {
            deskloom_edit_event(json)
        })
        .unwrap_err();
        assert_eq!(error.code, ErrorCode::InvalidInput);
        let error = call_with::<()>(&"읽을 수 없음", |json| unsafe {
            deskloom_delete_event(json)
        })
        .unwrap_err();
        assert_eq!(error.code, ErrorCode::InvalidInput);
        let error = call_with::<()>(&"읽을 수 없음", |json| unsafe {
            deskloom_set_reminder_completed(json)
        })
        .unwrap_err();
        assert_eq!(error.code, ErrorCode::InvalidInput);
        let error = call_with::<()>(&"읽을 수 없음", |json| unsafe {
            deskloom_delete_reminder(json)
        })
        .unwrap_err();
        assert_eq!(error.code, ErrorCode::InvalidInput);
    }
}
