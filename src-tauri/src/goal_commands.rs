//! The commands of the goal screen. They need a managed [`GoalStore`], [`Planner`], [`Clock`] and
//! [`MoveToTrash`]. A proposal of the AI is only answered, and saved once the user approves it.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use deskloom_core::ai::{AiError, Cancellable, Permission};
use deskloom_core::goal::{
    progress, today_tasks, Goal, GoalDetails, GoalError, GoalStore, NewTask, PlanWeek, TodayTask,
    TrashedGoal,
};
use deskloom_core::goal_ai::{PlanRequest, ProposedPlan};
use deskloom_core::storage::{StorageError, StorageErrorCode};
use deskloom_core::todo::Day;
use serde::{Deserialize, Serialize};
use tauri::{async_runtime::spawn_blocking, State};
use uuid::Uuid;

use crate::commands::{Arg, BadArgument, MoveToTrash};
use crate::exam_commands::SourceView;
use crate::tidy_commands::{ai_message, storage_message};
use crate::todo_commands::Clock;

/// Sends a goal to the AI while the permission lasts, and waits for the plan that it makes after a
/// web search.
type AskAi =
    Arc<dyn Fn(&PlanRequest, &dyn Permission) -> Result<ProposedPlan, AiError> + Send + Sync>;

#[cfg(not(target_os = "ios"))]
fn claude() -> Option<AskAi> {
    use deskloom_core::claude::ClaudeCli;
    Some(Arc::new(|request, permission| {
        ClaudeCli::find()?.plan_goal(request, permission)
    }))
}

/// iOS cannot start the CLI.
#[cfg(target_os = "ios")]
fn claude() -> Option<AskAi> {
    None
}

/// The goal that ends first comes first.
#[tauri::command]
pub async fn list_goals(store: State<'_, GoalStore>) -> Result<GoalList, GoalFailure> {
    with_store(&store, |store| {
        let mut loaded = store.load()?;
        let goals = &mut loaded.items;
        goals.sort_by_key(|goal| (goal.details().end, goal.created_at(), goal.id()));
        Ok(GoalList {
            goals: goals.iter().map(GoalView::new).collect(),
            unreadable: loaded.failures.len(),
        })
    })
    .await
}

/// The goal tasks of the today screen, in the order of [`today_tasks`].
#[tauri::command]
pub async fn list_today_goal_tasks(
    store: State<'_, GoalStore>,
    clock: State<'_, Clock>,
) -> Result<TodayTaskList, GoalFailure> {
    let now = clock();
    with_store(&store, move |store| {
        let loaded = store.load()?;
        let tasks = today_tasks(&loaded.items, now.to_utc(), now.offset());
        Ok(TodayTaskList {
            tasks: tasks.iter().map(TodayTaskView::new).collect(),
            unreadable: loaded.failures.len(),
        })
    })
    .await
}

/// Asks the AI for a plan of a goal that is not saved. `request_id` is new for each call, and lets
/// [`cancel_proposal`] stop it.
#[tauri::command]
pub async fn propose_goal(
    store: State<'_, GoalStore>,
    planner: State<'_, Planner>,
    clock: State<'_, Clock>,
    request_id: Arg<String>,
    goal: Arg<GoalInput>,
) -> Result<Proposal, GoalFailure> {
    let (request_id, details) = (request_id.0?, goal.0?.details()?);
    let (planner, today) = (planner.inner().clone(), clock().date_naive());
    with_store(&store, move |_| {
        planner.propose(request_id, &PlanRequest::new(&details, &[], today)?)
    })
    .await
}

/// Asks the AI for a new plan of what is left of a saved goal. `plan_token` is that of the version
/// on screen. An approval of the answer needs the same one.
#[tauri::command]
pub async fn propose_goal_again(
    store: State<'_, GoalStore>,
    planner: State<'_, Planner>,
    clock: State<'_, Clock>,
    request_id: Arg<String>,
    id: Arg<Uuid>,
    plan_token: Arg<String>,
) -> Result<Proposal, GoalFailure> {
    let (request_id, id, plan_token) = (request_id.0?, id.0?, plan_token.0?);
    let (planner, today) = (planner.inner().clone(), clock().date_naive());
    with_store(&store, move |store| {
        let goal = find(store, id)?;
        if goal.plan_token() != plan_token {
            return Err(changed());
        }
        let request = PlanRequest::new(goal.details(), goal.tasks(), today)?;
        let mut proposal = planner.propose(request_id, &request)?;
        // From the same load as the request, so these are what the AI was told is done.
        let done = goal
            .tasks()
            .iter()
            .filter(|task| task.completed_at().is_some());
        proposal.done = done.map(|task| task.id()).collect();
        Ok(proposal)
    })
    .await
}

/// Stops the call with this id and its process, also if the call has not started yet. No other call
/// is affected.
#[tauri::command]
pub async fn cancel_proposal(
    planner: State<'_, Planner>,
    request_id: Arg<String>,
) -> Result<(), GoalFailure> {
    planner.calls.cancel(request_id.0?);
    Ok(())
}

/// Saves a goal with the tasks that the user approved or wrote.
#[tauri::command]
pub async fn create_goal(
    store: State<'_, GoalStore>,
    clock: State<'_, Clock>,
    goal: Arg<GoalInput>,
    tasks: Arg<Vec<TaskInput>>,
) -> Result<GoalView, GoalFailure> {
    let (details, tasks) = (goal.0?.details()?, new_tasks(tasks.0?)?);
    let now = clock().to_utc();
    with_store(&store, move |store| {
        Ok(GoalView::new(&store.create(&details, &tasks, now)?))
    })
    .await
}

