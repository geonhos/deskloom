//! Goals as JSON files in the `goals` folder of the root, one per goal with its tasks inside, so
//! that approving a plan is one atomic write.
//!
//! A file is a goal only if it is named `<id>.json` after the `id` inside it, written in upper
//! case, like a todo. A deleted goal's file moves to the `goals-trash` folder of the root. That is
//! not the `trash` folder, where every `.json` file is a todo, also for older versions of the app.

use std::collections::BTreeMap;
use std::ffi::{OsStr, OsString};
use std::fmt;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use chrono::{DateTime, Datelike, Days, NaiveDate, SubsecRound, TimeZone, Utc, Weekday};
use serde_json::value::RawValue;
use uuid::Uuid;

use crate::storage::{
    self, format_timestamp, parse_timestamp, Loaded, StorageError, StorageErrorCode,
};
use crate::todo::{file_name, optional, parse_fields, parse_id, render_fields, required, set};
use crate::todo::{Day, Fields};

/// The most weeks that one plan can cover.
pub const MAX_WEEKS: usize = 53;

/// What the user enters about a goal.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GoalDetails {
    pub title: String,
    /// The last day.
    pub end: Day,
}

impl GoalDetails {
    /// With a trimmed title.
    pub(crate) fn checked(&self) -> Result<Self, GoalError> {
        Ok(Self {
            title: trimmed(&self.title)?,
            end: self.end,
        })
    }
}

/// A task that is not saved yet, or the new values of one that is.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NewTask {
    /// The Monday of the week.
    pub week: Day,
    pub title: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Task {
    id: Uuid,
    week: Day,
    title: String,
    completed_at: Option<DateTime<Utc>>,
}

impl Task {
    fn new(task: &NewTask, end: Day) -> Result<Self, GoalError> {
        check_week(task.week, end)?;
        Ok(Self {
            id: Uuid::new_v4(),
            week: task.week,
            title: trimmed(&task.title)?,
            completed_at: None,
        })
    }

    pub fn id(&self) -> Uuid {
        self.id
    }

    /// The Monday of the week.
    pub fn week(&self) -> Day {
        self.week
    }

    pub fn title(&self) -> &str {
        &self.title
    }

    pub fn completed_at(&self) -> Option<DateTime<Utc>> {
        self.completed_at
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Goal {
    id: Uuid,
    created_at: DateTime<Utc>,
    details: GoalDetails,
    tasks: Vec<Task>,
    /// The file's bytes when it was read or written, for conflict detection.
    disk_data: Vec<u8>,
}

impl Goal {
    pub fn id(&self) -> Uuid {
        self.id
    }

    pub fn created_at(&self) -> DateTime<Utc> {
        self.created_at
    }

    pub fn details(&self) -> &GoalDetails {
        &self.details
    }

    /// In the order of the file.
    pub fn tasks(&self) -> &[Task] {
        &self.tasks
    }

    /// An opaque token for the bytes this goal was read from, like [`crate::memo::Memo::revision`].
    /// Any change of the goal or one of its tasks changes it.
    pub fn revision(&self) -> String {
        storage::revision(file_name(self.id).as_ref(), &self.disk_data)
    }

    /// An opaque token for what a plan is made from: the details and each task's id, week and
    /// title. Completing a task does not change it, and neither do keys that this version does not
    /// know.
    pub fn plan_token(&self) -> String {
        let details = &self.details;
        let tasks: Vec<_> = self
            .tasks
            .iter()
            .map(|task| (id_text(task.id), task.week.to_string(), &task.title))
            .collect();
        let seen = (&details.title, details.end.to_string(), tasks);
        let data = serde_json::to_vec(&seen).expect("strings and numbers are always valid JSON");
        storage::revision(file_name(self.id).as_ref(), &data)
    }
}

/// A goal whose file is in the `goals-trash` folder.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TrashedGoal {
    goal: Goal,
    file_name: OsString,
}

impl TrashedGoal {
    pub fn goal(&self) -> &Goal {
        &self.goal
    }

    /// The token of the file in the trash. It differs from that of the goal.
    pub fn revision(&self) -> String {
        storage::revision(&self.file_name, &self.goal.disk_data)
    }

    /// Unknown for a file that something else put into the folder.
    pub fn deleted_at(&self) -> Option<DateTime<Utc>> {
        storage::split_trash_name(&self.file_name).map(|(at, _)| at)
    }
}

/// One week of a plan.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PlanWeek {
    /// The Monday, also if today is later in the week.
    pub start: Day,
    /// The Sunday, or the last day of the goal if that is earlier.
    pub end: Day,
}

/// The weeks from today to the end date. The current week counts only if today is Monday to
/// Thursday or the end date is in it. Otherwise the plan starts next Monday.
pub fn plan_weeks(today: NaiveDate, end: Day) -> Result<Vec<PlanWeek>, GoalError> {
    if end.0 < today {
        return Err(GoalError::EndPassed);
    }
    let last = monday(end.0);
    let mut start = monday(today);
    if today.weekday().num_days_from_monday() > 3 && start != last {
        start = start + Days::new(7);
    }
    let weeks: Vec<_> = start
        .iter_weeks()
        .take_while(|start| *start <= last)
        .take(MAX_WEEKS + 1)
        .map(|start| PlanWeek {
            start: Day(start),
            end: end.min(Day(start + Days::new(6))),
        })
        .collect();
    if weeks.len() > MAX_WEEKS {
        return Err(GoalError::TooManyWeeks);
    }
    Ok(weeks)
}

/// A task for the today screen.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TodayTask {
    pub goal_id: Uuid,
    pub goal_title: String,
    pub task: Task,
    /// Open since an earlier week.
    pub is_carried_over: bool,
}

