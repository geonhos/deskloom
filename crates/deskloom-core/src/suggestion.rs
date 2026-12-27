//! What a tidy found in a memo and only suggests: events and goals. JSON files in the `suggestions`
//! folder of the root, one per suggestion, named like a todo. The user's answer is written into the
//! file, which stays, so that a later tidy does not suggest the same thing again.

use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use chrono::{DateTime, NaiveDate, SubsecRound, Utc};
use chrono_tz::Tz;
use uuid::Uuid;

use crate::calendar::{EventTime, LocalTime};
use crate::storage::{
    self, format_timestamp, parse_timestamp, Loaded, StorageError, StorageErrorCode,
};
use crate::todo::{file_name, optional, parse_fields, parse_id, render_fields, required, set};
use crate::todo::{Day, Fields};

/// An appointment that a memo states.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SuggestedEvent {
    pub title: String,
    /// In the time zone of wherever the user is.
    pub start: LocalTime,
    /// The last day, or the time on it. Has a time if `start` has one, and is after it.
    pub end: Option<LocalTime>,
}

impl SuggestedEvent {
    /// How it goes into a calendar of a user in this time zone. Without an end, a timed one lasts for
    /// an hour. `None` if the zone is unknown.
    pub fn event_time(&self, zone: &str) -> Option<EventTime> {
        let zone: Tz = zone.parse().ok()?;
        Some(EventTime::local(self.start, self.end, Some(zone)))
    }

    /// Whether its last day is before `today`, the user's local date.
    pub(crate) fn is_over(&self, today: NaiveDate) -> bool {
        self.end.unwrap_or(self.start).day.0 < today
    }
}

/// Something that the writer of a memo wants to achieve.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SuggestedGoal {
    pub title: String,
    /// The last day, if the memo gives one.
    pub end: Option<Day>,
    /// The name of the exam to pass, if that is the goal.
    pub exam: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Content {
    Event(SuggestedEvent),
    Goal(SuggestedGoal),
}

impl Content {
    /// Whether its last day is before `today`, the user's local date.
    pub(crate) fn is_over(&self, today: NaiveDate) -> bool {
        match self {
            Self::Event(event) => event.is_over(today),
            Self::Goal(goal) => goal.end.is_some_and(|end| end.0 < today),
        }
    }

    pub fn title(&self) -> &str {
        match self {
            Self::Event(event) => &event.title,
            Self::Goal(goal) => &goal.title,
        }
    }

    /// Whether two tidies of one memo surely mean the same thing. An AI can word an event in another
    /// way each time, so there one title may be a longer form of the other. When in doubt they are
    /// not the same, because showing something again is better than hiding something new.
    fn is_same(&self, other: &Self) -> bool {
        match (self, other) {
            (Self::Event(one), Self::Event(other)) => {
                let (title, other_title) = (title_key(&one.title), title_key(&other.title));
                one.start == other.start
                    && (title.contains(&other_title) || other_title.contains(&title))
            }
            (Self::Goal(one), Self::Goal(other)) => match (&one.exam, &other.exam) {
                (Some(exam), Some(other)) => title_key(exam) == title_key(other),
                (None, None) => title_key(&one.title) == title_key(&other.title),
                _ => false,
            },
            _ => false,
        }
    }
}

/// The ids of those in `current`, which are of the newest tidies, that the user has answered already
/// when another tidy suggested them. `answered` are the answered ones of the other tidies. Each of
/// them stands for one suggestion at most, and for one with its very title if there is one.
pub(crate) fn answered_before(current: &[Suggestion], answered: &[Suggestion]) -> HashSet<Uuid> {
    let mut found = HashSet::new();
    for by_title in [true, false] {
        for answered in answered {
            let has_title = |suggestion: &&Suggestion| {
                title_key(suggestion.content.title()) == title_key(answered.content.title())
            };
            let same = || {
                current.iter().filter(|suggestion| {
                    suggestion.memo_id == answered.memo_id
                        && suggestion.content.is_same(&answered.content)
                })
            };
            if same().any(|suggestion| has_title(&suggestion)) != by_title {
                continue;
            }
            let mut left = same().filter(|suggestion| !by_title || has_title(suggestion));
            if let Some(suggestion) = left.find(|suggestion| !found.contains(&suggestion.id)) {
                found.insert(suggestion.id);
            }
        }
    }
    found
}

