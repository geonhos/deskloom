//! Decides whether a memo may go to an AI. The user can take that back while a call runs, so every
//! decision and every change of it in this process waits for the same lock.

use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::slice;
use std::sync::{Arc, Condvar, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

use crate::ai::{AiError, Permission};
use uuid::Uuid;

use crate::memo::{Memo, MemoStore};
use crate::note_ai::excluded_ids;
use crate::settings::SettingsStore;
use crate::storage::StorageError;

/// How long a change waits for the calls that it stopped. They need far less, unless the system is
/// very busy.
const END_LIMIT: Duration = Duration::from_secs(2);

/// Clones share their calls. Use one per root. It blocks on file access, so never use it on the UI
/// thread.
#[derive(Debug, Clone)]
pub struct AiGate {
    memos: MemoStore,
    settings: SettingsStore,
    calls: Arc<Mutex<Calls>>,
    /// Signalled when a call ends.
    ended: Arc<Condvar>,
    end_limit: Duration,
}

/// By the id of the memo, or by another one for a question about many.
type Calls = HashMap<String, Running>;

#[derive(Debug)]
struct Running {
    /// The ids of the memos that it has.
    memos: HashSet<String>,
    /// Why it must stop.
    stop: Option<AiError>,
}

impl AiGate {
    pub fn new(root: impl AsRef<Path>) -> Self {
        Self {
            memos: MemoStore::new(&root),
            settings: SettingsStore::new(&root),
            calls: Arc::default(),
            ended: Arc::default(),
            end_limit: END_LIMIT,
        }
    }

    pub fn has_consent(&self) -> bool {
        self.settings.has_ai_consent()
    }

    /// A withdrawal stops the running calls, and nothing of them is applied, even if the user agrees
    /// again. It returns once they have ended, so no memo is sent after that. The exception is a call
    /// that takes longer than `END_LIMIT` to end, which can still be sending its memo. If the
    /// withdrawal cannot be saved, it fails at once: the consent stays, and the calls still stop.
    pub fn set_consent(&self, consent: bool) -> Result<(), StorageError> {
        let mut calls = self.lock();
        if !consent {
            // Before the file, so that they stop even if it cannot be written.
            for call in calls.values_mut() {
                call.stop.get_or_insert(AiError::NoConsent);
            }
        }
        self.settings.set_ai_consent(consent)?;
        if !consent {
            self.wait_for_end(calls, |calls| {
                calls.values().any(|call| call.stop.is_some())
            });
        }
        Ok(())
    }

    /// Excludes the memo from AI or includes it, and leaves its text and updated time. Unsaved
    /// changes in `memo` are ignored. An exclusion stops the call that has the memo and returns once
    /// it has ended, with the same exception as a withdrawal.
    pub fn set_excluded(&self, memo: &Memo, excluded: bool) -> Result<Memo, StorageError> {
        let mut calls = self.lock();
        let mut memo = self.memos.saved(memo)?;
        if memo.excluded_from_ai != excluded {
            memo.excluded_from_ai = excluded;
            memo = self.memos.save(&memo, memo.updated_at())?;
        }
        if excluded {
            let has = |call: &Running| call.memos.contains(memo.id());
            for call in calls.values_mut().filter(|call| has(call)) {
                call.stop.get_or_insert(AiError::ExcludedFromAi);
            }
            self.wait_for_end(calls, |calls| {
                calls.values().any(|call| has(call) && call.stop.is_some())
            });
        }
        Ok(memo)
    }

    /// Waits while `is_ending` holds, up to the limit. The lock is free meanwhile, because the calls
    /// need it to end.
    fn wait_for_end(&self, mut calls: MutexGuard<'_, Calls>, is_ending: impl Fn(&Calls) -> bool) {
        let deadline = Instant::now() + self.end_limit;
        while is_ending(&calls) {
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return;
            }
            // Not `wait_timeout_while`, which gives up on a poisoned lock.
            let waited = self.ended.wait_timeout(calls, left);
            calls = waited.unwrap_or_else(PoisonError::into_inner).0;
        }
    }

    /// The call for `memo`, which must be asked before anything is sent. `None` if the memo has one
    /// already.
    pub fn start(&self, memo: &Memo) -> Option<AiCall<'_>> {
        let calls = self.lock();
        if calls.contains_key(memo.id()) {
            return None;
        }
        let of = Subject::Memo(Box::new(memo.clone()));
        Some(self.insert(calls, memo.id().to_owned(), slice::from_ref(memo), of))
    }

    /// The call for a question about these memos. Each of them can have another call too.
    pub fn start_question(&self, memos: &[Memo]) -> AiCall<'_> {
        let ids = memos.iter().map(|memo| memo.id().to_owned()).collect();
        // No memo has this id, because it is new.
        let key = Uuid::new_v4().to_string();
        self.insert(self.lock(), key, memos, Subject::Question(ids))
    }

    fn insert(
        &self,
        mut calls: MutexGuard<'_, Calls>,
        key: String,
        memos: &[Memo],
        subject: Subject,
    ) -> AiCall<'_> {
        let running = Running {
            memos: memos.iter().map(|memo| memo.id().to_owned()).collect(),
            stop: None,
        };
        calls.insert(key.clone(), running);
        AiCall {
            gate: self,
            key,
            subject,
        }
    }

    fn lock(&self) -> MutexGuard<'_, Calls> {
        self.calls.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

