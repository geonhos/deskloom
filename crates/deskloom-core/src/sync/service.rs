//! Runs the passes of [`Sync`] while the user wants them, and tells how they go.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

use super::relay::{Files, Relay};
use super::{Cloud, Sync, SyncError};
use crate::storage::{self, StorageError};

/// Which cloud folder the user chose, in the root.
const CHOICE: &str = "sync/folder.json";

/// The system tells about changes of the cloud folder, but not of all.
const INTERVAL: Duration = Duration::from_secs(3);

/// A folder in the cloud drive of the user.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Place {
    /// Finds the folder again after a restart.
    pub token: String,
    pub path: PathBuf,
}

/// Why nothing is exchanged.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Problem {
    /// The cloud drive is off on this device.
    NoDrive,
    /// The user chose a folder that is not in the cloud drive.
    NotInCloud,
    /// The user chose a folder with other things in it.
    OtherFolder,
    /// The chosen folder is gone, or the access to it.
    FolderMissing,
    /// The chosen folder cannot be read.
    CloudUnreadable,
    /// The files of the user on this device cannot be read.
    FilesUnreadable,
    Internal,
}

/// The cloud drive of the system. Its calls block.
pub trait Drive: Send + std::marker::Sync {
    /// Asks the user for the folder where the system needs that. `None` if they cancelled.
    fn choose(&self) -> Result<Option<Place>, Problem>;
    fn open(&self, token: &str) -> Result<Place, Problem>;
    fn cloud(&self, place: &Place) -> Box<dyn Cloud>;
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub is_on: bool,
    pub problem: Option<Problem>,
    /// Files that are not on this device yet.
    pub waiting: usize,
    /// Files that cannot be exchanged.
    pub failed: usize,
    /// The end of the last pass that worked.
    pub synced_at: Option<DateTime<Utc>>,
}

impl Status {
    /// Without the time, which every pass changes.
    fn is_like(&self, other: &Self) -> bool {
        let timeless = |status: &Self| Self {
            synced_at: None,
            ..status.clone()
        };
        timeless(self) == timeless(other) && self.synced_at.is_some() == other.synced_at.is_some()
    }
}

/// What the UI has to hear of.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum News {
    /// Files of the root changed.
    Files,
    /// The status changed, and not only its time.
    Status,
}

#[derive(Debug, Default)]
struct Shared {
    status: Status,
    /// The folder was just chosen.
    is_new: bool,
    /// Something happened that the next pass should not wait for.
    is_awake: bool,
}

/// Clones share everything. Use one per root.
#[derive(Clone)]
pub struct SyncService {
    root: PathBuf,
    drive: Arc<dyn Drive>,
    shared: Arc<Mutex<Shared>>,
    wake: Arc<Condvar>,
    pub(super) relay: Arc<Relay>,
}

impl SyncService {
    pub fn new(root: impl AsRef<Path>, drive: Arc<dyn Drive>) -> Self {
        let root = root.as_ref().to_owned();
        let service = Self {
            root,
            drive,
            shared: Arc::default(),
            wake: Arc::default(),
            relay: Arc::default(),
        };
        service.lock().status.is_on = service.choice().is_some();
        service
    }

    pub fn status(&self) -> Status {
        self.lock().status.clone()
    }

    /// Starts the exchange with a folder that the user chooses. Nothing changes if they cancel.
    pub fn turn_on(&self) -> Result<Status, Problem> {
        if let Some(place) = self.drive.choose()? {
            self.save_choice(&place).map_err(|_| Problem::Internal)?;
            let mut shared = self.lock();
            shared.status = Status {
                is_on: true,
                ..Status::default()
            };
            shared.is_new = true;
        }
        self.wake();
        Ok(self.status())
    }

    /// Both sides keep their files.
    pub fn turn_off(&self) -> Result<Status, Problem> {
        match fs::remove_file(self.root.join(CHOICE)) {
            Err(error) if error.kind() != io::ErrorKind::NotFound => return Err(Problem::Internal),
            _ => {}
        }
        self.lock().status = Status::default();
        Ok(self.status())
    }

    /// Has the next pass start soon.
    pub fn wake(&self) {
        self.lock().is_awake = true;
        self.wake.notify_all();
    }