/// Leaves out the case and the white space.
pub(crate) fn title_key(title: &str) -> String {
    title.to_lowercase().split_whitespace().collect()
}

/// What the user did with a suggestion.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Answer {
    Accepted,
    Dismissed,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Suggestion {
    id: Uuid,
    memo_id: String,
    /// The id of the record of the tidy that made it.
    tidy_id: Uuid,
    created_at: DateTime<Utc>,
    content: Content,
    answer: Option<(Answer, DateTime<Utc>)>,
    /// The file's bytes when it was read or written, for conflict detection.
    disk_data: Vec<u8>,
}

impl Suggestion {
    pub fn id(&self) -> Uuid {
        self.id
    }

    pub fn memo_id(&self) -> &str {
        &self.memo_id
    }

    pub(crate) fn tidy_id(&self) -> Uuid {
        self.tidy_id
    }

    pub fn content(&self) -> &Content {
        &self.content
    }

    /// `None` while it is open.
    pub fn answer(&self) -> Option<Answer> {
        self.answer.map(|(answer, _)| answer)
    }

    /// Oldest first, and of one tidy the events first, by their start.
    pub(crate) fn order(&self) -> impl Ord {
        let start = match &self.content {
            Content::Event(event) => Some(event.start),
            Content::Goal(_) => None,
        };
        (self.created_at, start.is_none(), start, self.id)
    }
}

/// Calls block on file access, so never make them on the UI thread.
#[derive(Debug, Clone)]
pub struct SuggestionStore {
    folder: PathBuf,
}

impl SuggestionStore {
    pub fn new(root: impl AsRef<Path>) -> Self {
        Self {
            folder: root.as_ref().join("suggestions"),
        }
    }

    /// Every suggestion, also the answered ones and those of an older tidy.
    /// [`crate::tidy::TidyStore::suggestions`] has only those that wait for the user.
    pub(crate) fn load(&self) -> Result<Loaded<Suggestion>, StorageError> {
        storage::load(&self.folder, Some("json"), |path| {
            Ok(parse(path, &storage::read(path)?)?.0)
        })
    }

    /// `None` if there is none with this id, for example because its tidy was undone.
    pub fn find(&self, id: Uuid) -> Result<Option<Suggestion>, StorageError> {
        let path = self.path(id);
        storage::reject_symlink(&self.folder)?;
        if fs::symlink_metadata(&path).is_err_and(|error| error.kind() == io::ErrorKind::NotFound) {
            return Ok(None);
        }
        Ok(Some(parse(&path, &storage::read(&path)?)?.0))
    }

    pub(crate) fn create(
        &self,
        content: Content,
        memo_id: &str,
        tidy_id: Uuid,
        now: DateTime<Utc>,
    ) -> Result<(), StorageError> {
        let suggestion = Suggestion {
            id: Uuid::new_v4(),
            memo_id: memo_id.to_owned(),
            tidy_id,
            created_at: now.round_subsecs(3),
            content,
            answer: None,
            disk_data: Vec::new(),
        };
        let data = render(&suggestion, BTreeMap::new());
        storage::create(&self.path(suggestion.id), &data)
    }

    /// Keeps the first answer, and does nothing if there is no such suggestion.
    pub fn answer(&self, id: Uuid, answer: Answer, now: DateTime<Utc>) -> Result<(), StorageError> {
        if self.find(id)?.is_none() {
            return Ok(());
        }
        let path = self.path(id);
        storage::update(&path, |data| {
            let (mut suggestion, fields) = parse(&path, data)?;
            suggestion.answer.get_or_insert((answer, now));
            Ok((render(&suggestion, fields), ()))
        })
    }

    /// Erases an open suggestion, unless it changed after it was loaded. Only for undoing a tidy.
    pub(crate) fn erase(&self, suggestion: &Suggestion) -> Result<(), StorageError> {
        storage::erase(&self.path(suggestion.id), &suggestion.disk_data).map(|_| ())
    }