/// Replaces the open tasks with those that the user approved, except those in `kept`, which the user
/// saw as done. `plan_token` is that of the goal the plan was made for.
#[tauri::command]
pub async fn approve_goal_plan(
    store: State<'_, GoalStore>,
    id: Arg<Uuid>,
    plan_token: Arg<String>,
    kept: Arg<Vec<Uuid>>,
    tasks: Arg<Vec<TaskInput>>,
) -> Result<GoalView, GoalFailure> {
    let (id, plan_token, kept) = (id.0?, plan_token.0?, kept.0?);
    let tasks = new_tasks(tasks.0?)?;
    with_store(&store, move |store| {
        Ok(GoalView::new(&store.approve(
            id,
            &plan_token,
            &kept,
            &tasks,
        )?))
    })
    .await
}

#[tauri::command]
pub async fn edit_goal(
    store: State<'_, GoalStore>,
    id: Arg<Uuid>,
    revision: Arg<String>,
    goal: Arg<GoalInput>,
) -> Result<GoalView, GoalFailure> {
    let (id, revision, details) = (id.0?, revision.0?, goal.0?.details()?);
    with_store(&store, move |store| {
        Ok(GoalView::new(&store.edit(id, &revision, &details)?))
    })
    .await
}

/// Moves a goal's file to the app's trash because the user asked for it. The AI must never get this
/// command. Returns the revision that the goal has in the trash.
#[tauri::command]
pub async fn delete_goal(
    store: State<'_, GoalStore>,
    clock: State<'_, Clock>,
    id: Arg<Uuid>,
    revision: Arg<String>,
) -> Result<String, GoalFailure> {
    let (id, revision) = (id.0?, revision.0?);
    let now = clock().to_utc();
    with_store(&store, move |store| {
        let goal = find(store, id)?;
        if goal.revision() != revision {
            return Err(changed());
        }
        Ok(store.trash(&goal, now)?.revision())
    })
    .await
}

/// Moves a goal out of the app's trash. `revision` is the one it has there.
#[tauri::command]
pub async fn restore_goal(
    store: State<'_, GoalStore>,
    revision: Arg<String>,
) -> Result<GoalView, GoalFailure> {
    let revision = revision.0?;
    with_store(&store, move |store| {
        let trashed = find_trashed(store, &revision)?;
        Ok(GoalView::new(&store.restore(&trashed)?))
    })
    .await
}

/// Moves one goal from the app's trash to the system trash because the user asked for it. The AI
/// must never get this command.
#[tauri::command]
pub async fn discard_goal(
    store: State<'_, GoalStore>,
    move_to_trash: State<'_, MoveToTrash>,
    revision: Arg<String>,
) -> Result<(), GoalFailure> {
    let revision = revision.0?;
    let move_to_trash = *move_to_trash;
    with_store(&store, move |store| {
        let trashed = find_trashed(store, &revision)?;
        Ok(store.discard(&trashed, move_to_trash)?)
    })
    .await
}

#[tauri::command]
pub async fn add_goal_task(
    store: State<'_, GoalStore>,
    id: Arg<Uuid>,
    task: Arg<TaskInput>,
) -> Result<GoalView, GoalFailure> {
    let (id, task) = (id.0?, task.0?.task()?);
    with_store(&store, move |store| {
        Ok(GoalView::new(&store.add_task(id, &task)?))
    })
    .await
}

#[tauri::command]
pub async fn edit_goal_task(
    store: State<'_, GoalStore>,
    id: Arg<Uuid>,
    revision: Arg<String>,
    task_id: Arg<Uuid>,
    task: Arg<TaskInput>,
) -> Result<GoalView, GoalFailure> {
    let (id, revision, task_id, task) = (id.0?, revision.0?, task_id.0?, task.0?.task()?);
    with_store(&store, move |store| {
        let edited = store.edit_task(id, &revision, task_id, &task)?;
        Ok(GoalView::new(&edited))
    })
    .await
}

/// Removes a task for good because the user asked for it. The AI must never get this command.
#[tauri::command]
pub async fn delete_goal_task(
    store: State<'_, GoalStore>,
    id: Arg<Uuid>,
    revision: Arg<String>,
    task_id: Arg<Uuid>,
) -> Result<GoalView, GoalFailure> {
    let (id, revision, task_id) = (id.0?, revision.0?, task_id.0?);
    with_store(&store, move |store| {
        Ok(GoalView::new(&store.delete_task(id, &revision, task_id)?))
    })
    .await
}

#[tauri::command]
pub async fn complete_goal_task(
    store: State<'_, GoalStore>,
    clock: State<'_, Clock>,
    id: Arg<Uuid>,
    task_id: Arg<Uuid>,
) -> Result<GoalView, GoalFailure> {
    let (id, task_id) = (id.0?, task_id.0?);
    let now = clock().to_utc();
    with_store(&store, move |store| {
        Ok(GoalView::new(&store.complete_task(id, task_id, now)?))
    })
    .await
}

#[tauri::command]
pub async fn uncomplete_goal_task(
    store: State<'_, GoalStore>,
    id: Arg<Uuid>,
    task_id: Arg<Uuid>,
) -> Result<GoalView, GoalFailure> {
    let (id, task_id) = (id.0?, task_id.0?);
    with_store(&store, move |store| {
        Ok(GoalView::new(&store.uncomplete_task(id, task_id)?))
    })
    .await
}

/// Asks the AI for plans. Clones share the calls.
#[derive(Clone)]
pub struct Planner {
    /// `None` where no AI can run.
    ask: Option<AskAi>,
    calls: Calls,
}

/// The calls to an AI that the user can cancel. Clones are the same ones.
#[derive(Clone, Default)]
pub(crate) struct Calls(Arc<Mutex<CallIds>>);

/// By the id of the request.
#[derive(Default)]
struct CallIds {
    running: HashMap<String, Cancellable>,
    /// Those cancelled while they did not run, because a cancel can overtake its call. An id stays
    /// for as long as the app runs, which costs a few bytes.
    cancelled: HashSet<String>,
}

impl Planner {
    pub fn new() -> Self {
        Self::with(claude())
    }