/// One call to an AI, until it is dropped.
#[derive(Debug)]
pub struct AiCall<'a> {
    gate: &'a AiGate,
    key: String,
    subject: Subject,
}

/// What a call is about.
#[derive(Debug)]
enum Subject {
    Memo(Box<Memo>),
    /// The ids of its memos.
    Question(HashSet<String>),
}

impl AiCall<'_> {
    /// Runs `action` if the user still agrees and the memo's file is as it was loaded and not
    /// excluded. For a question it is enough that none of its memos is excluded. Neither can change through the gate until `action` is done, so `action` must not
    /// use the gate.
    pub fn while_allowed<T>(&self, action: impl FnOnce() -> T) -> Result<T, AiError> {
        let calls = self.gate.lock();
        if let Some(stop) = calls.get(&self.key).and_then(|call| call.stop.clone()) {
            return Err(stop);
        }
        if !self.gate.has_consent() {
            return Err(AiError::NoConsent);
        }
        let memos = &self.gate.memos;
        let is_excluded = match &self.subject {
            Subject::Memo(memo) => memos.saved(memo).map(|memo| memo.excluded_from_ai),
            Subject::Question(ids) => memos.load().map(|now| {
                let mut excluded = excluded_ids(&now.items).into_iter();
                excluded.any(|id| ids.contains(id))
            }),
        };
        if is_excluded.map_err(|_| AiError::MemoChanged)? {
            return Err(AiError::ExcludedFromAi);
        }
        Ok(action())
    }
}

impl Permission for AiCall<'_> {
    fn send(&self, start: &mut dyn FnMut()) -> Result<(), AiError> {
        self.while_allowed(start)
    }

    fn check(&self) -> Result<(), AiError> {
        let calls = self.gate.lock();
        let stop = calls.get(&self.key).and_then(|call| call.stop.clone());
        stop.map_or(Ok(()), Err)
    }
}

impl Drop for AiCall<'_> {
    fn drop(&mut self) {
        self.gate.lock().remove(&self.key);
        self.gate.ended.notify_all();
    }
}

#[cfg(test)]
mod tests {
    use std::sync::mpsc;
    use std::thread;
    use std::time::Duration;

    use tempfile::TempDir;

    use super::*;

    fn gate() -> (TempDir, AiGate, Memo) {
        let root = tempfile::tempdir().unwrap();
        let mut gate = AiGate::new(root.path());
        // Some tests keep a stopped call.
        gate.end_limit = Duration::from_millis(50);
        gate.set_consent(true).unwrap();
        let now = "2026-03-10T00:00:00Z".parse().unwrap();
        let memo = gate.memos.create("a", now).unwrap();
        (root, gate, memo)
    }

    #[test]
    fn a_withdrawal_ends_a_running_call_for_good() {
        let (_root, gate, memo) = gate();
        let call = gate.start(&memo).unwrap();
        assert_eq!(call.while_allowed(|| 1), Ok(1));
        gate.set_consent(false).unwrap();
        gate.set_consent(true).unwrap();
        assert_eq!(call.while_allowed(|| 1), Err(AiError::NoConsent));
        drop(call);
        assert_eq!(gate.start(&memo).unwrap().while_allowed(|| 1), Ok(1));
    }