    fn path(&self, id: Uuid) -> PathBuf {
        self.folder.join(file_name(id))
    }
}

fn parse(path: &Path, data: &[u8]) -> Result<(Suggestion, Fields), StorageError> {
    let invalid = |message: String| StorageError::new(StorageErrorCode::Io, path, message);
    let fields = parse_fields(path, data)?;
    let id = |key| {
        let id: String = required(&fields, key).map_err(invalid)?;
        parse_id(&id).ok_or_else(|| invalid(format!("invalid {key}")))
    };
    let time = |text: String| parse_timestamp(&text).ok_or_else(|| invalid("invalid time".into()));
    let answered_at = |key| {
        let at: Option<String> = optional(&fields, key).map_err(invalid)?;
        at.map(time).transpose()
    };
    let title: String = required(&fields, "title").map_err(invalid)?;
    if title.trim().is_empty() {
        return Err(invalid("the title is empty".into()));
    }
    let end: Option<String> = optional(&fields, "end").map_err(invalid)?;
    let kind: String = required(&fields, "kind").map_err(invalid)?;
    let content = match kind.as_str() {
        "event" => {
            let local = |text: String| {
                let at = LocalTime::parse(&text).filter(|at| at.to_string() == text);
                at.ok_or_else(|| invalid("invalid day or time".into()))
            };
            Content::Event(SuggestedEvent {
                title,
                start: local(required(&fields, "start").map_err(invalid)?)?,
                end: end.map(local).transpose()?,
            })
        }
        "goal" => Content::Goal(SuggestedGoal {
            title,
            end: end
                .map(|text| Day::parse(&text).ok_or_else(|| invalid("invalid day".into())))
                .transpose()?,
            exam: optional(&fields, "exam").map_err(invalid)?,
        }),
        _ => return Err(invalid("unknown kind".into())),
    };
    let accepted = answered_at("acceptedAt")?.map(|at| (Answer::Accepted, at));
    let dismissed = answered_at("dismissedAt")?.map(|at| (Answer::Dismissed, at));
    let suggestion = Suggestion {
        id: id("id")?,
        memo_id: required(&fields, "memoID").map_err(invalid)?,
        tidy_id: id("tidyID")?,
        created_at: time(required(&fields, "createdAt").map_err(invalid)?)?,
        content,
        answer: accepted.or(dismissed),
        disk_data: data.to_vec(),
    };
    if path.file_name() != Some(file_name(suggestion.id).as_ref()) {
        let message = "the file is not named after its id";
        return Err(StorageError::new(
            StorageErrorCode::OutsideRoot,
            path,
            message,
        ));
    }
    Ok((suggestion, fields))
}

fn render(suggestion: &Suggestion, mut fields: Fields) -> Vec<u8> {
    let id = |id: Uuid| Some(id.hyphenated().to_string().to_uppercase());
    set(&mut fields, "id", id(suggestion.id));
    set(&mut fields, "memoID", Some(&suggestion.memo_id));
    set(&mut fields, "tidyID", id(suggestion.tidy_id));
    let created_at = format_timestamp(suggestion.created_at);
    set(&mut fields, "createdAt", Some(created_at));
    match &suggestion.content {
        Content::Event(event) => {
            set(&mut fields, "kind", Some("event"));
            set(&mut fields, "title", Some(&event.title));
            set(&mut fields, "start", Some(event.start.to_string()));
            set(&mut fields, "end", event.end.map(|end| end.to_string()));
        }
        Content::Goal(goal) => {
            set(&mut fields, "kind", Some("goal"));
            set(&mut fields, "title", Some(&goal.title));
            set(&mut fields, "end", goal.end.map(|end| end.to_string()));
            set(&mut fields, "exam", goal.exam.as_ref());
        }
    }
    if let Some((answer, at)) = suggestion.answer {
        let key = match answer {
            Answer::Accepted => "acceptedAt",
            Answer::Dismissed => "dismissedAt",
        };
        set(&mut fields, key, Some(format_timestamp(at)));
    }
    render_fields(&fields)
}