    fn with(ask: Option<AskAi>) -> Self {
        Self {
            ask,
            calls: Calls::default(),
        }
    }

    fn propose(&self, request_id: String, request: &PlanRequest) -> Result<Proposal, GoalFailure> {
        let ask = self.ask.as_ref().ok_or_else(not_available)?;
        let plan = self
            .calls
            .run(request_id, |permission| ask(request, permission))?;
        Ok(Proposal {
            weeks: request.weeks().iter().map(WeekView::new).collect(),
            tasks: plan.tasks.iter().map(ProposedTask::new).collect(),
            sources: plan.sources.into_iter().map(SourceView::from).collect(),
            found_pages: plan.found_pages,
            done: Vec::new(),
        })
    }
}

pub(crate) fn not_available() -> GoalFailure {
    let message = "this device cannot run the AI CLI";
    GoalFailure::new(GoalFailureCode::NotAvailable, message)
}

impl Calls {
    /// Waits for the answer, which does not count if the call was cancelled.
    pub(crate) fn run<T>(
        &self,
        id: String,
        ask: impl FnOnce(&dyn Permission) -> Result<T, AiError>,
    ) -> Result<T, GoalFailure> {
        let call = self.start(id)?;
        let answer = ask(&call.permission)?;
        // The user can cancel after the AI has answered.
        call.permission.check()?;
        Ok(answer)
    }

    fn start(&self, id: String) -> Result<Call<'_>, GoalFailure> {
        let mut calls = self.lock();
        if calls.cancelled.contains(&id) {
            return Err(AiError::Cancelled.into());
        }
        if calls.running.contains_key(&id) {
            let message = "a call with this id runs already";
            return Err(GoalFailure::new(GoalFailureCode::AlreadyRunning, message));
        }
        let permission = Cancellable::default();
        calls.running.insert(id.clone(), permission.clone());
        Ok(Call {
            calls: self,
            id,
            permission,
        })
    }

    /// Also if the call has not started yet.
    pub(crate) fn cancel(&self, id: String) {
        let mut calls = self.lock();
        match calls.running.get(&id) {
            Some(permission) => permission.cancel(),
            None => {
                calls.cancelled.insert(id);
            }
        }
    }

    fn lock(&self) -> MutexGuard<'_, CallIds> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

/// Counts as running until it is dropped, also by a panic.
struct Call<'a> {
    calls: &'a Calls,
    id: String,
    permission: Cancellable,
}

impl Drop for Call<'_> {
    fn drop(&mut self) {
        self.calls.lock().running.remove(&self.id);
    }
}

fn find(store: &GoalStore, id: Uuid) -> Result<Goal, GoalFailure> {
    let found = store.load()?.items.into_iter().find(|goal| goal.id() == id);
    Ok(found.ok_or(GoalError::NotFound(id))?)
}

fn changed() -> GoalFailure {
    let message = "the goal changed since it was read";
    GoalFailure::new(GoalFailureCode::Conflict, message)
}

fn find_trashed(store: &GoalStore, revision: &str) -> Result<TrashedGoal, GoalFailure> {
    let mut found = store.load_trash()?.items.into_iter();
    found
        .find(|trashed| trashed.revision() == revision)
        .ok_or_else(|| {
            let message = "the goal in the trash changed or disappeared since it was read";
            GoalFailure::new(GoalFailureCode::Conflict, message)
        })
}

#[derive(Debug, Deserialize)]
pub struct GoalInput {
    title: String,
    end: String,
}

impl GoalInput {
    fn details(self) -> Result<GoalDetails, GoalFailure> {
        Ok(GoalDetails {
            title: self.title,
            end: parse_day(&self.end)?,
        })
    }
}

#[derive(Debug, Deserialize)]
pub struct TaskInput {
    week: String,
    title: String,
}

impl TaskInput {
    fn task(self) -> Result<NewTask, GoalFailure> {
        Ok(NewTask {
            week: parse_day(&self.week)?,
            title: self.title,
        })
    }
}

fn new_tasks(tasks: Vec<TaskInput>) -> Result<Vec<NewTask>, GoalFailure> {
    tasks.into_iter().map(TaskInput::task).collect()
}

fn parse_day(text: &str) -> Result<Day, GoalFailure> {
    Day::parse(text)
        .ok_or_else(|| GoalFailure::new(GoalFailureCode::InvalidInput, "a day is not a date"))
}

#[derive(Debug, Serialize)]
pub struct GoalList {
    goals: Vec<GoalView>,
    /// How many goal files could not be read.
    unreadable: usize,
}

