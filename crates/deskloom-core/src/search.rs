//! Search over memos, todos, events and reminders. It reads the sources on each call and keeps
//! nothing. It never asks for calendar or reminder access.
//!
//! A query matches when each of its words is in the item, whatever the case or Unicode form.

use std::cmp::Reverse;
use std::collections::{HashMap, HashSet};

use chrono::{DateTime, FixedOffset, NaiveDate, NaiveTime, TimeDelta, Utc};
use serde::Serialize;
use unicode_normalization::UnicodeNormalization;

use crate::calendar::{AccessStatus, CalendarProvider, Event, EventRange, EventTime, Reminder};
use crate::memo::{Memo, MemoStore};
use crate::todo::TodoStore;

/// How many hits of one kind are returned.
const LIMIT: usize = 50;
/// Events are searched this far back and this far ahead.
const EVENT_DAYS: i64 = 365;
/// Characters of a snippet, and how many of them come before the match.
const SNIPPET: usize = 100;
const LEAD: usize = 20;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Group<T> {
    /// The first [`LIMIT`] matches.
    pub hits: Vec<T>,
    /// How many items match.
    pub total: usize,
    /// How many files of this kind could not be read.
    pub unreadable: usize,
    /// The source could not be read at all.
    pub failed: bool,
}

impl<T> Default for Group<T> {
    fn default() -> Self {
        Self {
            hits: Vec::new(),
            total: 0,
            unreadable: 0,
            failed: false,
        }
    }
}

impl<T> Group<T> {
    fn new(mut hits: Vec<T>, unreadable: usize) -> Self {
        let total = hits.len();
        hits.truncate(LIMIT);
        Self {
            hits,
            total,
            unreadable,
            failed: false,
        }
    }

    fn failed() -> Self {
        Self {
            failed: true,
            ..Self::default()
        }
    }
}

#[derive(Debug, Default, Serialize)]
pub struct FileResults {
    /// Newest first.
    pub memos: Group<MemoHit>,
    /// Open ones by due day, then done ones, the last completed first.
    pub todos: Group<TodoHit>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoHit {
    pub id: String,
    pub revision: String,
    /// Other files have the same id.
    pub duplicate_id: bool,
    /// The title, or else the first line. Empty for an empty memo.
    pub title: String,
    /// The part of the body or summary that matches, or the start of the body.
    pub snippet: String,
    pub category: Option<String>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Serialize)]
pub struct TodoHit {
    pub id: String,
    pub title: String,
    /// `YYYY-MM-DD`
    pub due: Option<String>,
    pub done: bool,
}

#[derive(Debug, Default, Serialize)]
pub struct CalendarResults {
    /// Upcoming ones first, then past ones, the latest first. A series appears once.
    pub events: Group<Event>,
    /// Incomplete ones only.
    pub reminders: Group<Reminder>,
}

/// The words of a query, in the form that texts are compared in.
struct Words(Vec<String>);

impl Words {
    fn new(query: &str) -> Self {
        Self(fold(query).split_whitespace().map(str::to_owned).collect())
    }

    fn all_in(&self, texts: &[&str]) -> bool {
        let texts: Vec<_> = texts.iter().map(|text| fold(text)).collect();
        let has = |word: &String| texts.iter().any(|text| text.contains(word.as_str()));
        self.0.iter().all(has)
    }
}

fn fold(text: &str) -> String {
    let lower = text.nfc().flat_map(char::to_lowercase);
    // The Greek sigma has another form at the end of a word.
    lower.map(|c| if c == 'ς' { 'σ' } else { c }).collect()
}

/// The text as it is shown: composed, on one line.
fn line(text: &str) -> String {
    let composed: String = text.nfc().collect();
    composed.split_whitespace().collect::<Vec<_>>().join(" ")
}

pub fn search_files(query: &str, memos: &MemoStore, todos: &TodoStore) -> FileResults {
    let words = Words::new(query);
    if words.0.is_empty() {
        return FileResults::default();
    }
    FileResults {
        memos: search_memos(&words, memos),
        todos: search_todos(&words, todos),
    }
}