    /// Never returns. `tell` is called on this thread, and `watch` with each folder that is opened.
    pub fn run(
        &self,
        clock: fn() -> DateTime<Utc>,
        mut watch: impl FnMut(&Place),
        tell: impl Fn(News),
    ) -> ! {
        let mut worker = Worker::default();
        loop {
            self.step(&mut worker, clock(), &mut watch, &tell);
            let shared = self.lock();
            let waited = self
                .wake
                .wait_timeout_while(shared, INTERVAL, |shared| !shared.is_awake);
            waited.unwrap_or_else(PoisonError::into_inner).0.is_awake = false;
        }
    }

    pub(super) fn step(
        &self,
        worker: &mut Worker,
        now: DateTime<Utc>,
        watch: &mut impl FnMut(&Place),
        tell: &impl Fn(News),
    ) {
        let Some(choice) = self.choice() else {
            worker.open = None;
            self.stop_helping();
            return;
        };
        let result = self.pass(worker, &choice, now, watch);
        let changed = result.as_ref().map_or(0, |outcome| outcome.changed);
        let is_news = {
            let mut shared = self.lock();
            // The user turned it off during the pass.
            if !shared.status.is_on {
                return;
            }
            let status = match result {
                Ok(outcome) => Status {
                    is_on: true,
                    problem: None,
                    waiting: outcome.waiting,
                    failed: outcome.failed,
                    synced_at: Some(now),
                },
                Err(problem) => Status {
                    problem: Some(problem),
                    ..shared.status.clone()
                },
            };
            let is_news = !status.is_like(&shared.status);
            shared.status = status;
            is_news
        };
        if changed > 0 {
            tell(News::Files);
        }
        if is_news {
            tell(News::Status);
        }
    }

    fn pass(
        &self,
        worker: &mut Worker,
        choice: &Place,
        now: DateTime<Utc>,
        watch: &mut impl FnMut(&Place),
    ) -> Result<super::Outcome, Problem> {
        let is_new = std::mem::take(&mut self.lock().is_new);
        if is_new {
            worker.open = None;
        }
        let place = match &worker.open {
            Some((token, place)) if *token == choice.token => place.clone(),
            _ => {
                let place = self.drive.open(&choice.token)?;
                if place.token != choice.token {
                    self.save_choice(&place).map_err(|_| Problem::Internal)?;
                }
                worker.open = Some((place.token.clone(), place.clone()));
                watch(&place);
                place
            }
        };
        let sync = match &mut worker.sync {
            Some(sync) => sync,
            none => none.insert(Sync::open(&self.root).map_err(problem_of)?),
        };
        if is_new {
            sync.publish_all();
            worker.files = Files::default();
        }
        let cloud = self.drive.cloud(&place);
        let outcome = sync.pass(cloud.as_ref(), now).map_err(|error| {
            // The folder can have moved, or the access can have ended.
            worker.open = None;
            // What is in memory can be ahead of what was saved.
            worker.sync = None;
            problem_of(error)
        })?;
        if let Some(sync) = &worker.sync {
            self.relay_questions(&mut worker.files, sync, cloud.as_ref(), now);
        }
        Ok(outcome)
    }

    fn choice(&self) -> Option<Place> {
        serde_json::from_slice(&storage::read(&self.root.join(CHOICE)).ok()?).ok()
    }

    fn save_choice(&self, place: &Place) -> Result<(), StorageError> {
        let path = self.root.join(CHOICE);
        let folder = path.parent().expect("the choice is in a folder");
        storage::reject_symlink(folder)?;
        fs::create_dir_all(folder).map_err(|error| StorageError::io(folder, error))?;
        let data = serde_json::to_vec(place).expect("a place is always valid JSON");
        storage::write_over(&path, &data).map_err(|error| StorageError::io(&path, error))
    }

    fn lock(&self) -> MutexGuard<'_, Shared> {
        self.shared.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

#[derive(Default)]
pub(super) struct Worker {
    sync: Option<Sync>,
    /// The token it was opened with, and the folder.
    open: Option<(String, Place)>,
    files: Files,
}

fn problem_of(error: SyncError) -> Problem {
    match error {
        SyncError::Root(_) => Problem::FilesUnreadable,
        SyncError::Cloud(_) => Problem::CloudUnreadable,
    }
}

#[cfg(test)]
mod tests {
    use std::cell::RefCell;

    use tempfile::TempDir;

    use super::super::CloudFolder;
    use super::*;