#[derive(Debug, Serialize)]
pub struct TodayTaskList {
    tasks: Vec<TodayTaskView>,
    /// How many goal files could not be read.
    unreadable: usize,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct TodayTaskView {
    goal_id: Uuid,
    goal_title: String,
    id: Uuid,
    week: String,
    title: String,
    done: bool,
    carried_over: bool,
}

impl TodayTaskView {
    fn new(today: &TodayTask) -> Self {
        Self {
            goal_id: today.goal_id,
            goal_title: today.goal_title.clone(),
            id: today.task.id(),
            week: today.task.week().to_string(),
            title: today.task.title().to_owned(),
            done: today.task.completed_at().is_some(),
            carried_over: today.is_carried_over,
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GoalView {
    id: Uuid,
    /// Of the goal with all of its tasks.
    revision: String,
    /// Of what a plan is made from, which completion does not change.
    plan_token: String,
    title: String,
    end: String,
    tasks: Vec<TaskView>,
    /// Those that have tasks, earliest first.
    weeks: Vec<ProgressView>,
}

#[derive(Debug, Serialize)]
struct TaskView {
    id: Uuid,
    week: String,
    title: String,
    done: bool,
}

#[derive(Debug, Serialize)]
struct ProgressView {
    week: String,
    done: usize,
    total: usize,
}

impl GoalView {
    fn new(goal: &Goal) -> Self {
        let details = goal.details().clone();
        let tasks = goal.tasks().iter().map(|task| TaskView {
            id: task.id(),
            week: task.week().to_string(),
            title: task.title().to_owned(),
            done: task.completed_at().is_some(),
        });
        let weeks = progress(goal).into_iter().map(|progress| ProgressView {
            week: progress.week.to_string(),
            done: progress.done,
            total: progress.total,
        });
        Self {
            id: goal.id(),
            revision: goal.revision(),
            plan_token: goal.plan_token(),
            title: details.title,
            end: details.end.to_string(),
            tasks: tasks.collect(),
            weeks: weeks.collect(),
        }
    }
}

/// What the AI proposes. Nothing of it is saved.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Proposal {
    /// All that the plan covers, also those without a task.
    weeks: Vec<WeekView>,
    tasks: Vec<ProposedTask>,
    /// The pages that the plan is based on. They are not part of a saved goal.
    sources: Vec<SourceView>,
    /// Whether a search returned a page, also if it is not in `sources`.
    found_pages: bool,
    /// The tasks of the saved goal that the AI was told are done.
    done: Vec<Uuid>,
}

#[derive(Debug, Serialize)]
struct WeekView {
    /// The Monday.
    start: String,
    end: String,
}

impl WeekView {
    fn new(week: &PlanWeek) -> Self {
        Self {
            start: week.start.to_string(),
            end: week.end.to_string(),
        }
    }
}

#[derive(Debug, Serialize)]
struct ProposedTask {
    week: String,
    title: String,
}

impl ProposedTask {
    fn new(task: &NewTask) -> Self {
        Self {
            week: task.week.to_string(),
            title: task.title.clone(),
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum GoalFailureCode {
    InvalidInput,
    EmptyTitle,
    NotMonday,
    WeekAfterEnd,
    EndPassed,
    TooManyWeeks,
    NotFound,
    TaskNotFound,
    AlreadyExists,
    Conflict,
    NotAvailable,
    AlreadyRunning,
    Cancelled,
    CliNotInstalled,
    NotLoggedIn,
    NotSubscription,
    CustomEnvironment,
    UsageLimit,
    Timeout,
    CliFailed,
    UnusableAnswer,
    BrowserFailed,
    NotUtf8,
    OutsideRoot,
    Io,
    Internal,
}

/// `message` is for developers. It never has a path or text of the user.
#[derive(Debug, Serialize)]
pub struct GoalFailure {
    code: GoalFailureCode,
    message: String,
}

impl GoalFailure {
    pub(crate) fn new(code: GoalFailureCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}

impl From<GoalError> for GoalFailure {
    fn from(error: GoalError) -> Self {
        let code = match &error {
            GoalError::NotFound(_) => GoalFailureCode::NotFound,
            GoalError::TaskNotFound(_) => GoalFailureCode::TaskNotFound,
            GoalError::AlreadyExists(_) => GoalFailureCode::AlreadyExists,
            GoalError::EmptyTitle => GoalFailureCode::EmptyTitle,
            GoalError::NotMonday(_) => GoalFailureCode::NotMonday,
            GoalError::WeekAfterEnd(_) => GoalFailureCode::WeekAfterEnd,
            GoalError::EndPassed => GoalFailureCode::EndPassed,
            GoalError::TooManyWeeks => GoalFailureCode::TooManyWeeks,
            GoalError::Storage(error) => return error.code.into(),
        };
        Self::new(code, error.to_string())
    }
}

impl From<StorageError> for GoalFailure {
    fn from(error: StorageError) -> Self {
        error.code.into()
    }
}

/// Without the error's own message, which can hold a path or a part of the file.
impl From<StorageErrorCode> for GoalFailure {
    fn from(code: StorageErrorCode) -> Self {
        let message = storage_message(code);
        let code = match code {
            StorageErrorCode::Conflict => GoalFailureCode::Conflict,
            StorageErrorCode::NotUtf8 => GoalFailureCode::NotUtf8,
            StorageErrorCode::OutsideRoot => GoalFailureCode::OutsideRoot,
            StorageErrorCode::Io => GoalFailureCode::Io,
        };
        Self::new(code, message)
    }
}

impl From<AiError> for GoalFailure {
    fn from(error: AiError) -> Self {
        let code = match &error {
            AiError::Cancelled => GoalFailureCode::Cancelled,
            AiError::CliNotInstalled => GoalFailureCode::CliNotInstalled,
            AiError::NotLoggedIn => GoalFailureCode::NotLoggedIn,
            AiError::NotSubscription => GoalFailureCode::NotSubscription,
            AiError::CustomEnvironment(_) => GoalFailureCode::CustomEnvironment,
            AiError::UsageLimit => GoalFailureCode::UsageLimit,
            AiError::Timeout => GoalFailureCode::Timeout,
            AiError::CliFailed(_) => GoalFailureCode::CliFailed,
            AiError::UnusableAnswer => GoalFailureCode::UnusableAnswer,
            // Only a call about a memo can fail with these.
            AiError::NoConsent
            | AiError::AutoTidyOff
            | AiError::MemoChanged
            | AiError::ExcludedFromAi
            | AiError::EmptyMemo => GoalFailureCode::Internal,
        };
        Self::new(code, ai_message(&error))
    }
}

impl From<BadArgument> for GoalFailure {
    fn from(_: BadArgument) -> Self {
        // The error itself can quote the argument.
        let message = "an argument is missing or not of its type";
        Self::new(GoalFailureCode::InvalidInput, message)
    }
}

async fn with_store<T: Send + 'static>(
    store: &GoalStore,
    call: impl FnOnce(&GoalStore) -> Result<T, GoalFailure> + Send + 'static,
) -> Result<T, GoalFailure> {
    let store = store.clone();
    blocking(move || call(&store)).await
}

/// The CLI and file access block.
pub(crate) async fn blocking<T: Send + 'static>(
    call: impl FnOnce() -> Result<T, GoalFailure> + Send + 'static,
) -> Result<T, GoalFailure> {
    spawn_blocking(call).await.unwrap_or_else(|_| {
        // The error itself could quote what a panic said.
        let message = "the command stopped unexpectedly";
        Err(GoalFailure::new(GoalFailureCode::Internal, message))
    })
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::sync::OnceLock;

    use deskloom_core::calendar::{Access, AccessStatus};
    use deskloom_core::fake::FakeCalendar;
    use deskloom_core::memo::MemoStore;
    use deskloom_core::todo::TodoStore;
    use deskloom_core::web::WebSource;
    use serde_json::{json, Value};
    use tauri::{
        ipc::{CallbackFn, InvokeBody},
        test::{get_ipc_response, mock_builder, mock_context, noop_assets, MockRuntime},
        webview::InvokeRequest,
        WebviewWindow, WebviewWindowBuilder,
    };
    use tempfile::TempDir;

    use super::*;

    const ID: &str = "0b8e6c1a-3d52-4f0b-9c77-5a1e2f4d8b90";

    type Answer = Result<ProposedPlan, AiError>;

    struct Root {
        folder: TempDir,
        window: WebviewWindow<MockRuntime>,
        /// The input of each call to the AI.
        asked: Arc<Mutex<Vec<Value>>>,
    }

    impl Root {
        /// `ask` can use the window, as the user can during a call.
        fn new(
            ask: impl Fn(&WebviewWindow<MockRuntime>, &dyn Permission) -> Answer + Send + Sync + 'static,
        ) -> Self {
            let asked = Arc::<Mutex<Vec<_>>>::default();
            let shared = Arc::new(OnceLock::new());
            let (calls, inner) = (asked.clone(), shared.clone());
            let ask: AskAi = Arc::new(move |request, permission| {
                let input = serde_json::from_str(request.input()).unwrap();
                calls.lock().unwrap().push(input);
                ask(inner.get().unwrap(), permission)
            });
            let root = Self::with(Some(ask), asked);
            assert!(shared.set(root.window.clone()).is_ok());
            root
        }

        fn with(ask: Option<AskAi>, asked: Arc<Mutex<Vec<Value>>>) -> Self {
            let folder = tempfile::tempdir().unwrap();
            let access = Access {
                events: AccessStatus::NotDetermined,
                reminders: AccessStatus::NotDetermined,
            };
            let calendar = Arc::new(FakeCalendar::new(access, vec![]));
            let app = crate::commands::register(mock_builder(), calendar)
                .manage(GoalStore::new(folder.path()))
                .manage(MemoStore::new(folder.path()))
                .manage(TodoStore::new(folder.path()))
                .manage(Planner::with(ask))
                // A Wednesday. It is still Tuesday in UTC.
                .manage::<Clock>(|| "2026-03-11T08:00:00+09:00".parse().unwrap())
                .manage::<MoveToTrash>(|path| fs::rename(path, path.with_extension("discarded")))
                .build(mock_context(noop_assets()))
                .unwrap();
            let window = WebviewWindowBuilder::new(&app, "main", Default::default())
                .build()
                .unwrap();
            Self {
                folder,
                window,
                asked,
            }
        }

        fn call(&self, command: &str, args: Value) -> Result<Value, Value> {
            invoke(&self.window, command, args)
        }

        fn code(&self, command: &str, args: Value) -> String {
            let error = self.call(command, args).unwrap_err();
            error["code"].as_str().unwrap().to_owned()
        }

        fn propose(&self, request_id: &str) -> Result<Value, Value> {
            let args = json!({ "requestId": request_id, "goal": goal() });
            self.call("propose_goal", args)
        }

        fn create(&self, tasks: Value) -> Value {
            let args = json!({ "goal": goal(), "tasks": tasks });
            self.call("create_goal", args).unwrap()
        }

        /// Calls a command with the id and the revision of the goal, and with `more`.
        fn change(&self, command: &str, goal: &Value, more: Value) -> Result<Value, Value> {
            let mut args = json!({ "id": goal["id"], "revision": goal["revision"] });
            let more = more.as_object().unwrap().clone();
            args.as_object_mut().unwrap().extend(more);
            self.call(command, args)
        }

        fn approve(&self, goal: &Value, kept: Value, tasks: Value) -> Result<Value, Value> {
            let args = json!({
                "id": goal["id"],
                "planToken": goal["planToken"],
                "kept": kept,
                "tasks": tasks,
            });
            self.call("approve_goal_plan", args)
        }

        fn goals(&self) -> Value {
            self.call("list_goals", json!({})).unwrap()["goals"].clone()
        }

        fn trash(&self) -> Value {
            self.call("list_trash", json!({})).unwrap()["items"].clone()
        }

        fn has(&self, name: &str) -> bool {
            self.folder.path().join(name).exists()
        }
    }

    fn invoke(window: &WebviewWindow<MockRuntime>, cmd: &str, args: Value) -> Result<Value, Value> {
        let request = InvokeRequest {
            cmd: cmd.into(),
            callback: CallbackFn(0),
            error: CallbackFn(1),
            url: "tauri://localhost".parse().unwrap(),
            body: InvokeBody::Json(args),
            headers: Default::default(),
            invoke_key: tauri::test::INVOKE_KEY.to_string(),
        };
        get_ipc_response(window, request).map(|body| body.deserialize().unwrap())
    }

    fn cancel(window: &WebviewWindow<MockRuntime>, request_id: &str) {
        invoke(
            window,
            "cancel_proposal",
            json!({ "requestId": request_id }),
        )
        .unwrap();
    }

    fn goal() -> Value {
        json!({ "title": "자격증 따기", "end": "2026-03-20" })
    }

    fn task(week: &str, title: &str) -> Value {
        json!({ "week": week, "title": title })
    }

    fn answer() -> Answer {
        let task = |week, title: &str| NewTask {
            week: Day::parse(week).unwrap(),
            title: title.into(),
        };
        Ok(ProposedPlan {
            tasks: vec![
                task("2026-03-09", "시험 범위 확인"),
                task("2026-03-16", "기출 풀기"),
            ],
            sources: vec![WebSource {
                url: "https://exam.example/a".into(),
                title: "출제기준".into(),
                is_official: true,
            }],
            found_pages: true,
        })
    }

    /// The source of [`answer`].
    fn sources() -> Value {
        json!([{ "url": "https://exam.example/a", "title": "출제기준", "isOfficial": true }])
    }

    #[test]
    fn a_proposal_is_saved_only_when_the_user_approves_it() {
        let root = Root::new(|_, _| answer());

        let proposal = root.propose("1").unwrap();

        assert_eq!(
            proposal,
            json!({
                "weeks": [
                    { "start": "2026-03-09", "end": "2026-03-15" },
                    { "start": "2026-03-16", "end": "2026-03-20" },
                ],
                "tasks": [
                    { "week": "2026-03-09", "title": "시험 범위 확인" },
                    { "week": "2026-03-16", "title": "기출 풀기" },
                ],
                "sources": sources(),
                "foundPages": true,
                "done": [],
            })
        );
        assert_eq!(fs::read_dir(root.folder.path()).unwrap().count(), 0);

        let created = root.create(proposal["tasks"].clone());
        assert_eq!(created["title"], "자격증 따기");
        assert_eq!(created["end"], "2026-03-20");
        assert_eq!(created["tasks"][1]["title"], "기출 풀기");
        assert_eq!(created["tasks"][1]["done"], false);
        assert_eq!(root.goals(), json!([created]));
    }

    #[test]
    fn a_new_plan_is_made_from_what_is_left_and_keeps_what_is_done() {
        let root = Root::new(|_, _| answer());
        let first = json!([
            task("2026-03-09", "책 사기"),
            task("2026-03-16", "1장 읽기")
        ]);
        let created = root.create(first);
        let args = json!({ "id": created["id"], "taskId": created["tasks"][0]["id"] });
        let goal = root.call("complete_goal_task", args).unwrap();

        let again = json!({ "requestId": "1", "id": goal["id"], "planToken": goal["planToken"] });
        let proposal = root.call("propose_goal_again", again).unwrap();

        let asked = root.asked.lock().unwrap()[0].clone();
        assert_eq!(asked["today"], "2026-03-11");
        assert_eq!(asked["done"], json!(["책 사기"]));
        assert_eq!(asked["left"], json!(["1장 읽기"]));
        assert_eq!(proposal["sources"], sources());
        assert_eq!(root.goals(), json!([goal]));

        let approved = root.approve(&goal, json!([]), proposal["tasks"].clone());
        let approved = approved.unwrap();
        let tasks = approved["tasks"].as_array().unwrap();
        let titles: Vec<_> = tasks.iter().map(|task| &task["title"]).collect();
        assert_eq!(titles, ["책 사기", "시험 범위 확인", "기출 풀기"]);
        assert_eq!(approved["tasks"][0]["done"], true);
        assert_eq!(root.goals(), json!([approved]));
    }

    #[test]
    fn a_goal_that_changed_is_neither_sent_nor_given_a_plan_for_its_old_version() {
        let root = Root::new(|_, _| answer());
        let seen = root.create(json!([task("2026-03-09", "책 사기")]));
        let renamed = json!({
            "taskId": seen["tasks"][0]["id"],
            "task": task("2026-03-09", "책 빌리기"),
        });
        let now = root.change("edit_goal_task", &seen, renamed).unwrap();

        let token = seen["planToken"].clone();
        for (command, more) in [
            (
                "propose_goal_again",
                json!({ "requestId": "1", "planToken": token }),
            ),
            (
                "approve_goal_plan",
                json!({ "planToken": token, "kept": [], "tasks": [] }),
            ),
            ("edit_goal", json!({ "goal": goal() })),
            ("delete_goal", json!({})),
        ] {
            let error = root.change(command, &seen, more).unwrap_err();
            assert_eq!(error["code"], "conflict", "{command}");
        }
        assert_eq!(root.goals(), json!([now]));
        assert_eq!(*root.asked.lock().unwrap(), [json!(null); 0]);
    }

    #[test]
    fn a_task_that_is_checked_during_a_call_is_kept_by_its_plan() {
        let root = Root::new(|window, _| {
            let goals = invoke(window, "list_goals", json!({})).unwrap();
            let goal = &goals["goals"][0];
            let args = json!({ "id": goal["id"], "taskId": goal["tasks"][0]["id"] });
            invoke(window, "complete_goal_task", args).unwrap();
            answer()
        });
        let goal = root.create(json!([task("2026-03-09", "책 사기")]));
        let args = json!({ "requestId": "1", "id": goal["id"], "planToken": goal["planToken"] });
        let proposal = root.call("propose_goal_again", args).unwrap();

        let approved = root.approve(&goal, json!([]), proposal["tasks"].clone());

        let approved = approved.unwrap();
        assert_eq!(approved["tasks"][0]["title"], "책 사기");
        assert_eq!(approved["tasks"][0]["done"], true);
        assert_eq!(approved["tasks"][1]["title"], "시험 범위 확인");
    }

    #[test]
    fn a_proposal_names_the_done_tasks_it_was_made_with_and_they_stay_when_unchecked() {
        let root = Root::new(|_, _| answer());
        let seen = root.create(json!([task("2026-03-09", "책 사기")]));
        let args = json!({ "id": seen["id"], "taskId": seen["tasks"][0]["id"] });
        // Another device, so the screen still shows the task as open.
        root.call("complete_goal_task", args.clone()).unwrap();

        let again = json!({ "requestId": "1", "id": seen["id"], "planToken": seen["planToken"] });
        let proposal = root.call("propose_goal_again", again).unwrap();
        assert_eq!(proposal["done"], json!([seen["tasks"][0]["id"]]));
        root.call("uncomplete_goal_task", args).unwrap();
        let approved = root.approve(&seen, proposal["done"].clone(), proposal["tasks"].clone());

        let approved = approved.unwrap();
        assert_eq!(approved["tasks"][0]["title"], "책 사기");
        assert_eq!(approved["tasks"][0]["done"], false);
    }

    #[test]
    fn today_lists_the_tasks_up_to_this_week_with_their_goal() {
        let root = Root::new(|_, _| answer());
        let created = root.create(json!([
            task("2026-03-09", "책 사기"),
            task("2026-03-02", "접수하기"),
            task("2026-03-16", "1장 읽기"),
        ]));
        let args = json!({ "id": created["id"], "taskId": created["tasks"][0]["id"] });
        root.call("complete_goal_task", args).unwrap();

        let list = root.call("list_today_goal_tasks", json!({})).unwrap();

        assert_eq!(
            list,
            json!({
                "tasks": [
                    {
                        "goalId": created["id"],
                        "goalTitle": "자격증 따기",
                        "id": created["tasks"][1]["id"],
                        "week": "2026-03-02",
                        "title": "접수하기",
                        "done": false,
                        "carriedOver": true,
                    },
                    {
                        "goalId": created["id"],
                        "goalTitle": "자격증 따기",
                        "id": created["tasks"][0]["id"],
                        "week": "2026-03-09",
                        "title": "책 사기",
                        "done": true,
                        "carriedOver": false,
                    },
                ],
                "unreadable": 0,
            })
        );
    }

    #[test]
    fn a_cancel_that_comes_before_its_call_stops_only_that_call() {
        let root = Root::new(|_, _| answer());
        cancel(&root.window, "1");
        assert_eq!(root.propose("1").unwrap_err()["code"], "cancelled");
        assert_eq!(root.asked.lock().unwrap().len(), 0);
        root.propose("2").unwrap();
    }

    #[test]
    fn a_cancel_during_a_call_ends_its_permission_and_drops_a_late_answer() {
        let root = Root::new(|window, permission| {
            assert_eq!(permission.check(), Ok(()));
            cancel(window, "1");
            assert_eq!(permission.check(), Err(AiError::Cancelled));
            answer()
        });
        assert_eq!(root.propose("1").unwrap_err()["code"], "cancelled");
    }

    #[test]
    fn a_cancel_of_an_earlier_call_leaves_the_running_one_alone() {
        let root = Root::new(|window, _| {
            cancel(window, "1");
            answer()
        });
        root.propose("2").unwrap();
    }

    #[test]
    fn a_request_runs_only_once_at_a_time_also_after_a_crash() {
        let second = Arc::new(OnceLock::new());
        let (inner, is_first) = (second.clone(), Mutex::new(true));
        let root = Root::new(move |window, _| {
            let args = json!({ "requestId": "1", "goal": goal() });
            if std::mem::take(&mut *is_first.lock().unwrap()) {
                inner.set(invoke(window, "propose_goal", args)).unwrap();
                panic!("비밀");
            }
            answer()
        });
        let error = root.propose("1").unwrap_err();
        let message = "the command stopped unexpectedly";
        assert_eq!(error, json!({ "code": "internal", "message": message }));
        let second = second.get().unwrap().as_ref().unwrap_err();
        assert_eq!(second["code"], "alreadyRunning");
        assert_eq!(root.asked.lock().unwrap().len(), 1);
        root.propose("1").unwrap();
    }

    #[test]
    fn each_failure_of_the_ai_has_a_code_and_tells_no_path() {
        for (error, code) in [
            (AiError::CliNotInstalled, "cliNotInstalled"),
            (AiError::NotLoggedIn, "notLoggedIn"),
            (AiError::NotSubscription, "notSubscription"),
            (
                AiError::CustomEnvironment("/home/someone/.claude.json".into()),
                "customEnvironment",
            ),
            (AiError::UsageLimit, "usageLimit"),
            (AiError::Timeout, "timeout"),
            (
                AiError::CliFailed("start: /home/someone/claude".into()),
                "cliFailed",
            ),
            (AiError::UnusableAnswer, "unusableAnswer"),
        ] {
            let root = Root::new(move |_, _| Err(error.clone()));
            let failure = root.propose("1").unwrap_err();
            assert_eq!(failure["code"], code);
            assert!(!failure.to_string().contains("someone"), "{failure}");
            assert!(!root.has("goals"));
        }
    }

    #[test]
    fn a_device_without_the_cli_says_so_but_saves_a_goal() {
        let root = Root::with(None, Arc::default());
        assert_eq!(root.propose("1").unwrap_err()["code"], "notAvailable");
        let created = root.create(json!([]));
        assert_eq!(root.goals(), json!([created]));
    }

    #[test]
    fn tasks_are_added_edited_checked_and_deleted() {
        let root = Root::new(|_, _| answer());
        let created = root.create(json!([task("2026-03-09", "책 사기")]));
        let id = &created["id"];
        let add = json!({ "id": id, "task": task("2026-03-09", " 1장 읽기 ") });
        let goal = root.call("add_goal_task", add).unwrap();
        assert_eq!(goal["tasks"][1]["title"], "1장 읽기");
        let book = json!({ "id": id, "taskId": goal["tasks"][0]["id"] });
        let goal = root.call("complete_goal_task", book.clone()).unwrap();
        assert_eq!(
            goal["weeks"],
            json!([{ "week": "2026-03-09", "done": 1, "total": 2 }])
        );

        let moved = json!({
            "taskId": goal["tasks"][1]["id"],
            "task": task("2026-03-16", "2장 읽기"),
        });
        let goal = root.change("edit_goal_task", &goal, moved).unwrap();
        assert_eq!(goal["tasks"][1]["title"], "2장 읽기");
        assert_eq!(
            goal["weeks"],
            json!([
                { "week": "2026-03-09", "done": 1, "total": 1 },
                { "week": "2026-03-16", "done": 0, "total": 1 },
            ])
        );

        let goal = root.call("uncomplete_goal_task", book).unwrap();
        assert_eq!(goal["tasks"][0]["done"], false);
        let first = json!({ "taskId": goal["tasks"][0]["id"] });
        let left = root.change("delete_goal_task", &goal, first).unwrap();
        assert_eq!(left["tasks"], json!([goal["tasks"][1]]));
        assert_eq!(root.goals(), json!([left]));
    }

    #[test]
    fn a_goal_is_edited_without_its_tasks() {
        let root = Root::new(|_, _| answer());
        let created = root.create(json!([task("2026-03-09", "책 사기")]));
        let changed = json!({
            "goal": { "title": "면허 따기", "end": "2026-04-30" },
        });
        let edited = root.change("edit_goal", &created, changed).unwrap();
        assert_eq!(edited["title"], "면허 따기");
        assert_eq!(edited["end"], "2026-04-30");
        assert_eq!(edited["tasks"], created["tasks"]);
    }

    #[test]
    fn a_deleted_goal_is_in_the_trash_and_can_be_restored_once() {
        let root = Root::new(|_, _| answer());
        let created = root.create(json!([task("2026-03-09", "책 사기")]));
        let args = json!({ "id": created["id"], "taskId": created["tasks"][0]["id"] });
        let goal = root.call("complete_goal_task", args).unwrap();

        let trashed = root.change("delete_goal", &goal, json!({})).unwrap();

        assert_eq!(root.goals(), json!([]));
        assert_eq!(
            root.trash(),
            json!([{
                "kind": "goal", "revision": trashed, "title": "자격증 따기", "end": "2026-03-20",
                "done": 1, "total": 1, "deletedAt": "2026-03-10T23:00:00Z",
            }])
        );
        let args = json!({ "revision": trashed });
        assert_eq!(root.call("restore_goal", args.clone()).unwrap(), goal);
        assert_eq!(root.goals(), json!([goal]));
        assert_eq!(root.trash(), json!([]));
        assert_eq!(root.code("restore_goal", args), "conflict");
    }

    #[test]
    fn a_goal_in_the_trash_is_discarded_in_the_version_the_user_saw() {
        let root = Root::new(|_, _| answer());
        let goal = root.create(json!([]));
        let trashed = root.change("delete_goal", &goal, json!({})).unwrap();
        let seen = json!({ "revision": goal["revision"] });
        assert_eq!(root.code("discard_goal", seen), "conflict");
        assert_eq!(root.trash().as_array().unwrap().len(), 1);
        let args = json!({ "revision": trashed });
        root.call("discard_goal", args).unwrap();
        assert_eq!(root.trash(), json!([]));
        assert_eq!(root.goals(), json!([]));
    }

    #[test]
    fn goals_are_listed_by_their_end_next_to_the_unreadable_count() {
        let root = Root::new(|_, _| answer());
        let later = root.create(json!([]));
        let args = json!({ "goal": { "title": "먼저", "end": "2026-03-12" }, "tasks": [] });
        let sooner = root.call("create_goal", args).unwrap();
        // The parser names the text that it did not expect.
        write(&root, "\"비밀\"");
        assert_eq!(
            root.call("list_goals", json!({})).unwrap(),
            json!({ "goals": [sooner, later], "unreadable": 1 })
        );
        let task = json!({ "id": ID, "task": task("2026-03-09", "a") });
        let error = root.call("add_goal_task", task).unwrap_err();
        let message = "a file could not be read or written";
        assert_eq!(error, json!({ "code": "io", "message": message }));
    }

    fn write(root: &Root, content: &str) {
        let name = format!("goals/{}.json", ID.to_uppercase());
        fs::write(root.folder.path().join(name), content).unwrap();
    }

    #[test]
    fn a_goal_or_task_that_cannot_be_planned_has_a_code_and_is_not_sent() {
        let root = Root::new(|_, _| answer());
        let with = |key: &str, value: Value| {
            let mut goal = goal();
            goal[key] = value;
            goal
        };
        for (goal, code) in [
            (with("title", json!(" ")), "emptyTitle"),
            (with("end", json!("2026-03-10")), "endPassed"),
            (with("end", json!("2028-03-10")), "tooManyWeeks"),
            (with("end", json!("곧")), "invalidInput"),
        ] {
            let args = json!({ "requestId": "1", "goal": goal });
            assert_eq!(root.code("propose_goal", args), code);
        }
        assert_eq!(root.asked.lock().unwrap().len(), 0);

        for (task, code) in [
            (task("2026-03-09", " "), "emptyTitle"),
            (task("2026-03-10", "a"), "notMonday"),
            (task("2026-03-23", "a"), "weekAfterEnd"),
            (task("", "a"), "invalidInput"),
        ] {
            let args = json!({ "goal": goal(), "tasks": [task] });
            assert_eq!(root.code("create_goal", args), code);
        }
        assert_eq!(root.goals(), json!([]));

        let missing = json!({ "id": ID, "taskId": ID });
        assert_eq!(root.code("complete_goal_task", missing), "notFound");
        let args = json!({ "id": root.create(json!([]))["id"], "taskId": ID });
        assert_eq!(root.code("complete_goal_task", args), "taskNotFound");
    }

    #[test]
    fn an_unreadable_argument_is_invalid_input_and_is_not_quoted() {
        let root = Root::new(|_, _| answer());
        for (command, args) in [
            ("propose_goal", json!({ "requestId": "1", "goal": "비밀" })),
            ("cancel_proposal", json!({})),
            ("create_goal", json!({ "goal": goal(), "tasks": "비밀" })),
            ("delete_goal", json!({ "id": "비밀", "revision": "r" })),
        ] {
            let error = root.call(command, args).unwrap_err();
            assert_eq!(error["code"], "invalidInput", "{command}");
            assert!(!error.to_string().contains("비밀"), "{error}");
        }
    }
}