/// Open tasks of earlier weeks (oldest week first), open tasks of this week, then tasks completed
/// today (first completed first), where days are those of `zone`. Tasks of later weeks are left out,
/// even if they were completed today. Ties are ordered by the goal's end, its creation and its id,
/// then as in its file.
pub fn today_tasks<Z: TimeZone>(goals: &[Goal], now: DateTime<Utc>, zone: &Z) -> Vec<TodayTask> {
    let day = |at: DateTime<Utc>| at.with_timezone(zone).date_naive();
    let today = day(now);
    let this_week = Day(monday(today));
    let mut ranked = Vec::new();
    for goal in goals {
        for (index, task) in goal.tasks.iter().enumerate() {
            let is_done = match task.completed_at {
                _ if task.week > this_week => continue,
                Some(completed) if day(completed) != today => continue,
                completed => completed.is_some(),
            };
            let week = (!is_done).then_some(task.week);
            let of_goal = (goal.details.end, goal.created_at, goal.id, index);
            let today_task = TodayTask {
                goal_id: goal.id,
                goal_title: goal.details.title.clone(),
                task: task.clone(),
                is_carried_over: !is_done && task.week < this_week,
            };
            ranked.push(((is_done, week, task.completed_at, of_goal), today_task));
        }
    }
    ranked.sort_by_key(|(key, _)| *key);
    ranked.into_iter().map(|(_, task)| task).collect()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WeekProgress {
    /// The Monday of the week.
    pub week: Day,
    pub done: usize,
    pub total: usize,
}

/// The progress of each week that has tasks, earliest first.
pub fn progress(goal: &Goal) -> Vec<WeekProgress> {
    let mut weeks = BTreeMap::new();
    for task in &goal.tasks {
        let (done, total) = weeks.entry(task.week).or_insert((0, 0));
        *done += usize::from(task.completed_at.is_some());
        *total += 1;
    }
    let weeks = weeks.into_iter();
    weeks
        .map(|(week, (done, total))| WeekProgress { week, done, total })
        .collect()
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum GoalError {
    NotFound(Uuid),
    /// The goal has no task with this id.
    TaskNotFound(Uuid),
    /// A restore would replace the file of this goal.
    AlreadyExists(Uuid),
    /// The title of the goal or of a task has nothing but white space.
    EmptyTitle,
    /// The week of a task is not given by its Monday.
    NotMonday(Day),
    /// The week of a task starts after the end date.
    WeekAfterEnd(Day),
    /// The end date is before today.
    EndPassed,
    /// The end date is more than [`MAX_WEEKS`] weeks away.
    TooManyWeeks,
    Storage(StorageError),
}

impl fmt::Display for GoalError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::NotFound(id) => write!(f, "no goal with id {id}"),
            Self::TaskNotFound(id) => write!(f, "the goal has no task with id {id}"),
            Self::AlreadyExists(id) => write!(f, "there is a goal with id {id} already"),
            Self::EmptyTitle => f.write_str("the title is empty"),
            Self::NotMonday(day) => write!(f, "{day} is not a Monday"),
            Self::WeekAfterEnd(week) => write!(f, "the week of {week} starts after the end date"),
            Self::EndPassed => f.write_str("the end date is before today"),
            Self::TooManyWeeks => write!(f, "a plan covers at most {MAX_WEEKS} weeks"),
            Self::Storage(error) => error.fmt(f),
        }
    }
}

impl std::error::Error for GoalError {}

impl From<StorageError> for GoalError {
    fn from(error: StorageError) -> Self {
        Self::Storage(error)
    }
}

/// Calls block on file access, so never make them on the UI thread.
#[derive(Debug, Clone)]
pub struct GoalStore {
    folder: PathBuf,
    trash: PathBuf,
}

impl GoalStore {
    pub fn new(root: impl AsRef<Path>) -> Self {
        Self {
            folder: root.as_ref().join("goals"),
            trash: root.as_ref().join("goals-trash"),
        }
    }

    /// Reads every `.json` file, ordered by file name. Never writes.
    pub fn load(&self) -> Result<Loaded<Goal>, StorageError> {
        storage::load(&self.folder, Some("json"), |path| {
            Ok(parse(path, &storage::read(path)?)?.0)
        })
    }

    /// Saves a goal with the tasks that the user approved.
    pub fn create(
        &self,
        details: &GoalDetails,
        tasks: &[NewTask],
        now: DateTime<Utc>,
    ) -> Result<Goal, GoalError> {
        let details = details.checked()?;
        let mut goal = Goal {
            id: Uuid::new_v4(),
            created_at: now.round_subsecs(3),
            tasks: new_tasks(tasks, details.end)?,
            details,
            disk_data: Vec::new(),
        };
        goal.disk_data = render(&goal, Unknown::default());
        storage::create(&self.path(goal.id), &goal.disk_data)?;
        Ok(goal)
    }

    /// Replaces tasks with those that the user approved. Kept are the tasks that are done now, and
    /// those in `kept`, which the user saw as done, also if they are open again. `plan_token` is that
    /// of the goal the plan was made for. If it changed since, this is a conflict and nothing is
    /// saved.
    pub fn approve(
        &self,
        id: Uuid,
        plan_token: &str,
        kept: &[Uuid],
        tasks: &[NewTask],
    ) -> Result<Goal, GoalError> {
        self.update(id, |goal| {
            if goal.plan_token() != plan_token {
                return Err(storage::changed(&self.path(id)).into());
            }
            let tasks = new_tasks(tasks, goal.details.end)?;
            goal.tasks
                .retain(|task| task.completed_at.is_some() || kept.contains(&task.id));
            goal.tasks.extend(tasks);
            Ok(())
        })
    }

    /// Changes no task. Those after an earlier end date stay until the user changes them or
    /// approves a new plan. `revision` is that of the goal the user saw, here and below.
    pub fn edit(&self, id: Uuid, revision: &str, details: &GoalDetails) -> Result<Goal, GoalError> {
        let details = details.checked()?;
        self.update_seen(id, revision, |goal| {
            goal.details = details;
            Ok(())
        })
    }

    pub fn add_task(&self, id: Uuid, task: &NewTask) -> Result<Goal, GoalError> {
        self.update(id, |goal| {
            goal.tasks.push(Task::new(task, goal.details.end)?);
            Ok(())
        })
    }

    pub fn edit_task(
        &self,
        id: Uuid,
        revision: &str,
        task_id: Uuid,
        changed: &NewTask,
    ) -> Result<Goal, GoalError> {
        let title = trimmed(&changed.title)?;
        self.update_seen(id, revision, |goal| {
            let end = goal.details.end;
            let task = find_task(goal, task_id)?;
            // One that is after an earlier end date can still get another title.
            if task.week != changed.week {
                check_week(changed.week, end)?;
            }
            task.week = changed.week;
            task.title = title;
            Ok(())
        })
    }