    /// A drive whose only folder is `path`.
    struct FakeDrive {
        path: PathBuf,
        answer: Mutex<Result<bool, Problem>>,
    }

    impl Drive for FakeDrive {
        fn choose(&self) -> Result<Option<Place>, Problem> {
            let is_chosen = (*self.answer.lock().unwrap())?;
            is_chosen.then(|| self.open("token")).transpose()
        }

        fn open(&self, token: &str) -> Result<Place, Problem> {
            if !self.path.exists() {
                return Err(Problem::FolderMissing);
            }
            Ok(Place {
                token: token.into(),
                path: self.path.clone(),
            })
        }

        fn cloud(&self, place: &Place) -> Box<dyn Cloud> {
            Box::new(CloudFolder(place.path.clone()))
        }
    }

    struct Device {
        root: TempDir,
        drive: Arc<FakeDrive>,
        service: SyncService,
        worker: RefCell<Worker>,
    }

    impl Device {
        fn new(folder: &Path) -> Self {
            let root = tempfile::tempdir().unwrap();
            let drive = Arc::new(FakeDrive {
                path: folder.to_owned(),
                answer: Mutex::new(Ok(true)),
            });
            let service = SyncService::new(root.path(), drive.clone());
            Self {
                root,
                drive,
                service,
                worker: RefCell::default(),
            }
        }

        fn write(&self, name: &str, content: &str) {
            fs::create_dir_all(self.root.path().join("memos")).unwrap();
            fs::write(self.root.path().join("memos").join(name), content).unwrap();
        }

        fn step(&self) -> Vec<News> {
            let news = RefCell::new(Vec::new());
            let now = "2026-03-10T00:00:00Z".parse().unwrap();
            let tell = |one| news.borrow_mut().push(one);
            self.service
                .step(&mut self.worker.borrow_mut(), now, &mut |_| {}, &tell);
            news.into_inner()
        }
    }

    #[test]
    fn nothing_is_exchanged_before_it_is_turned_on_or_after_it_is_turned_off() {
        let folder = tempfile::tempdir().unwrap();
        let count = || fs::read_dir(folder.path()).unwrap().count();
        let mac = Device::new(folder.path());
        mac.write("a.md", "가");
        assert_eq!(mac.step(), []);
        *mac.drive.answer.lock().unwrap() = Ok(false);
        assert!(!mac.service.turn_on().unwrap().is_on);
        *mac.drive.answer.lock().unwrap() = Err(Problem::NotInCloud);
        assert_eq!(mac.service.turn_on(), Err(Problem::NotInCloud));
        mac.step();
        assert_eq!(count(), 0);

        *mac.drive.answer.lock().unwrap() = Ok(true);
        assert!(mac.service.turn_on().unwrap().is_on);
        assert_eq!(mac.step(), [News::Status]);
        assert_eq!(count(), 1);
        assert_eq!(mac.step(), []);

        // A restart keeps it.
        assert!(
            SyncService::new(mac.root.path(), mac.drive.clone())
                .status()
                .is_on
        );
        mac.service.turn_off().unwrap();
        mac.write("b.md", "나");
        assert_eq!(mac.step(), []);
        assert_eq!(mac.service.status(), Status::default());
        let phone = Device::new(folder.path());
        phone.service.turn_on().unwrap();
        assert_eq!(phone.step(), [News::Files, News::Status]);
        let names = fs::read_dir(phone.root.path().join("memos")).unwrap();
        assert_eq!(names.count(), 1);
    }

    #[test]
    fn a_folder_that_is_gone_is_told_and_works_again_when_it_is_back() {
        let parent = tempfile::tempdir().unwrap();
        let folder = parent.path().join("deskloom");
        fs::create_dir(&folder).unwrap();
        let mac = Device::new(&folder);
        mac.write("a.md", "가");
        mac.service.turn_on().unwrap();
        mac.step();
        fs::rename(&folder, parent.path().join("moved")).unwrap();
        assert_eq!(mac.step(), [News::Status]);
        mac.step();
        let status = mac.service.status();
        assert!(status.is_on && status.synced_at.is_some());
        assert_eq!(status.problem, Some(Problem::FolderMissing));
        assert_eq!(mac.root.path().join("memos").read_dir().unwrap().count(), 1);

        fs::rename(parent.path().join("moved"), &folder).unwrap();
        mac.step();
        assert_eq!(mac.service.status().problem, None);
    }
}