fn search_memos(words: &Words, store: &MemoStore) -> Group<MemoHit> {
    let Ok(loaded) = store.load() else {
        return Group::failed();
    };
    let mut ids = HashMap::new();
    for memo in &loaded.items {
        *ids.entry(memo.id()).or_insert(0) += 1;
    }
    let mut found: Vec<&Memo> = loaded
        .items
        .iter()
        .filter(|memo| {
            words.all_in(&[
                memo.title.as_deref().unwrap_or_default(),
                &memo.body,
                memo.category.as_deref().unwrap_or_default(),
                memo.summary.as_deref().unwrap_or_default(),
            ])
        })
        .collect();
    found.sort_by_key(|memo| Reverse(memo.updated_at()));
    let total = found.len();
    // Only for the hits that are returned.
    let hits = found.into_iter().take(LIMIT).map(|memo| {
        let title = memo
            .title
            .as_deref()
            .or_else(|| memo.body.lines().find(|text| !text.trim().is_empty()));
        let title = line(title.unwrap_or_default());
        let body = line(&memo.body);
        let snippet = excerpt(words, &body)
            .or_else(|| excerpt(words, &line(memo.summary.as_deref()?)))
            .unwrap_or_else(|| cut(&body, 0));
        MemoHit {
            id: memo.id().to_owned(),
            revision: memo.revision(),
            duplicate_id: ids[memo.id()] > 1,
            snippet: if snippet == title {
                String::new()
            } else {
                snippet
            },
            title,
            category: memo.category.clone(),
            updated_at: memo.updated_at(),
        }
    });
    Group {
        hits: hits.collect(),
        total,
        unreadable: loaded.failures.len(),
        failed: false,
    }
}

/// The part of `text` around the first word that is in it.
fn excerpt(words: &Words, text: &str) -> Option<String> {
    let folded = fold(text);
    let at = words.0.iter().filter_map(|word| folded.find(word)).min()?;
    // Lowercasing can change the length, so count characters of `text` up to the match.
    let mut length = 0;
    let before = text.chars().take_while(|c| {
        length += c.to_lowercase().map(char::len_utf8).sum::<usize>();
        length <= at
    });
    Some(cut(text, before.count().saturating_sub(LEAD)))
}

/// [`SNIPPET`] characters from the `start`th, with marks where text is left out.
fn cut(text: &str, start: usize) -> String {
    let mut rest = text.chars().skip(start);
    let part: String = rest.by_ref().take(SNIPPET).collect();
    let head = if start > 0 { "…" } else { "" };
    let tail = if rest.next().is_some() { "…" } else { "" };
    format!("{head}{part}{tail}")
}

fn search_todos(words: &Words, store: &TodoStore) -> Group<TodoHit> {
    let Ok(loaded) = store.load() else {
        return Group::failed();
    };
    let mut found = loaded.items;
    found.retain(|todo| words.all_in(&[&todo.title]));
    found.sort_by_key(|todo| {
        let done = todo.completed_at;
        let due = (todo.due.is_none(), todo.due);
        (done.is_some(), Reverse(done), due, todo.created_at())
    });
    let hits = found.into_iter().map(|todo| TodoHit {
        id: todo.id().to_string(),
        title: line(&todo.title),
        due: todo.due.map(|due| due.to_string()),
        done: todo.completed_at.is_some(),
    });
    Group::new(hits.collect(), loaded.failures.len())
}

/// Reads only what the app has full access to, and leaves the rest empty.
pub fn search_calendar(
    query: &str,
    provider: &dyn CalendarProvider,
    now: DateTime<FixedOffset>,
) -> CalendarResults {
    let words = Words::new(query);
    if words.0.is_empty() {
        return CalendarResults::default();
    }
    let Ok(access) = provider.access() else {
        return CalendarResults {
            events: Group::failed(),
            reminders: Group::failed(),
        };
    };
    let mut results = CalendarResults::default();
    if access.events == AccessStatus::FullAccess {
        results.events = search_events(&words, provider, now);
    }
    if access.reminders == AccessStatus::FullAccess {
        results.reminders = match provider.incomplete_reminders() {
            Ok(mut reminders) => {
                reminders.retain(|reminder| words.all_in(&[&reminder.title]));
                Group::new(reminders, 0)
            }
            Err(_) => Group::failed(),
        };
    }
    results
}