    /// Only for a request by the user, never for the AI.
    pub fn delete_task(&self, id: Uuid, revision: &str, task_id: Uuid) -> Result<Goal, GoalError> {
        self.update_seen(id, revision, |goal| {
            find_task(goal, task_id)?;
            goal.tasks.retain(|task| task.id != task_id);
            Ok(())
        })
    }

    /// Completing a completed task keeps its first completion time.
    pub fn complete_task(
        &self,
        id: Uuid,
        task_id: Uuid,
        now: DateTime<Utc>,
    ) -> Result<Goal, GoalError> {
        self.update(id, |goal| {
            let task = find_task(goal, task_id)?;
            task.completed_at.get_or_insert(now.round_subsecs(3));
            Ok(())
        })
    }

    pub fn uncomplete_task(&self, id: Uuid, task_id: Uuid) -> Result<Goal, GoalError> {
        self.update(id, |goal| {
            find_task(goal, task_id)?.completed_at = None;
            Ok(())
        })
    }

    /// Reads every visible `.json` file in the trash, under any name.
    pub fn load_trash(&self) -> Result<Loaded<TrashedGoal>, StorageError> {
        storage::load(&self.trash, Some("json"), |path| {
            let (goal, _) = parse_under_any_name(path, &storage::read(path)?)?;
            let file_name = path.file_name().unwrap_or_default().to_owned();
            Ok(TrashedGoal { goal, file_name })
        })
    }

    /// Moves the goal's file to the trash, unless it changed after it was loaded. Only for a request
    /// by the user, never for the AI.
    pub fn trash(&self, goal: &Goal, now: DateTime<Utc>) -> Result<TrashedGoal, StorageError> {
        let names = storage::trash_names(OsStr::new(&file_name(goal.id)), now);
        let path = storage::relocate(&self.path(goal.id), &goal.disk_data, &self.trash, names)?;
        Ok(TrashedGoal {
            goal: goal.clone(),
            file_name: path.file_name().unwrap_or_default().to_owned(),
        })
    }

    /// Moves the file back. Refused if there is a file for this goal again.
    pub fn restore(&self, trashed: &TrashedGoal) -> Result<Goal, GoalError> {
        let goal = &trashed.goal;
        // Only for a clear error. The move refuses to replace a file too.
        if fs::symlink_metadata(self.path(goal.id)).is_ok() {
            return Err(GoalError::AlreadyExists(goal.id));
        }
        let path = self.trash.join(&trashed.file_name);
        let names = [file_name(goal.id).into()];
        storage::relocate(&path, &goal.disk_data, &self.folder, names)?;
        Ok(goal.clone())
    }

    /// Hands one file in the trash to the system trash. Only for a request by the user, never for
    /// the AI.
    pub fn discard(
        &self,
        trashed: &TrashedGoal,
        move_to_trash: impl FnOnce(&Path) -> io::Result<()>,
    ) -> Result<(), StorageError> {
        let path = self.trash.join(&trashed.file_name);
        storage::trash(&path, &trashed.goal.disk_data, move_to_trash)
    }

    fn path(&self, id: Uuid) -> PathBuf {
        self.folder.join(file_name(id))
    }

    /// Like [`Self::update`], but a conflict if the file is not the version that the user saw.
    fn update_seen(
        &self,
        id: Uuid,
        revision: &str,
        change: impl FnOnce(&mut Goal) -> Result<(), GoalError>,
    ) -> Result<Goal, GoalError> {
        self.update(id, |goal| {
            if goal.revision() != revision {
                return Err(storage::changed(&self.path(id)).into());
            }
            change(goal)
        })
    }

    /// Applies a change to what is on disk now, and keeps the keys this version does not know.
    fn update(
        &self,
        id: Uuid,
        change: impl FnOnce(&mut Goal) -> Result<(), GoalError>,
    ) -> Result<Goal, GoalError> {
        let path = self.path(id);
        if fs::symlink_metadata(&path).is_err_and(|error| error.kind() == io::ErrorKind::NotFound) {
            return Err(GoalError::NotFound(id));
        }
        storage::update(&path, |data| {
            let (mut goal, unknown) = parse(&path, data)?;
            change(&mut goal)?;
            goal.disk_data = render(&goal, unknown);
            Ok((goal.disk_data.clone(), goal))
        })
    }
}

fn find_task(goal: &mut Goal, id: Uuid) -> Result<&mut Task, GoalError> {
    let task = goal.tasks.iter_mut().find(|task| task.id == id);
    task.ok_or(GoalError::TaskNotFound(id))
}

fn new_tasks(tasks: &[NewTask], end: Day) -> Result<Vec<Task>, GoalError> {
    tasks.iter().map(|task| Task::new(task, end)).collect()
}

fn check_week(week: Day, end: Day) -> Result<(), GoalError> {
    if !is_monday(week) {
        return Err(GoalError::NotMonday(week));
    }
    if week > end {
        return Err(GoalError::WeekAfterEnd(week));
    }
    Ok(())
}

fn trimmed(title: &str) -> Result<String, GoalError> {
    match title.trim() {
        "" => Err(GoalError::EmptyTitle),
        title => Ok(title.to_owned()),
    }
}

fn is_monday(day: Day) -> bool {
    day.0.weekday() == Weekday::Mon
}

fn monday(date: NaiveDate) -> NaiveDate {
    date.week(Weekday::Mon).first_day()
}

/// Every key of the file and of each of its tasks, for those that this version does not know. A goal
/// of an earlier version can have `hoursPerWeek` and `notes`, which stay in its file.
#[derive(Default)]
struct Unknown {
    goal: Fields,
    tasks: BTreeMap<Uuid, Fields>,
}

