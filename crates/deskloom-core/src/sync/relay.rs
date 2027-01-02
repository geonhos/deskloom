//! Lets a device that cannot run an AI ask one that can, through the cloud folder. The one that asks
//! keeps its open questions in a file of its own folder there, and the one that helps answers in its
//! own. Both files hold only what is still open, so nothing of a memo stays in them.
//!
//! The helper knows a question only by its [`Kind`](crate::assistant::Kind). It changes no file of the
//! user: the device that asked checks the answer and uses it.

use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::{Condvar, Mutex, MutexGuard, PoisonError};
use std::thread;
use std::time::Duration;

use chrono::{DateTime, TimeDelta, Utc};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::service::SyncService;
use super::{Cloud, Sync};
use crate::ai::{AiError, Both, Cancellable, Permission};
use crate::assistant::{Answer, Ask, Assistant, SharedAssistant};
use crate::gate::AiGate;
use crate::memo::MemoStore;

/// Not `.json`, which is for the records of files.
const QUESTIONS: &str = "questions.ai";
const ANSWERS: &str = "answers.ai";

/// A file of a later format is left alone.
const FORMAT: u32 = 1;

/// One that a device left behind, because the app there ended.
const MAX_AGE: TimeDelta = TimeDelta::minutes(15);

/// Each is a process on the helper.
const MAX_JOBS: usize = 4;

/// How often a waiting call looks whether it may go on. It counts these and not the time, which also
/// passes while the system has stopped the app.
const TICK: Duration = Duration::from_millis(250);

#[derive(Debug, Clone, Copy)]
struct Patience {
    /// Until another device takes the question, in ticks. The cloud drive needs seconds each way.
    taken: u32,
    /// Until the answer comes after that. The helper gives up by itself before this.
    answered: u32,
}