fn search_events(
    words: &Words,
    provider: &dyn CalendarProvider,
    now: DateTime<FixedOffset>,
) -> Group<Event> {
    let span = TimeDelta::days(EVENT_DAYS);
    let now_utc = now.to_utc();
    let events =
        EventRange::new(now_utc - span, now_utc + span).and_then(|range| provider.events(&range));
    let Ok(mut events) = events else {
        return Group::failed();
    };
    events.retain(|event| words.all_in(&[&event.title]));

    let today = now.date_naive();
    let midnight = |day: NaiveDate| {
        let local = day.and_time(NaiveTime::MIN) - *now.offset();
        local.and_utc()
    };
    // Past events come after upcoming ones, the latest first.
    let order = |event: &Event| {
        let (start, is_past) = match event.time {
            EventTime::Timed { start, end, .. } => (start, end < now_utc),
            EventTime::AllDay {
                first_day,
                last_day,
            } => (midnight(first_day), last_day < today),
        };
        let seconds = start.timestamp();
        (is_past, if is_past { -seconds } else { seconds })
    };
    events.sort_by_key(order);

    // The first of a series in this order is its next occurrence, or else its latest.
    let mut series = HashSet::new();
    events.retain(|event| match &event.external_id {
        Some(id) if event.is_recurring => series.insert((id.clone(), event.calendar_name.clone())),
        _ => true,
    });
    Group::new(events, 0)
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::Path;

    use super::*;
    use crate::calendar::{
        Access, AccessKind, CalendarError, ErrorCode, EventCalendar, EventDeletion, EventDetails,
        EventEdit, Moment, NewEvent, NewReminder, ReminderList,
    };
    use crate::fake::FakeCalendar;

    fn at(text: &str) -> DateTime<Utc> {
        text.parse().unwrap()
    }

    fn now() -> DateTime<FixedOffset> {
        "2026-03-10T09:00:00+09:00".parse().unwrap()
    }

    fn write_memo(root: &Path, name: &str, text: &str) {
        fs::create_dir_all(root.join("memos")).unwrap();
        fs::write(root.join("memos").join(name), text).unwrap();
    }

    fn files(root: &Path, query: &str) -> FileResults {
        search_files(query, &MemoStore::new(root), &TodoStore::new(root))
    }

    fn memo_ids(root: &Path, query: &str) -> Vec<String> {
        let hits = files(root, query).memos.hits;
        hits.into_iter().map(|hit| hit.id).collect()
    }

    #[test]
    fn every_word_must_be_in_the_title_body_category_or_summary() {
        let root = tempfile::tempdir().unwrap();
        write_memo(
            root.path(),
            "a.md",
            "---\nid: a\ntitle: Dentist\ncategory: 건강\nsummary: 보험 서류\n---\n강남역 근처",
        );
        for query in [
            "dentist",
            "건강",
            "서류",
            "강남",
            "DENT 강남 보험 건강",
            "  ",
        ] {
            let expected: &[&str] = if query.trim().is_empty() { &[] } else { &["a"] };
            assert_eq!(memo_ids(root.path(), query), expected, "{query:?}");
        }
        assert!(memo_ids(root.path(), "강남 우유").is_empty());
    }

    #[test]
    fn korean_is_found_whether_it_or_the_query_is_decomposed() {
        // "치과" as one code point for each syllable, and as separate letters.
        let composed = "\u{ce58}\u{acfc}";
        let decomposed = "\u{110e}\u{1175}\u{1100}\u{116a}";
        for (stored, query) in [(decomposed, composed), (composed, decomposed)] {
            let root = tempfile::tempdir().unwrap();
            write_memo(root.path(), "a.md", &format!("{stored} 예약"));
            TodoStore::new(root.path())
                .add(stored, None, None, at("2026-03-01T00:00:00Z"))
                .unwrap();

            let results = files(root.path(), query);

            assert_eq!(results.memos.total, 1, "{query:?}");
            assert_eq!(results.memos.hits[0].title, "\u{ce58}\u{acfc} 예약");
            assert_eq!(results.todos.total, 1, "{query:?}");
        }
    }

    #[test]
    fn the_snippet_shows_the_match_deep_in_a_body() {
        let root = tempfile::tempdir().unwrap();
        let body = format!(
            "제목 줄\n\n{}İ 여기 Needle 있음 {}",
            "가".repeat(200),
            "나".repeat(200)
        );
        write_memo(root.path(), "a.md", &body);

        let hit = &files(root.path(), "needle").memos.hits[0];

        assert_eq!(hit.title, "제목 줄");
        let expected = format!(
            "…{}İ 여기 Needle 있음 {}…",
            "가".repeat(15),
            "나".repeat(70)
        );
        assert_eq!(hit.snippet, expected);
    }

    #[test]
    fn a_match_in_the_summary_only_shows_the_summary() {
        let root = tempfile::tempdir().unwrap();
        write_memo(
            root.path(),
            "a.md",
            "---\nsummary: 우유 사기\n---\n제목\n본문",
        );

        assert_eq!(
            files(root.path(), "우유").memos.hits[0].snippet,
            "우유 사기"
        );
    }

    #[test]
    fn done_todos_are_found_after_open_ones() {
        let root = tempfile::tempdir().unwrap();
        let store = TodoStore::new(root.path());
        let now = at("2026-03-01T00:00:00Z");
        let done = store.add("우유 사기", None, None, now).unwrap();
        store.complete(done.id(), now).unwrap();
        store.add("우유 버리기", None, None, now).unwrap();
        store.add("빵", None, None, now).unwrap();

        let hits = files(root.path(), "우유").todos.hits;

        let found: Vec<_> = hits.iter().map(|h| (h.title.as_str(), h.done)).collect();
        assert_eq!(found, [("우유 버리기", false), ("우유 사기", true)]);
    }

    #[test]
    fn only_the_first_hits_are_returned_with_the_count_of_all() {
        let root = tempfile::tempdir().unwrap();
        for number in 0..51 {
            write_memo(root.path(), &format!("{number}.md"), "우유");
        }

        let memos = files(root.path(), "우유").memos;

        assert_eq!((memos.hits.len(), memos.total), (50, 51));
    }

    #[test]
    fn what_cannot_be_read_is_reported_and_the_rest_is_searched() {
        let root = tempfile::tempdir().unwrap();
        write_memo(root.path(), "a.md", "우유");
        fs::write(root.path().join("memos/b.md"), [0xff]).unwrap();
        // A file where the folder should be.
        fs::write(root.path().join("todos"), "").unwrap();

        let results = files(root.path(), "우유");

        assert_eq!((results.memos.total, results.memos.unreadable), (1, 1));
        assert!(!results.memos.failed);
        assert!(results.todos.failed);
    }

    fn event(title: &str, start: &str, series: Option<&str>) -> Event {
        Event {
            id: series.unwrap_or(title).to_owned(),
            external_id: series.map(str::to_owned),
            title: title.into(),
            calendar_name: "업무".into(),
            time: EventTime::Timed {
                start: at(start),
                end: at(start),
                time_zone: None,
            },
            occurrence_date: Moment::Instant(at(start)),
            is_detached: false,
            is_recurring: series.is_some(),
            url: None,
        }
    }

    fn calendar(status: AccessStatus, events: Vec<Event>) -> FakeCalendar {
        let access = Access {
            events: status,
            reminders: status,
        };
        FakeCalendar::new(access, events)
    }

    #[test]
    fn events_within_a_year_are_found_upcoming_first_and_a_series_once() {
        let events = vec![
            event("회의 작년", "2025-03-01T00:00:00Z", None),
            event("회의 지난주", "2026-03-03T00:00:00Z", None),
            event("회의 지난달", "2026-02-03T00:00:00Z", None),
            event("회의 매주", "2026-03-04T00:00:00Z", Some("s")),
            event("회의 매주", "2026-03-11T00:00:00Z", Some("s")),
            event("회의 매주", "2026-03-18T00:00:00Z", Some("s")),
            event("회의 다음 달", "2026-04-01T00:00:00Z", None),
            event("회의 내후년", "2028-03-01T00:00:00Z", None),
            event("점심", "2026-03-11T00:00:00Z", None),
        ];
        let provider = calendar(AccessStatus::FullAccess, events);

        let found = search_calendar("회의", &provider, now()).events.hits;

        let titles: Vec<_> = found.iter().map(|event| event.title.as_str()).collect();
        assert_eq!(
            titles,
            ["회의 매주", "회의 다음 달", "회의 지난주", "회의 지난달"]
        );
        assert_eq!(
            found[0].occurrence_date,
            Moment::Instant(at("2026-03-11T00:00:00Z"))
        );
    }

    #[test]
    fn incomplete_reminders_are_found_by_title() {
        let provider = calendar(AccessStatus::FullAccess, vec![]);
        for title in ["우유 사기", "전화"] {
            let reminder = NewReminder::new(title, None).unwrap();
            provider.add_reminder(&reminder).unwrap();
        }

        let found = search_calendar("우유", &provider, now()).reminders;

        assert_eq!(found.hits[0].title, "우유 사기");
        assert_eq!(found.total, 1);
    }

    /// Grants `status`, then fails every read and every request.
    struct Failing(AccessStatus);

    impl CalendarProvider for Failing {
        fn access(&self) -> Result<Access, CalendarError> {
            Ok(Access {
                events: self.0,
                reminders: self.0,
            })
        }
        fn request_access(&self, _: AccessKind) -> Result<AccessStatus, CalendarError> {
            panic!("search must not ask for access");
        }
        fn events(&self, _: &EventRange) -> Result<Vec<Event>, CalendarError> {
            Err(CalendarError::new(ErrorCode::EventKit, ""))
        }
        fn event_details(&self, _: &Event) -> Result<EventDetails, CalendarError> {
            unreachable!()
        }
        fn first_weekday(&self) -> Result<u8, CalendarError> {
            unreachable!()
        }
        fn incomplete_reminders(&self) -> Result<Vec<Reminder>, CalendarError> {
            Err(CalendarError::new(ErrorCode::EventKit, ""))
        }
        fn event_calendars(&self) -> Result<Vec<EventCalendar>, CalendarError> {
            unreachable!()
        }
        fn add_event(&self, _: &NewEvent) -> Result<Event, CalendarError> {
            unreachable!()
        }
        fn edit_event(&self, _: &EventEdit) -> Result<(), CalendarError> {
            unreachable!()
        }
        fn delete_event(&self, _: &EventDeletion) -> Result<(), CalendarError> {
            unreachable!()
        }
        fn reminder_lists(&self) -> Result<Vec<ReminderList>, CalendarError> {
            unreachable!()
        }
        fn add_reminder(&self, _: &NewReminder) -> Result<Reminder, CalendarError> {
            unreachable!()
        }
        fn delete_reminder(&self, _: &Reminder, _: bool) -> Result<(), CalendarError> {
            unreachable!()
        }
        fn set_reminder_completed(&self, _: &Reminder, _: bool) -> Result<(), CalendarError> {
            unreachable!()
        }
    }

    #[test]
    fn without_full_access_nothing_is_read_or_asked() {
        for status in [
            AccessStatus::NotDetermined,
            AccessStatus::Restricted,
            AccessStatus::Denied,
            AccessStatus::WriteOnly,
        ] {
            let results = search_calendar("회의", &Failing(status), now());

            assert_eq!(results.events, Group::default(), "{status:?}");
            assert_eq!(results.reminders, Group::default(), "{status:?}");
        }
    }

    #[test]
    fn a_failed_calendar_read_is_reported() {
        let results = search_calendar("회의", &Failing(AccessStatus::FullAccess), now());

        assert!(results.events.failed);
        assert!(results.reminders.failed);
    }
}
