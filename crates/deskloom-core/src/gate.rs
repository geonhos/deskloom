//! Decides whether a memo may go to an AI. The user can take that back while a call runs, so every
//! decision and every change of it in this process waits for the same lock.

use std::collections::HashMap;
use std::path::Path;
use std::sync::{Arc, Condvar, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

use crate::ai::{AiError, Permission};
use crate::memo::{Memo, MemoStore};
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

/// By the id of the memo that is sent.
type Calls = HashMap<String, Call>;

#[derive(Debug)]
struct Call {
    /// The user did not ask for this one, so it also needs the automatic tidy to be on.
    is_automatic: bool,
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
        let stop = (!consent).then_some(AiError::NoConsent);
        self.change(stop, |_| true, || self.settings.set_ai_consent(consent))
    }

    /// See [`SettingsStore::auto_tidy`].
    pub fn auto_tidy(&self) -> Option<bool> {
        self.settings.auto_tidy()
    }

    /// Turning it on also gives the consent. Turning it off stops the automatic calls as a withdrawal
    /// does, and leaves those that the user asked for alone.
    pub fn set_auto_tidy(&self, on: bool) -> Result<(), StorageError> {
        let stop = (!on).then_some(AiError::AutoTidyOff);
        let save = || self.settings.set_auto_tidy(on);
        self.change(stop, |call| call.is_automatic, save)
    }

    /// Runs `save`. With `stop`, it also stops the calls that `needs` picks, for that reason.
    fn change(
        &self,
        stop: Option<AiError>,
        needs: impl Fn(&Call) -> bool,
        save: impl FnOnce() -> Result<(), StorageError>,
    ) -> Result<(), StorageError> {
        let mut calls = self.lock();
        let Some(stop) = stop else {
            return save();
        };
        // Before the file, so that they stop even if it cannot be written.
        for call in calls.values_mut().filter(|call| needs(call)) {
            call.stop.get_or_insert_with(|| stop.clone());
        }
        save()?;
        self.wait_for_end(calls, |calls| {
            calls
                .values()
                .any(|call| needs(call) && call.stop.is_some())
        });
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
        if let Some(call) = calls.get_mut(memo.id()).filter(|_| excluded) {
            call.stop.get_or_insert(AiError::ExcludedFromAi);
            self.wait_for_end(calls, |calls| {
                calls.get(memo.id()).is_some_and(|call| call.stop.is_some())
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
    /// already. An automatic call, which the user did not ask for, is only allowed while the automatic
    /// tidy is on.
    pub fn start(&self, memo: &Memo, is_automatic: bool) -> Option<AiCall<'_>> {
        let mut calls = self.lock();
        if calls.contains_key(memo.id()) {
            return None;
        }
        let stop = None;
        calls.insert(memo.id().to_owned(), Call { is_automatic, stop });
        Some(AiCall {
            gate: self,
            memo: memo.clone(),
            is_automatic,
        })
    }

    fn lock(&self) -> MutexGuard<'_, Calls> {
        self.calls.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

/// One memo's call to an AI, until it is dropped.
#[derive(Debug)]
pub struct AiCall<'a> {
    gate: &'a AiGate,
    memo: Memo,
    is_automatic: bool,
}

impl AiCall<'_> {
    /// Runs `action` if the user still agrees and the memo's file is as it was loaded and not
    /// excluded. Neither can change through the gate until `action` is done, so `action` must not
    /// use the gate.
    pub fn while_allowed<T>(&self, action: impl FnOnce() -> T) -> Result<T, AiError> {
        let calls = self.gate.lock();
        self.stopped(&calls)?;
        if !self.gate.has_consent() {
            return Err(AiError::NoConsent);
        }
        if self.is_automatic && self.gate.auto_tidy() != Some(true) {
            return Err(AiError::AutoTidyOff);
        }
        let saved = self.gate.memos.saved(&self.memo);
        if saved.map_err(|_| AiError::MemoChanged)?.excluded_from_ai {
            return Err(AiError::ExcludedFromAi);
        }
        Ok(action())
    }

    fn stopped(&self, calls: &Calls) -> Result<(), AiError> {
        let stop = calls.get(self.memo.id()).and_then(|call| call.stop.clone());
        stop.map_or(Ok(()), Err)
    }
}

impl Permission for AiCall<'_> {
    fn send(&self, start: &mut dyn FnMut()) -> Result<(), AiError> {
        self.while_allowed(start)
    }

    fn check(&self) -> Result<(), AiError> {
        self.stopped(&self.gate.lock())
    }
}

impl Drop for AiCall<'_> {
    fn drop(&mut self) {
        self.gate.lock().remove(self.memo.id());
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
        let call = gate.start(&memo, false).unwrap();
        assert_eq!(call.while_allowed(|| 1), Ok(1));
        gate.set_consent(false).unwrap();
        gate.set_consent(true).unwrap();
        assert_eq!(call.while_allowed(|| 1), Err(AiError::NoConsent));
        drop(call);
        assert_eq!(gate.start(&memo, false).unwrap().while_allowed(|| 1), Ok(1));
    }

    #[test]
    fn turning_the_automatic_tidy_off_ends_only_the_automatic_calls_and_for_good() {
        let (_root, gate, memo) = gate();
        let now = "2026-03-10T00:00:00Z".parse().unwrap();
        let other = gate.memos.create("b", now).unwrap();
        gate.set_auto_tidy(true).unwrap();
        let automatic = gate.start(&memo, true).unwrap();
        let asked = gate.start(&other, false).unwrap();
        assert_eq!(automatic.while_allowed(|| 1), Ok(1));

        gate.set_auto_tidy(false).unwrap();
        assert_eq!(asked.check(), Ok(()));
        assert_eq!(asked.while_allowed(|| 1), Ok(1));
        gate.set_auto_tidy(true).unwrap();
        assert_eq!(automatic.check(), Err(AiError::AutoTidyOff));
        assert_eq!(automatic.while_allowed(|| 1), Err(AiError::AutoTidyOff));
        drop(automatic);
        let next = gate.start(&memo, true).unwrap();
        assert_eq!(next.while_allowed(|| 1), Ok(1));
    }

    #[test]
    fn an_automatic_call_needs_the_setting_and_the_consent() {
        let (root, gate, memo) = gate();
        // Not through the gate, as if another device had changed it.
        let write = |settings: &str| {
            std::fs::write(root.path().join("settings.json"), settings).unwrap();
        };
        for (settings, automatic, asked) in [
            (r#"{"aiConsent":true,"autoTidy":true}"#, Ok(1), Ok(1)),
            (
                r#"{"aiConsent":true,"autoTidy":false}"#,
                Err(AiError::AutoTidyOff),
                Ok(1),
            ),
            (r#"{"aiConsent":true}"#, Err(AiError::AutoTidyOff), Ok(1)),
            (
                r#"{"aiConsent":false,"autoTidy":true}"#,
                Err(AiError::NoConsent),
                Err(AiError::NoConsent),
            ),
            ("{", Err(AiError::NoConsent), Err(AiError::NoConsent)),
        ] {
            write(settings);
            for (is_automatic, expected) in [(true, automatic), (false, asked)] {
                let call = gate.start(&memo, is_automatic).unwrap();
                assert_eq!(call.while_allowed(|| 1), expected, "{settings}");
            }
        }
    }

    #[test]
    fn a_change_returns_when_the_call_that_it_stops_has_ended() {
        let (_root, mut gate, memo) = gate();
        gate.end_limit = Duration::from_secs(60);
        let changes: [&(dyn Fn() + Sync); 3] = [
            &|| gate.set_consent(false).unwrap(),
            &|| gate.set_auto_tidy(false).unwrap(),
            &|| drop(gate.set_excluded(&memo, true).unwrap()),
        ];
        for change in changes {
            gate.set_auto_tidy(true).unwrap();
            let call = gate.start(&memo, true).unwrap();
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
        let panicking = gate.start(&memo, false).unwrap();
        thread::scope(|scope| {
            let action = move || panicking.while_allowed(|| panic!("expected by the test"));
            assert!(scope.spawn(action).join().is_err());
        });

        let first = gate.start(&memo, false).unwrap();
        let second = gate.start(&other, false).unwrap();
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
    fn a_change_waits_for_what_was_just_allowed() {
        let (_root, gate, memo) = gate();
        let changes: [&(dyn Fn() + Sync); 3] = [
            &|| gate.set_consent(false).unwrap(),
            &|| gate.set_auto_tidy(false).unwrap(),
            &|| drop(gate.set_excluded(&memo, true).unwrap()),
        ];
        for change in changes {
            gate.set_auto_tidy(true).unwrap();
            let call = gate.start(&memo, true).unwrap();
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