impl Default for Patience {
    fn default() -> Self {
        Self {
            taken: 4 * 60,
            answered: 4 * 360,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Question {
    /// When the question was written first.
    asked_at: DateTime<Utc>,
    ask: Ask,
}

#[derive(Serialize, Deserialize)]
struct Questions {
    format: u32,
    questions: BTreeMap<String, Question>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
enum Reply {
    /// The helper took the question.
    Working,
    Answer(Answer),
    /// See [`code`].
    Error(String),
}

#[derive(Serialize, Deserialize)]
struct Answers {
    format: u32,
    answers: BTreeMap<String, Reply>,
}

struct Job {
    /// The device that asked.
    device: String,
    permission: Cancellable,
    reply: Option<Reply>,
}

#[derive(Default)]
struct Open {
    /// The questions of this device. The time is there once one was written.
    asked: BTreeMap<String, (Ask, Option<DateTime<Utc>>)>,
    replies: HashMap<String, Reply>,
    /// What this device does for others.
    jobs: BTreeMap<String, Job>,
    helper: Option<Helper>,
    patience: Patience,
}

#[derive(Default)]
pub(super) struct Relay {
    open: Mutex<Open>,
    /// Signalled when a reply comes.
    replied: Condvar,
}

/// The files of the relay in the cloud folder, as they were last.
#[derive(Default)]
pub(super) struct Files {
    written: HashMap<&'static str, Vec<u8>>,
    /// By name, with the stamp.
    read: HashMap<String, (String, Vec<u8>)>,
}

/// The AI of this device for the others. Here too, no memo is sent that the user excluded, or before
/// they agreed on this device.
#[derive(Clone)]
struct Helper {
    memos: MemoStore,
    gate: AiGate,
    assistant: SharedAssistant,
}

impl Helper {
    fn answer(&self, ask: Ask, permission: &dyn Permission) -> Result<Answer, AiError> {
        if !ask.kind.sends_memos() {
            return self.assistant.ask(ask, permission);
        }
        let loaded = self.memos.load().map_err(|_| AiError::MemoChanged)?;
        let mut memos = loaded.items;
        memos.retain(|memo| ask.memos.iter().any(|id| id == memo.id()));
        let call = self.gate.start_question(&memos);
        call.while_allowed(|| ())?;
        let answer = self.assistant.ask(ask, &Both(&call, permission))?;
        // The user can have taken a memo back after the AI has answered.
        call.while_allowed(|| ())?;
        Ok(answer)
    }
}

impl Relay {
    fn lock(&self) -> MutexGuard<'_, Open> {
        self.open.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

impl SyncService {
    /// Answers the questions of the other devices from now on. `gate` is that of the root.
    pub fn help_with(&self, root: impl AsRef<Path>, gate: AiGate, assistant: SharedAssistant) {
        self.relay.lock().helper = Some(Helper {
            memos: MemoStore::new(root),
            gate,
            assistant,
        });
    }

    /// Ends what runs for other devices.
    pub(super) fn stop_helping(&self) {
        for (_, job) in std::mem::take(&mut self.relay.lock().jobs) {
            job.permission.cancel();
        }
    }

    /// After each pass. What fails here is tried again after the next one.
    pub(super) fn relay_questions(
        &self,
        files: &mut Files,
        sync: &Sync,
        cloud: &dyn Cloud,
        now: DateTime<Utc>,
    ) {
        let own = &sync.state.device;
        let (has_helper, has_questions) = {
            let open = self.relay.lock();
            (open.helper.is_some(), !open.asked.is_empty())
        };
        let mut questions = BTreeMap::new();
        let mut answers = Vec::new();
        // Devices whose questions cannot be read now.
        let mut unknown = Vec::new();
        for file in &sync.listed {
            let Some((device, name)) = file.name.split_once('/') else {
                continue;
            };
            let is_wanted = match name {
                QUESTIONS => has_helper,
                ANSWERS => has_questions,
                _ => false,
            };
            if !is_wanted || device == own || Uuid::parse_str(device).is_err() {
                continue;
            }
            let is_known = |(stamp, _): &(String, _)| *stamp == file.stamp;
            if file.is_ready && !files.read.get(&file.name).is_some_and(is_known) {
                if let Ok(data) = cloud.read(&file.name) {
                    let entry = (file.stamp.clone(), data);
                    files.read.insert(file.name.clone(), entry);
                }
            }
            let data = files.read.get(&file.name).filter(|entry| is_known(entry));
            let data = data.map(|(_, data)| data.as_slice()).unwrap_or_default();
            if name == ANSWERS {
                if let Ok(Answers {
                    format: FORMAT,
                    answers: new,
                }) = serde_json::from_slice(data)
                {
                    answers.extend(new);
                }
                continue;
            }
            match serde_json::from_slice(data) {
                Ok(Questions {
                    format: FORMAT,
                    questions: new,
                }) => {
                    let new = new.into_iter();
                    questions.extend(new.map(|(id, question)| (id, (device.to_owned(), question))));
                }
                _ => unknown.push(device.to_owned()),
            }
        }
        files
            .read
            .retain(|name, _| sync.listed.iter().any(|file| file.name == *name));

        let (own_questions, own_answers) = {
            let mut open = self.relay.lock();
            for (id, reply) in answers {
                let is_final = |reply: &Reply| *reply != Reply::Working;
                // Another helper can still be working.
                if open.asked.contains_key(&id) && !open.replies.get(&id).is_some_and(is_final) {
                    open.replies.insert(id, reply);
                }
            }
            self.relay.replied.notify_all();
            self.take_over(&mut open, questions, &unknown, now);
            (written_questions(&mut open, now), written_answers(&open))
        };
        let contents = [
            (QUESTIONS, own_questions.0, own_questions.1),
            (ANSWERS, own_answers.0, own_answers.1),
        ];
        for (name, is_empty, data) in contents {
            let path = format!("{own}/{name}");
            let is_there = sync.listed.iter().any(|file| file.name == path);
            if (is_empty && !is_there && !files.written.contains_key(name))
                || (is_there && files.written.get(name) == Some(&data))
            {
                continue;
            }
            if cloud.write(&path, &data).is_ok() {
                files.written.insert(name, data);
            }
        }
    }

    /// Starts what is new, and ends what nobody waits for any more.
    fn take_over(
        &self,
        open: &mut Open,
        mut questions: BTreeMap<String, (String, Question)>,
        unknown: &[String],
        now: DateTime<Utc>,
    ) {
        questions.retain(|_, (_, question)| now - question.asked_at <= MAX_AGE);
        open.jobs.retain(|id, job| {
            let is_wanted = questions.contains_key(id) || unknown.contains(&job.device);
            if !is_wanted {
                job.permission.cancel();
            }
            is_wanted
        });
        let Some(helper) = open.helper.clone() else {
            return;
        };
        for (id, (device, question)) in questions {
            let running = open.jobs.values().filter(|job| job.reply.is_none());
            if open.jobs.contains_key(&id) || running.count() >= MAX_JOBS {
                continue;
            }
            let permission = Cancellable::default();
            let job = Job {
                device,
                permission: permission.clone(),
                reply: None,
            };
            open.jobs.insert(id.clone(), job);
            let (service, helper) = (self.clone(), helper.clone());
            thread::spawn(move || {
                let reply = match helper.answer(question.ask, &permission) {
                    Ok(answer) => Reply::Answer(answer),
                    Err(error) => Reply::Error(code(&error).into()),
                };
                if let Some(job) = service.relay.lock().jobs.get_mut(&id) {
                    job.reply = Some(reply);
                }
                service.wake();
            });
        }
    }

    fn wait_for(&self, id: &str, permission: &dyn Permission) -> Result<Answer, AiError> {
        let mut open = self.relay.lock();
        let patience = open.patience;
        let mut ticks = 0;
        let mut is_taken = false;
        loop {
            match open.replies.get(id) {
                Some(Reply::Answer(answer)) => {
                    let answer = answer.clone();
                    drop(open);
                    permission.check()?;
                    return Ok(answer);
                }
                Some(Reply::Error(code)) => return Err(error_of(code)),
                Some(Reply::Working) if !is_taken => (is_taken, ticks) = (true, 0),
                _ => {}
            }
            // The permission can wait for a lock that another call holds, so not with this one.
            drop(open);
            permission.check()?;
            if !self.status().is_on {
                return Err(AiError::NotAvailable);
            }
            match is_taken {
                false if ticks >= patience.taken => return Err(AiError::NoHelper),
                true if ticks >= patience.answered => return Err(AiError::Timeout),
                _ => ticks += 1,
            }
            open = self.relay.lock();
            if !matches!(open.replies.get(id), None | Some(Reply::Working)) {
                continue;
            }
            let waited = self.relay.replied.wait_timeout(open, TICK);
            open = waited.unwrap_or_else(PoisonError::into_inner).0;
        }
    }
}

/// Whether there are none, and the file.
fn written_questions(open: &mut Open, now: DateTime<Utc>) -> (bool, Vec<u8>) {
    let questions: BTreeMap<_, _> = open
        .asked
        .iter_mut()
        .map(|(id, (ask, asked_at))| {
            let question = Question {
                asked_at: *asked_at.get_or_insert(now),
                ask: ask.clone(),
            };
            (id.clone(), question)
        })
        .collect();
    let is_empty = questions.is_empty();
    let file = Questions {
        format: FORMAT,
        questions,
    };
    (is_empty, json(&file))
}

fn written_answers(open: &Open) -> (bool, Vec<u8>) {
    let replies = open.jobs.iter().map(|(id, job)| {
        let reply = job.reply.clone().unwrap_or(Reply::Working);
        (id.clone(), reply)
    });
    let file = Answers {
        format: FORMAT,
        answers: replies.collect(),
    };
    (open.jobs.is_empty(), json(&file))
}

fn json(file: &impl Serialize) -> Vec<u8> {
    serde_json::to_vec(file).expect("the file is always valid JSON")
}

/// The AI of another device of the user, which has to be on and run the app.
pub struct RemoteAssistant(pub SyncService);

impl Assistant for RemoteAssistant {
    fn is_available(&self) -> bool {
        self.0.status().is_on
    }

    fn ask(&self, ask: Ask, permission: &dyn Permission) -> Result<Answer, AiError> {
        if !self.is_available() {
            return Err(AiError::NotAvailable);
        }
        let id = Uuid::new_v4().hyphenated().to_string();
        let relay = &self.0.relay;
        permission.send(&mut || {
            relay.lock().asked.insert(id.clone(), (ask.clone(), None));
        })?;
        self.0.wake();
        let result = self.0.wait_for(&id, permission);
        {
            let mut open = relay.lock();
            open.asked.remove(&id);
            open.replies.remove(&id);
        }
        // Takes the question back.
        self.0.wake();
        result
    }
}

/// Without the details, which hold paths of the helper.
fn code(error: &AiError) -> &'static str {
    match error {
        AiError::NoConsent | AiError::HelperNoConsent => "noConsent",
        AiError::Cancelled => "cancelled",
        AiError::MemoChanged => "memoChanged",
        AiError::ExcludedFromAi => "excluded",
        AiError::EmptyMemo => "empty",
        AiError::CliNotInstalled => "cliNotInstalled",
        AiError::NotLoggedIn => "notLoggedIn",
        AiError::NotSubscription => "notSubscription",
        AiError::CustomEnvironment(_) => "customEnvironment",
        AiError::UsageLimit => "usageLimit",
        AiError::Timeout => "timeout",
        AiError::CliFailed(_) => "cliFailed",
        AiError::UnusableAnswer => "unusableAnswer",
        AiError::NotAvailable => "notAvailable",
        AiError::NoHelper => "noHelper",
    }
}

fn error_of(code: &str) -> AiError {
    match code {
        "noConsent" => AiError::HelperNoConsent,
        "memoChanged" => AiError::MemoChanged,
        "excluded" => AiError::ExcludedFromAi,
        "empty" => AiError::EmptyMemo,
        "cliNotInstalled" => AiError::CliNotInstalled,
        "notLoggedIn" => AiError::NotLoggedIn,
        "notSubscription" => AiError::NotSubscription,
        "customEnvironment" => AiError::CustomEnvironment(PathBuf::new()),
        "usageLimit" => AiError::UsageLimit,
        "timeout" => AiError::Timeout,
        "unusableAnswer" => AiError::UnusableAnswer,
        other => AiError::CliFailed(format!("on the other device: {other}")),
    }
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Arc;

    use serde_json::json;
    use tempfile::TempDir;

    use super::super::service::{Drive, Place, Problem, Worker};
    use super::super::CloudFolder;
    use super::*;
    use crate::assistant::Kind;
    use crate::tidy::TidyResult;

    struct Folder(PathBuf);

    impl Drive for Folder {
        fn choose(&self) -> Result<Option<Place>, Problem> {
            self.open("token").map(Some)
        }

        fn open(&self, token: &str) -> Result<Place, Problem> {
            Ok(Place {
                token: token.into(),
                path: self.0.clone(),
            })
        }

        fn cloud(&self, place: &Place) -> Box<dyn Cloud> {
            Box::new(CloudFolder(place.path.clone()))
        }
    }

    /// Exchanges all the time until it is dropped.
    struct Device {
        root: TempDir,
        service: SyncService,
        is_over: Arc<AtomicBool>,
    }

    impl Device {
        fn new(cloud: &TempDir) -> Self {
            let root = tempfile::tempdir().unwrap();
            let service = SyncService::new(root.path(), Arc::new(Folder(cloud.path().into())));
            service.turn_on().unwrap();
            let is_over = Arc::<AtomicBool>::default();
            let (own, over) = (service.clone(), is_over.clone());
            thread::spawn(move || {
                let mut worker = Worker::default();
                while !over.load(Ordering::Relaxed) {
                    own.step(&mut worker, now(), &mut |_| {}, &|_| {});
                    thread::sleep(Duration::from_millis(2));
                }
            });
            Self {
                root,
                service,
                is_over,
            }
        }

        fn gate(&self) -> AiGate {
            AiGate::new(self.root.path())
        }
    }

    impl Drop for Device {
        fn drop(&mut self) {
            self.is_over.store(true, Ordering::Relaxed);
        }
    }

    fn now() -> DateTime<Utc> {
        "2026-03-10T00:00:00Z".parse().unwrap()
    }

    struct Fake<F>(F);

    impl<F> Assistant for Fake<F>
    where
        F: Fn(Ask, &dyn Permission) -> Result<Answer, AiError> + Send + std::marker::Sync,
    {
        fn ask(&self, ask: Ask, permission: &dyn Permission) -> Result<Answer, AiError> {
            (self.0)(ask, permission)
        }
    }

    fn tidy(phone: &Device, body: &str) -> Result<TidyResult, AiError> {
        let memos = MemoStore::new(phone.root.path());
        let memo = memos.create(body, now()).unwrap();
        let assistant = RemoteAssistant(phone.service.clone());
        let known = crate::ai::Known::default();
        assistant.tidy(&memo, now().date_naive(), &known, &Cancellable::default())
    }

    /// Everything that the two files of the relay hold, once they are empty again.
    fn is_empty_in_the_end(cloud: &TempDir) -> bool {
        let is_empty = || {
            let devices = fs::read_dir(cloud.path()).unwrap();
            devices.flatten().all(|device| {
                [QUESTIONS, ANSWERS].iter().all(|name| {
                    let text = fs::read_to_string(device.path().join(name)).unwrap_or_default();
                    !text.contains("input") && !text.contains("answer\":")
                })
            })
        };
        (0..500).any(|_| {
            thread::sleep(Duration::from_millis(10));
            is_empty()
        })
    }

    #[test]
    fn another_device_answers_and_nothing_of_it_stays_in_the_cloud() {
        let cloud = tempfile::tempdir().unwrap();
        let (mac, phone) = (Device::new(&cloud), Device::new(&cloud));
        mac.gate().set_consent(true).unwrap();
        let assistant = Fake(|ask: Ask, permission: &dyn Permission| {
            assert_eq!(ask.kind, Kind::Tidy);
            assert!(ask.input.contains("치과"));
            permission.send(&mut || ())?;
            let answer = json!({
                "title": "치과 예약", "category": "건강", "summary": "금요일", "todos": [],
                "events": [], "goals": [],
            });
            Ok(Answer {
                answer,
                pages: Vec::new(),
            })
        });
        let gate = mac.gate();
        mac.service
            .help_with(mac.root.path(), gate, Arc::new(assistant));
        let tidied = tidy(&phone, "치과 금요일").unwrap();
        assert_eq!(tidied.title.as_deref(), Some("치과 예약"));
        assert!(is_empty_in_the_end(&cloud));
    }

    #[test]
    fn the_helper_sends_nothing_without_consent_or_of_an_excluded_memo() {
        let cloud = tempfile::tempdir().unwrap();
        let (mac, phone) = (Device::new(&cloud), Device::new(&cloud));
        let assistant = Fake(|_: Ask, _: &dyn Permission| panic!("nothing may be sent"));
        let gate = mac.gate();
        mac.service
            .help_with(mac.root.path(), gate.clone(), Arc::new(assistant));
        assert_eq!(tidy(&phone, "하나"), Err(AiError::HelperNoConsent));

        gate.set_consent(true).unwrap();
        let store = MemoStore::new(mac.root.path());
        let memo = store.create("둘", now()).unwrap();
        gate.set_excluded(&memo, true).unwrap();
        let ask = Ask {
            kind: Kind::Notes,
            input: "{}".into(),
            memos: vec![memo.id().into()],
        };
        let asked = RemoteAssistant(phone.service.clone()).ask(ask, &Cancellable::default());
        assert_eq!(asked, Err(AiError::ExcludedFromAi));
    }

    #[test]
    fn a_cancelled_question_ends_on_the_helper_too() {
        let cloud = tempfile::tempdir().unwrap();
        let (mac, phone) = (Device::new(&cloud), Device::new(&cloud));
        let permission = Cancellable::default();
        let (user, is_ended) = (permission.clone(), Arc::<AtomicBool>::default());
        let ended = is_ended.clone();
        let assistant = Fake(move |_: Ask, permission: &dyn Permission| {
            user.cancel();
            while permission.check().is_ok() {
                thread::sleep(Duration::from_millis(2));
            }
            ended.store(true, Ordering::Relaxed);
            Err(AiError::Cancelled)
        });
        let gate = mac.gate();
        mac.service
            .help_with(mac.root.path(), gate, Arc::new(assistant));
        let ask = Ask {
            kind: Kind::Goal,
            input: "{}".into(),
            memos: Vec::new(),
        };
        let asked = RemoteAssistant(phone.service.clone()).ask(ask, &permission);
        assert_eq!(asked, Err(AiError::Cancelled));
        assert!(is_empty_in_the_end(&cloud));
        assert!((0..500).any(|_| {
            thread::sleep(Duration::from_millis(10));
            is_ended.load(Ordering::Relaxed)
        }));
    }

    #[test]
    fn a_question_that_nobody_takes_ends() {
        let cloud = tempfile::tempdir().unwrap();
        let phone = Device::new(&cloud);
        phone.service.relay.lock().patience.taken = 1;
        assert_eq!(tidy(&phone, "글"), Err(AiError::NoHelper));
        phone.service.turn_off().unwrap();
        assert_eq!(tidy(&phone, "글"), Err(AiError::NotAvailable));
    }

    #[test]
    fn every_error_reaches_the_other_device() {
        for error in [
            AiError::MemoChanged,
            AiError::ExcludedFromAi,
            AiError::EmptyMemo,
            AiError::CliNotInstalled,
            AiError::NotLoggedIn,
            AiError::NotSubscription,
            AiError::UsageLimit,
            AiError::Timeout,
            AiError::UnusableAnswer,
        ] {
            assert_eq!(error_of(code(&error)), error);
        }
    }
}