/// One goal with the tasks of two versions of it, and a task is done if it is in one of them. `None` if
/// they differ in what the user wrote, or one is damaged.
///
/// A task that only one of them has can also be one that the other deleted. It comes back then, which
/// is better than to lose a new one.
pub(crate) fn merge(later: &str, earlier: &str) -> Option<String> {
    let parse = |text: &str| parse_under_any_name(Path::new(""), text.as_bytes()).ok();
    let ((mut goal, mut unknown), (other, mut other_unknown)) = (parse(later)?, parse(earlier)?);
    if goal.id != other.id || goal.details != other.details {
        return None;
    }
    for task in other.tasks {
        match goal.tasks.iter_mut().find(|known| known.id == task.id) {
            Some(known) if known.title != task.title || known.week != task.week => return None,
            Some(known) => known.completed_at = known.completed_at.or(task.completed_at),
            None => {
                if let Some(fields) = other_unknown.tasks.remove(&task.id) {
                    unknown.tasks.insert(task.id, fields);
                }
                goal.tasks.push(task);
            }
        }
    }
    String::from_utf8(render(&goal, unknown)).ok()
}

fn parse(path: &Path, data: &[u8]) -> Result<(Goal, Unknown), StorageError> {
    let (goal, unknown) = parse_under_any_name(path, data)?;
    if path.file_name() != Some(file_name(goal.id).as_ref()) {
        let message = "the file is not named after its id";
        return Err(StorageError::new(
            StorageErrorCode::OutsideRoot,
            path,
            message,
        ));
    }
    Ok((goal, unknown))
}

fn parse_under_any_name(path: &Path, data: &[u8]) -> Result<(Goal, Unknown), StorageError> {
    let fields = parse_fields(path, data)?;
    let (mut goal, tasks) = parse_goal(&fields)
        .map_err(|message| StorageError::new(StorageErrorCode::Io, path, message))?;
    goal.disk_data = data.to_vec();
    let unknown = Unknown {
        goal: fields,
        tasks,
    };
    Ok((goal, unknown))
}

fn parse_goal(fields: &Fields) -> Result<(Goal, BTreeMap<Uuid, Fields>), String> {
    let mut tasks = Vec::new();
    let mut task_fields = BTreeMap::new();
    let in_file: Option<Vec<Fields>> = optional(fields, "tasks")?;
    for fields in in_file.unwrap_or_default() {
        let task = parse_task(&fields)?;
        // A change could reach the wrong one.
        if task_fields.insert(task.id, fields).is_some() {
            return Err("two tasks have the same id".into());
        }
        tasks.push(task);
    }
    let goal = Goal {
        id: id(fields)?,
        created_at: time(&required::<String>(fields, "createdAt")?)?,
        details: GoalDetails {
            title: required(fields, "title")?,
            end: day(fields, "end")?,
        },
        tasks,
        disk_data: Vec::new(),
    };
    Ok((goal, task_fields))
}

fn parse_task(fields: &Fields) -> Result<Task, String> {
    let completed_at: Option<String> = optional(fields, "completedAt")?;
    let week = day(fields, "week")?;
    if !is_monday(week) {
        return Err("the week of a task is not a Monday".into());
    }
    Ok(Task {
        id: id(fields)?,
        week,
        title: required(fields, "title")?,
        completed_at: completed_at.map(|text| time(&text)).transpose()?,
    })
}

fn id(fields: &Fields) -> Result<Uuid, String> {
    parse_id(&required::<String>(fields, "id")?).ok_or_else(|| "invalid id".into())
}

fn time(text: &str) -> Result<DateTime<Utc>, String> {
    parse_timestamp(text).ok_or_else(|| "invalid time".into())
}

fn day(fields: &Fields, key: &str) -> Result<Day, String> {
    Day::parse(&required::<String>(fields, key)?).ok_or_else(|| format!("{key}: invalid day"))
}

/// The layout of todos, with each task on one line.
fn render(goal: &Goal, mut unknown: Unknown) -> Vec<u8> {
    let tasks: Vec<_> = goal
        .tasks
        .iter()
        .map(|task| render_task(task, unknown.tasks.remove(&task.id).unwrap_or_default()))
        .collect();
    let tasks = match tasks.is_empty() {
        true => "[]".to_owned(),
        false => format!("[\n    {}\n  ]", tasks.join(",\n    ")),
    };
    let tasks = RawValue::from_string(tasks).expect("rendered tasks are always valid JSON");

    let (mut fields, details) = (unknown.goal, &goal.details);
    let created_at = format_timestamp(goal.created_at);
    set(&mut fields, "createdAt", Some(created_at));
    set(&mut fields, "end", Some(details.end.to_string()));
    set(&mut fields, "id", Some(id_text(goal.id)));
    set(&mut fields, "tasks", Some(tasks));
    set(&mut fields, "title", Some(&details.title));
    render_fields(&fields)
}

fn render_task(task: &Task, mut fields: Fields) -> String {
    let completed_at = task.completed_at.map(format_timestamp);
    set(&mut fields, "completedAt", completed_at);
    set(&mut fields, "id", Some(id_text(task.id)));
    set(&mut fields, "title", Some(&task.title));
    set(&mut fields, "week", Some(task.week.to_string()));
    let fields: Vec<_> = fields
        .iter()
        .map(|(key, value)| format!("{} : {value}", serde_json::Value::from(key.as_str())))
        .collect();
    format!("{{ {} }}", fields.join(", "))
}

fn id_text(id: Uuid) -> String {
    id.hyphenated().to_string().to_uppercase()
}

#[cfg(test)]
mod tests {
    use chrono::FixedOffset;
    use tempfile::TempDir;

    use super::*;
    use crate::memo::MemoStore;
    use crate::todo::TodoStore;

    const ID: &str = "0B8E6C1A-3D52-4F0B-9C77-5A1E2F4D8B90";
    const TASK_1: &str = "11111111-2222-4333-8444-555555555555";
    const TASK_2: &str = "22222222-2222-4333-8444-555555555555";

    fn at(text: &str) -> DateTime<Utc> {
        text.parse().unwrap()
    }

    /// A Tuesday.
    fn t0() -> DateTime<Utc> {
        at("2026-03-10T00:00:00Z")
    }

    fn day(text: &str) -> Day {
        Day::parse(text).unwrap()
    }

    fn uuid(text: &str) -> Uuid {
        Uuid::parse_str(text).unwrap()
    }

    fn details(title: &str, end: &str) -> GoalDetails {
        GoalDetails {
            title: title.into(),
            end: day(end),
        }
    }

    fn task(week: &str, title: &str) -> NewTask {
        NewTask {
            week: day(week),
            title: title.into(),
        }
    }

    fn titles(goal: &Goal) -> Vec<&str> {
        goal.tasks().iter().map(Task::title).collect()
    }