    #[test]
    fn a_question_ends_when_one_of_its_memos_is_excluded_but_not_when_one_is_edited() {
        let (_root, gate, mut memo) = gate();
        let now = "2026-03-10T00:00:00Z".parse().unwrap();
        let other = gate.memos.create("b", now).unwrap();
        let without = gate.start_question(slice::from_ref(&other));
        let question = gate.start_question(&[memo.clone(), other]);
        assert!(gate.start(&memo).is_some(), "a tidy can run beside it");
        memo.body = "edited".into();
        let memo = gate.memos.save(&memo, now).unwrap();
        assert_eq!(question.while_allowed(|| 1), Ok(1));

        gate.set_excluded(&memo, true).unwrap();
        assert_eq!(question.check(), Err(AiError::ExcludedFromAi));
        assert_eq!(without.while_allowed(|| 1), Ok(1));
        // Also if another app did it.
        let late = gate.start_question(&[memo]);
        assert_eq!(late.while_allowed(|| 1), Err(AiError::ExcludedFromAi));
        gate.set_consent(false).unwrap();
        assert_eq!(without.check(), Err(AiError::NoConsent));
    }

    #[test]
    fn a_withdrawal_and_an_exclusion_return_when_the_call_has_ended() {
        let (_root, mut gate, memo) = gate();
        gate.end_limit = Duration::from_secs(60);
        let changes: [&(dyn Fn() + Sync); 2] = [&|| gate.set_consent(false).unwrap(), &|| {
            drop(gate.set_excluded(&memo, true).unwrap())
        }];
        for change in changes {
            gate.set_consent(true).unwrap();
            let call = gate.start(&memo).unwrap();
            let (sender, receiver) = mpsc::channel();
            thread::scope(|scope| {
                scope.spawn(move || {
                    change();
                    sender.send(()).unwrap();
                });
                // The call can still use the gate while the change waits.
                while call.check().is_ok() {
                    thread::sleep(Duration::from_millis(1));
                }
                let early = receiver.recv_timeout(Duration::from_millis(100));
                assert_eq!(early, Err(mpsc::RecvTimeoutError::Timeout));
                drop(call);
                receiver.recv_timeout(Duration::from_secs(10)).unwrap();
            });
        }
    }

    #[test]
    fn a_withdrawal_waits_for_every_call_also_after_a_panic() {
        let (_root, mut gate, memo) = gate();
        gate.end_limit = Duration::from_secs(60);
        let now = "2026-03-10T00:00:00Z".parse().unwrap();
        let other = gate.memos.create("b", now).unwrap();
        let panicking = gate.start(&memo).unwrap();
        thread::scope(|scope| {
            let action = move || panicking.while_allowed(|| panic!("expected by the test"));
            assert!(scope.spawn(action).join().is_err());
        });

        let first = gate.start(&memo).unwrap();
        let second = gate.start(&other).unwrap();
        let (sender, receiver) = mpsc::channel();
        thread::scope(|scope| {
            let gate = &gate;
            scope.spawn(move || {
                gate.set_consent(false).unwrap();
                sender.send(()).unwrap();
            });
            while second.check().is_ok() {
                thread::sleep(Duration::from_millis(1));
            }
            drop(first);
            let early = receiver.recv_timeout(Duration::from_millis(100));
            assert_eq!(early, Err(mpsc::RecvTimeoutError::Timeout));
            drop(second);
            receiver.recv_timeout(Duration::from_secs(10)).unwrap();
        });
    }

    #[test]
    fn a_withdrawal_and_an_exclusion_wait_for_what_was_just_allowed() {
        let (_root, gate, memo) = gate();
        let changes: [&(dyn Fn() + Sync); 2] = [&|| gate.set_consent(false).unwrap(), &|| {
            drop(gate.set_excluded(&memo, true).unwrap())
        }];
        for change in changes {
            gate.set_consent(true).unwrap();
            let call = gate.start(&memo).unwrap();
            let (sender, receiver) = mpsc::channel();
            thread::scope(|scope| {
                let early = call.while_allowed(|| {
                    scope.spawn(move || {
                        change();
                        sender.send(()).unwrap();
                    });
                    // It can only be too early if the lock is not held.
                    receiver.recv_timeout(Duration::from_millis(200))
                });
                assert_eq!(early, Ok(Err(mpsc::RecvTimeoutError::Timeout)));
                receiver.recv().unwrap();
            });
            assert!(call.while_allowed(|| ()).is_err());
        }
    }
}
