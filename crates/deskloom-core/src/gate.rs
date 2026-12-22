//! Decides whether a memo may go to an AI. The user can take that back while a call runs, so every
//! decision and every change of it in this process waits for the same lock.

use std::collections::HashMap;
use std::path::Path;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use crate::ai::{AiError, Permission};
use crate::memo::{Memo, MemoStore};
use crate::settings::SettingsStore;
use crate::storage::StorageError;

/// Clones share their calls. Use one per root. It blocks on file access, so never use it on the UI
/// thread.
#[derive(Debug, Clone)]
pub struct AiGate {
    memos: MemoStore,
    settings: SettingsStore,
    calls: Arc<Mutex<Calls>>,
}

/// The ids of the memos that have a call, and why it must stop.
type Calls = HashMap<String, Option<AiError>>;

impl AiGate {
    pub fn new(root: impl AsRef<Path>) -> Self {
        Self {
            memos: MemoStore::new(&root),
            settings: SettingsStore::new(&root),
            calls: Arc::default(),
        }
    }

    pub fn has_consent(&self) -> bool {
        self.settings.has_ai_consent()
    }

    /// Once a withdrawal returns, no memo is sent any more. The running calls stop, and nothing of
    /// them is applied, even if the user agrees again.
    pub fn set_consent(&self, consent: bool) -> Result<(), StorageError> {
        let mut calls = self.lock();
        if !consent {
            // Before the file, so that they stop even if it cannot be written.
            for stop in calls.values_mut() {
                stop.get_or_insert(AiError::NoConsent);
            }
        }
        self.settings.set_ai_consent(consent)
    }

    /// Excludes the memo from AI or includes it, and leaves its text and updated time. Unsaved
    /// changes in `memo` are ignored. Once an exclusion returns, the memo is not sent any more, and
    /// a call that has it stops.
    pub fn set_excluded(&self, memo: &Memo, excluded: bool) -> Result<Memo, StorageError> {
        let mut calls = self.lock();
        let mut memo = self.memos.saved(memo)?;
        if memo.excluded_from_ai != excluded {
            memo.excluded_from_ai = excluded;
            memo = self.memos.save(&memo, memo.updated_at())?;
        }
        if let Some(stop) = calls.get_mut(memo.id()).filter(|_| excluded) {
            stop.get_or_insert(AiError::ExcludedFromAi);
        }
        Ok(memo)
    }

    /// The call for `memo`, which must be asked before anything is sent. `None` if the memo has one
    /// already.
    pub fn start(&self, memo: &Memo) -> Option<AiCall<'_>> {
        let mut calls = self.lock();
        if calls.contains_key(memo.id()) {
            return None;
        }
        calls.insert(memo.id().to_owned(), None);
        Some(AiCall {
            gate: self,
            memo: memo.clone(),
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
}

impl AiCall<'_> {
    /// Runs `action` if the user still agrees and the memo's file is as it was loaded and not
    /// excluded. Neither can change through the gate until `action` is done, so `action` must not
    /// use the gate.
    pub fn while_allowed<T>(&self, action: impl FnOnce() -> T) -> Result<T, AiError> {
        let calls = self.gate.lock();
        if let Some(Some(stop)) = calls.get(self.memo.id()) {
            return Err(stop.clone());
        }
        if !self.gate.has_consent() {
            return Err(AiError::NoConsent);
        }
        let saved = self.gate.memos.saved(&self.memo);
        if saved.map_err(|_| AiError::MemoChanged)?.excluded_from_ai {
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
        match self.gate.lock().get(self.memo.id()) {
            Some(Some(stop)) => Err(stop.clone()),
            _ => Ok(()),
        }
    }
}

impl Drop for AiCall<'_> {
    fn drop(&mut self) {
        self.gate.lock().remove(self.memo.id());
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
        let gate = AiGate::new(root.path());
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