    /// A goal until 2026-03-31 with the given tasks.
    fn file(tasks: &str) -> String {
        format!(
            r#"{{"id":"{ID}","title":"a","createdAt":"2026-03-10T00:00:00Z","end":"2026-03-31","tasks":[{tasks}]}}"#
        )
    }

    fn task_json(id: &str, week: &str) -> String {
        format!(r#"{{"id":"{id}","week":"{week}","title":"t"}}"#)
    }

    struct Root {
        folder: TempDir,
        store: GoalStore,
    }

    impl Root {
        fn new() -> Self {
            let folder = tempfile::tempdir().unwrap();
            let store = GoalStore::new(folder.path());
            Self { folder, store }
        }

        fn write(&self, name: &str, content: &str) -> PathBuf {
            let path = self.folder.path().join(name);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(&path, content).unwrap();
            path
        }

        fn only_goal(&self) -> Goal {
            let mut loaded = self.store.load().unwrap();
            assert_eq!(loaded.failures, []);
            assert_eq!(loaded.items.len(), 1);
            loaded.items.remove(0)
        }
    }

    fn text(path: &Path) -> String {
        fs::read_to_string(path).unwrap()
    }

    fn storage_code<T: fmt::Debug>(result: Result<T, GoalError>) -> StorageErrorCode {
        match result {
            Err(GoalError::Storage(error)) => error.code,
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn an_approved_goal_is_saved_with_its_tasks_in_one_file() {
        let root = Root::new();
        assert_eq!(root.store.load().unwrap().items, []);
        let entered = details(" 영어 시험 \n", "2026-03-31");
        let tasks = [task("2026-03-09", " 단어 "), task("2026-03-30", "복습")];
        let goal = root.store.create(&entered, &tasks, t0()).unwrap();

        assert_eq!(goal.details().title, "영어 시험");
        assert_eq!(goal.created_at(), t0());
        assert_eq!(titles(&goal), ["단어", "복습"]);
        assert_eq!(root.only_goal(), goal);

        let [id, first, second] = [goal.id(), goal.tasks()[0].id(), goal.tasks()[1].id()]
            .map(|id| id.to_string().to_uppercase());
        let expected = format!(
            r#"{{
  "createdAt" : "2026-03-10T00:00:00.000Z",
  "end" : "2026-03-31",
  "id" : "{id}",
  "tasks" : [
    {{ "id" : "{first}", "title" : "단어", "week" : "2026-03-09" }},
    {{ "id" : "{second}", "title" : "복습", "week" : "2026-03-30" }}
  ],
  "title" : "영어 시험"
}}"#
        );
        let path = root.folder.path().join(format!("goals/{id}.json"));
        assert_eq!(text(&path), expected);
    }

    #[test]
    fn invalid_goals_and_tasks_are_refused_without_writing() {
        let root = Root::new();
        let seen = || root.only_goal().revision();
        let good = details("a", "2026-03-30");
        let tuesday = GoalError::NotMonday(day("2026-03-10"));
        let late = GoalError::WeekAfterEnd(day("2026-04-06"));
        for (details, tasks, expected) in [
            (
                details(" \u{3000}", "2026-03-30"),
                vec![],
                GoalError::EmptyTitle,
            ),
            (
                good.clone(),
                vec![task("2026-03-09", "a"), task("2026-03-09", "\n")],
                GoalError::EmptyTitle,
            ),
            (good.clone(), vec![task("2026-03-10", "a")], tuesday),
            (good.clone(), vec![task("2026-04-06", "a")], late),
        ] {
            let created = root.store.create(&details, &tasks, t0());
            assert_eq!(created, Err(expected));
        }
        assert_eq!(root.store.load().unwrap().items, []);

        // The end date is a Monday, so its week is still allowed.
        let tasks = [task("2026-03-30", "a")];
        root.store.create(&good, &tasks, t0()).unwrap();
        let goal = root.only_goal();
        let (id, task_id) = (goal.id(), goal.tasks()[0].id());
        for (changed, expected) in [
            (task("2026-03-30", " "), GoalError::EmptyTitle),
            (
                task("2026-03-29", "b"),
                GoalError::NotMonday(day("2026-03-29")),
            ),
            (
                task("2026-04-06", "b"),
                GoalError::WeekAfterEnd(day("2026-04-06")),
            ),
        ] {
            let refused = Err(expected);
            assert_eq!(root.store.add_task(id, &changed), refused);
            assert_eq!(
                root.store.edit_task(id, &seen(), task_id, &changed),
                refused
            );
            let approved = root.store.approve(id, &goal.plan_token(), &[], &[changed]);
            assert_eq!(approved, refused);
        }
        assert_eq!(
            root.store.edit(id, &seen(), &details(" ", "2026-03-30")),
            Err(GoalError::EmptyTitle)
        );
        assert_eq!(root.only_goal(), goal);
    }

    #[test]
    fn a_new_plan_replaces_only_the_open_tasks() {
        let root = Root::new();
        let tasks = ["one", "two", "three"].map(|title| task("2026-03-09", title));
        let goal = root
            .store
            .create(&details("a", "2026-03-31"), &tasks, t0())
            .unwrap();
        let done = goal.tasks()[1].id();
        let goal = root.store.complete_task(goal.id(), done, t0()).unwrap();

        let plan = [task("2026-03-16", "new")];
        let approved = root
            .store
            .approve(goal.id(), &goal.plan_token(), &[done], &plan)
            .unwrap();

        assert_eq!(titles(&approved), ["two", "new"]);
        assert_eq!(approved.tasks()[0], goal.tasks()[1]);
        assert_eq!(approved.tasks()[0].completed_at(), Some(t0()));
        assert_eq!(root.only_goal(), approved);
    }

    #[test]
    fn a_plan_or_an_edit_for_an_older_version_of_the_goal_is_a_conflict() {
        let root = Root::new();
        let seen = || root.only_goal().revision();
        let tasks = [task("2026-03-09", "one")];
        let goal = root
            .store
            .create(&details("a", "2026-03-31"), &tasks, t0())
            .unwrap();
        let (id, task_id) = (goal.id(), goal.tasks()[0].id());
        let plan = [task("2026-03-16", "new")];
        type Change<'a> = &'a dyn Fn() -> Goal;
        let changes: [Change; 4] = [
            &|| {
                let renamed = task("2026-03-09", "uno");
                root.store
                    .edit_task(id, &seen(), task_id, &renamed)
                    .unwrap()
            },
            &|| {
                let moved = task("2026-03-16", "uno");
                root.store.edit_task(id, &seen(), task_id, &moved).unwrap()
            },
            &|| root.store.add_task(id, &tasks[0]).unwrap(),
            &|| {
                root.store
                    .edit(id, &seen(), &details("b", "2026-03-31"))
                    .unwrap()
            },
        ];
        for change in changes {
            let old = seen();
            let token = root.only_goal().plan_token();
            let changed = change();
            for refused in [
                root.store.approve(id, &token, &[], &plan),
                root.store.edit(id, &old, &details("c", "2026-03-31")),
                root.store.edit_task(id, &old, task_id, &plan[0]),
                root.store.delete_task(id, &old, task_id),
            ] {
                assert_eq!(storage_code(refused), StorageErrorCode::Conflict);
            }
            assert_eq!(root.only_goal(), changed);
        }
    }

    #[test]
    fn completion_changes_neither_make_a_plan_conflict_nor_lose_a_task() {
        let root = Root::new();
        let tasks = ["done", "checked later", "unchecked later", "open"]
            .map(|title| task("2026-03-09", title));
        let goal = root
            .store
            .create(&details("a", "2026-03-31"), &tasks, t0())
            .unwrap();
        let id = goal.id();
        let [done, checked, unchecked, _] = [0, 1, 2, 3].map(|index| goal.tasks()[index].id());
        root.store.complete_task(id, done, t0()).unwrap();
        let seen = root.store.complete_task(id, unchecked, t0()).unwrap();

        root.store.complete_task(id, checked, t0()).unwrap();
        let now = root.store.uncomplete_task(id, unchecked).unwrap();
        assert_ne!(now.revision(), seen.revision());
        assert_eq!(now.plan_token(), seen.plan_token());

        let plan = [task("2026-03-16", "new")];
        let approved = root
            .store
            .approve(id, &seen.plan_token(), &[done, unchecked], &plan)
            .unwrap();

        assert_eq!(
            titles(&approved),
            ["done", "checked later", "unchecked later", "new"]
        );
        assert_eq!(approved.tasks()[1].completed_at(), Some(t0()));
        assert_eq!(approved.tasks()[2].completed_at(), None);
    }

    #[test]
    fn a_change_of_any_detail_alone_makes_a_plan_conflict() {
        let old = details("a", "2026-03-31");
        let changes = [details("b", "2026-03-31"), details("a", "2026-04-30")];
        for changed in changes {
            let root = Root::new();
            let goal = root.store.create(&old, &[], t0()).unwrap();
            root.store
                .edit(goal.id(), &goal.revision(), &changed)
                .unwrap();

            let approved = root.store.approve(goal.id(), &goal.plan_token(), &[], &[]);

            assert_eq!(
                storage_code(approved),
                StorageErrorCode::Conflict,
                "{changed:?}"
            );
        }
    }

    #[test]
    fn the_user_changes_a_goal_and_its_tasks() {
        let root = Root::new();
        let seen = || root.only_goal().revision();
        let goal = root
            .store
            .create(&details("a", "2026-03-31"), &[], t0())
            .unwrap();
        let id = goal.id();
        for title in ["one", "two"] {
            let added = task("2026-03-16", title);
            root.store.add_task(id, &added).unwrap();
        }
        let goal = root.only_goal();
        let (one, two) = (goal.tasks()[0].id(), goal.tasks()[1].id());

        let changed = task("2026-03-23", " uno ");
        root.store.edit_task(id, &seen(), one, &changed).unwrap();
        root.store.complete_task(id, one, t0()).unwrap();
        let later = at("2026-03-11T00:00:00Z");
        root.store.complete_task(id, one, later).unwrap();
        root.store.delete_task(id, &seen(), two).unwrap();
        let goal = root.only_goal();
        assert_eq!(titles(&goal), ["uno"]);
        assert_eq!(goal.tasks()[0].id(), one);
        assert_eq!(goal.tasks()[0].week(), day("2026-03-23"));
        assert_eq!(goal.tasks()[0].completed_at(), Some(t0()));

        root.store.uncomplete_task(id, one).unwrap();
        assert_eq!(root.only_goal().tasks()[0].completed_at(), None);

        // The task is after the new end now. It stays, and can get another title.
        let earlier = details("b", "2026-03-20");
        root.store.edit(id, &seen(), &earlier).unwrap();
        let renamed = task("2026-03-23", "eins");
        root.store.edit_task(id, &seen(), one, &renamed).unwrap();
        let goal = root.only_goal();
        assert_eq!(goal.details(), &details("b", "2026-03-20"));
        assert_eq!(titles(&goal), ["eins"]);
    }

    #[test]
    fn missing_goals_and_tasks_are_not_found() {
        let root = Root::new();
        let seen = || root.only_goal().revision();
        let (id, missing) = (uuid(ID), uuid(TASK_1));
        let new = task("2026-03-09", "a");
        let not_found = Err(GoalError::NotFound(id));
        assert_eq!(root.store.add_task(id, &new), not_found);
        assert_eq!(root.store.approve(id, "", &[], &[]), not_found);

        root.write(&format!("goals/{ID}.json"), &file(""));
        let not_found = Err(GoalError::TaskNotFound(missing));
        assert_eq!(root.store.edit_task(id, &seen(), missing, &new), not_found);
        assert_eq!(root.store.delete_task(id, &seen(), missing), not_found);
        assert_eq!(root.store.complete_task(id, missing, t0()), not_found);
        assert_eq!(root.store.uncomplete_task(id, missing), not_found);
    }

    #[test]
    fn every_change_keeps_unknown_keys_of_the_goal_and_of_its_tasks() {
        let root = Root::new();
        let seen = || root.only_goal().revision();
        let unknown = "\"zz\" : {\"big\":12345678901234567890123,\n\"a\":[1.10,null]}";
        let [one, two] = [TASK_1, TASK_2].map(|id| {
            let task = task_json(id, "2026-03-09");
            task.replace('}', &format!(",\"of\" : \"{id}\",{unknown}}}"))
        });
        let content = file(&format!("{one},{two}")).replacen('{', &format!("{{{unknown},"), 1);
        let path = root.write(&format!("goals/{ID}.json"), &content);
        let (id, one, two) = (uuid(ID), uuid(TASK_1), uuid(TASK_2));
        let new = task("2026-03-16", "new");
        let store = &root.store;

        let count = |part: &str| text(&path).matches(part).count();
        store
            .edit(id, &seen(), &details("b", "2026-03-31"))
            .unwrap();
        store.add_task(id, &new).unwrap();
        store.edit_task(id, &seen(), one, &new).unwrap();
        store.complete_task(id, one, t0()).unwrap();
        store.uncomplete_task(id, one).unwrap();
        store.complete_task(id, two, t0()).unwrap();
        assert_eq!(count(unknown), 3);

        let token = store.load().unwrap().items[0].plan_token();
        store.approve(id, &token, &[], &[new]).unwrap();
        assert_eq!(count(unknown), 2);
        assert_eq!(count(&format!("\"of\" : \"{TASK_2}\"")), 1);
        assert_eq!(root.only_goal().tasks()[0].id(), two);
    }

    #[test]
    fn the_hours_and_notes_of_an_earlier_version_stay_in_the_file() {
        let root = Root::new();
        // Written by hand, so the hours can be impossible.
        let old = r#""hoursPerWeek":0,"notes":"주말만\n가능","end""#;
        let content = file("").replace("\"end\"", old);
        let path = root.write(&format!("goals/{ID}.json"), &content);
        let goal = root.only_goal();
        assert_eq!(goal.details(), &details("a", "2026-03-31"));

        let changed = details("b", "2026-04-30");
        let edited = root.store.edit(uuid(ID), &goal.revision(), &changed);
        let new = [task("2026-03-09", "one")];
        let token = edited.unwrap().plan_token();
        root.store.approve(uuid(ID), &token, &[], &new).unwrap();

        assert_eq!(root.only_goal().details(), &changed);
        assert!(text(&path).contains("\"hoursPerWeek\" : 0,"));
        assert!(text(&path).contains(r#""notes" : "주말만\n가능","#));
    }

    #[test]
    fn unreadable_goals_are_reported_and_the_others_load() {
        let root = Root::new();
        root.write(&format!("goals/{ID}.json"), &file(""));
        let twice = [
            task_json(TASK_1, "2026-03-09"),
            task_json(TASK_1, "2026-03-16"),
        ];
        for (name, content) in [
            ("a", "{".to_owned()),
            ("b", file(&task_json(TASK_1, "2026-03-10"))),
            ("c", file(&twice.join(","))),
            ("d", file("").replace("2026-03-31", "2026-02-29")),
            // A sync conflict copy.
            ("e", file("")),
        ] {
            root.write(&format!("goals/{name}.json"), &content);
        }

        let loaded = root.store.load().unwrap();

        assert_eq!(loaded.items.len(), 1);
        let codes: Vec<_> = loaded.failures.iter().map(|f| f.error.code).collect();
        let mut expected = vec![StorageErrorCode::Io; 4];
        expected.push(StorageErrorCode::OutsideRoot);
        assert_eq!(codes, expected);
    }

    #[test]
    fn links_are_not_followed() {
        use std::os::unix::fs::symlink;

        let outside = tempfile::tempdir().unwrap();
        let target = outside.path().join("target.json");
        fs::write(&target, file("")).unwrap();
        let root = Root::new();
        fs::create_dir(root.folder.path().join("goals")).unwrap();
        let link = root.folder.path().join(format!("goals/{ID}.json"));
        symlink(&target, &link).unwrap();
        let edited = root.store.edit(uuid(ID), "", &details("b", "2026-03-31"));
        assert_eq!(storage_code(edited), StorageErrorCode::OutsideRoot);
        assert_eq!(text(&target), file(""));

        fs::remove_file(&link).unwrap();
        fs::write(&link, file("")).unwrap();
        symlink(outside.path(), root.folder.path().join("goals-trash")).unwrap();
        let error = root.store.trash(&root.only_goal(), t0()).unwrap_err();
        assert_eq!(error.code, StorageErrorCode::OutsideRoot);
        assert!(link.exists());
    }

    #[test]
    fn a_trashed_goal_can_be_restored_and_never_shows_among_memos_and_todos() {
        let root = Root::new();
        let path = root.write(&format!("goals/{ID}.json"), &file(""));
        let goal = root.only_goal();
        let deleted_at = at("2026-12-22T12:12:26.123Z");
        root.store.trash(&goal, deleted_at).unwrap();
        assert_eq!(root.store.load().unwrap().items, []);

        let memos = MemoStore::new(root.folder.path());
        let todos = TodoStore::new(root.folder.path());
        let memo = memos.create("memo", t0()).unwrap();
        memos.trash(&memo, t0()).unwrap();
        let todo = todos.add("todo", None, None, t0()).unwrap();
        todos.trash(&todo, t0()).unwrap();
        let (memos, todos) = (memos.load_trash().unwrap(), todos.load_trash().unwrap());
        assert_eq!((memos.items.len(), memos.failures.len()), (1, 0));
        assert_eq!((todos.items.len(), todos.failures.len()), (1, 0));

        let trashed = root.store.load_trash().unwrap().items.remove(0);
        assert_eq!(trashed.goal(), &goal);
        assert_eq!(trashed.deleted_at(), Some(deleted_at));
        assert_eq!(root.store.restore(&trashed), Ok(goal));
        assert_eq!(text(&path), file(""));
        assert_eq!(root.store.load_trash().unwrap().items, []);
    }

    #[test]
    fn a_goal_that_changed_is_not_trashed_restored_or_discarded() {
        let root = Root::new();
        let path = root.write(&format!("goals/{ID}.json"), &file(""));
        let stale = root.only_goal();
        let new = task("2026-03-09", "a");
        let goal = root.store.add_task(stale.id(), &new).unwrap();
        let error = root.store.trash(&stale, t0()).unwrap_err();
        assert_eq!(error.code, StorageErrorCode::Conflict);

        let trashed = root.store.trash(&goal, t0()).unwrap();
        root.write(&format!("goals/{ID}.json"), "theirs");
        let restored = root.store.restore(&trashed);
        assert_eq!(restored, Err(GoalError::AlreadyExists(uuid(ID))));
        assert_eq!(text(&path), "theirs");
        fs::remove_file(&path).unwrap();

        let name = format!("goals-trash/20260310T000000000Z-{ID}.json");
        let in_trash = root.write(&name, &file(""));
        let restored = root.store.restore(&trashed);
        assert_eq!(storage_code(restored), StorageErrorCode::Conflict);
        let discard = |trashed| {
            let system_trash = root.folder.path().join("system-trash");
            root.store
                .discard(trashed, |path| fs::rename(path, system_trash))
        };
        assert_eq!(
            discard(&trashed).unwrap_err().code,
            StorageErrorCode::Conflict
        );
        assert!(in_trash.exists());
        discard(&root.store.load_trash().unwrap().items[0]).unwrap();
        assert!(!in_trash.exists());
    }

    #[test]
    fn a_plan_covers_the_weeks_from_now_to_the_end() {
        for (today, end, expected) in [
            // Thursday and Friday.
            (
                "2026-03-12",
                "2026-03-22",
                vec![("2026-03-09", "2026-03-15"), ("2026-03-16", "2026-03-22")],
            ),
            (
                "2026-03-13",
                "2026-03-22",
                vec![("2026-03-16", "2026-03-22")],
            ),
            // The end is in the current week.
            (
                "2026-03-13",
                "2026-03-14",
                vec![("2026-03-09", "2026-03-14")],
            ),
            (
                "2026-03-15",
                "2026-03-15",
                vec![("2026-03-09", "2026-03-15")],
            ),
            // The end is a Monday.
            (
                "2026-03-15",
                "2026-03-16",
                vec![("2026-03-16", "2026-03-16")],
            ),
            // The year changes.
            (
                "2026-12-30",
                "2027-01-05",
                vec![("2026-12-28", "2027-01-03"), ("2027-01-04", "2027-01-05")],
            ),
        ] {
            let weeks = plan_weeks(today.parse().unwrap(), day(end)).unwrap();
            let expected: Vec<_> = expected
                .into_iter()
                .map(|(start, end)| PlanWeek {
                    start: day(start),
                    end: day(end),
                })
                .collect();
            assert_eq!(weeks, expected, "{today} to {end}");
        }
    }

    #[test]
    fn a_plan_needs_an_end_from_today_to_53_weeks_away() {
        // A Monday.
        let today = "2026-03-09".parse().unwrap();
        let weeks = |end| plan_weeks(today, day(end)).map(|weeks| weeks.len());
        assert_eq!(weeks("2026-03-08"), Err(GoalError::EndPassed));
        assert_eq!(weeks("2026-03-09"), Ok(1));
        assert_eq!(weeks("2027-03-14"), Ok(53));
        assert_eq!(weeks("2027-03-15"), Err(GoalError::TooManyWeeks));
        assert_eq!(weeks("9999-12-31"), Err(GoalError::TooManyWeeks));
    }

    #[test]
    fn today_shows_open_tasks_up_to_this_week_and_what_was_done_today() {
        let seoul = FixedOffset::east_opt(9 * 3600).unwrap();
        // Monday 2026-03-16 00:30 in Seoul is still Sunday in UTC.
        let now = at("2026-03-15T15:30:00Z");
        let midnight = at("2026-03-15T15:00:00Z");
        let root = Root::new();
        let add = |title: &str, end, tasks: &[(&str, &str, Option<DateTime<Utc>>)]| {
            let details = details(title, end);
            let mut goal = root.store.create(&details, &[], t0()).unwrap();
            for (week, title, completed_at) in tasks {
                goal = root.store.add_task(goal.id(), &task(week, title)).unwrap();
                if let Some(at) = completed_at {
                    let task_id = goal.tasks().last().unwrap().id();
                    goal = root.store.complete_task(goal.id(), task_id, *at).unwrap();
                }
            }
            goal
        };
        let before_midnight = Some(at("2026-03-15T14:59:59Z"));
        let ends_later = add(
            "later",
            "2026-05-01",
            &[
                ("2026-03-16", "this week, later goal", None),
                ("2026-03-02", "oldest", None),
                ("2026-03-23", "next week", None),
                ("2026-03-23", "next week, done today", Some(midnight)),
                ("2026-03-09", "done now", Some(now)),
            ],
        );
        let ends_first = add(
            "first",
            "2026-04-01",
            &[
                ("2026-03-16", "this week, one", None),
                ("2026-03-16", "this week, two", None),
                ("2026-03-09", "last week", None),
                ("2026-03-16", "done at 00:00", Some(midnight)),
                ("2026-03-16", "done at 23:59 yesterday", before_midnight),
            ],
        );

        let shown = today_tasks(&[ends_later.clone(), ends_first], now, &seoul);

        let titles: Vec<_> = shown
            .iter()
            .map(|shown| (shown.task.title(), shown.is_carried_over))
            .collect();
        assert_eq!(
            titles,
            [
                ("oldest", true),
                ("last week", true),
                ("this week, one", false),
                ("this week, two", false),
                ("this week, later goal", false),
                ("done at 00:00", false),
                ("done now", false),
            ]
        );
        assert_eq!(shown[0].goal_id, ends_later.id());
        assert_eq!(shown[0].goal_title, "later");

        // In UTC it is still the week before.
        let in_utc = today_tasks(&[ends_later], now, &Utc);
        let titles: Vec<_> = in_utc.iter().map(|shown| shown.task.title()).collect();
        assert_eq!(titles, ["oldest", "done now"]);
    }

    #[test]
    fn progress_counts_the_tasks_of_each_week() {
        let root = Root::new();
        let tasks = [
            task("2026-03-23", "a"),
            task("2026-03-09", "b"),
            task("2026-03-09", "c"),
        ];
        let goal = root
            .store
            .create(&details("a", "2026-03-31"), &tasks, t0())
            .unwrap();
        let done = goal.tasks()[2].id();
        let goal = root.store.complete_task(goal.id(), done, t0()).unwrap();
        let week = |week, done, total| WeekProgress {
            week: day(week),
            done,
            total,
        };
        let expected = [week("2026-03-09", 1, 2), week("2026-03-23", 0, 1)];
        assert_eq!(progress(&goal), expected);
    }
}
