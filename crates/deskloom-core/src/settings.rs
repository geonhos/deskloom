//! What the user decided once for the whole app, in `settings.json` in the root.

use std::path::{Path, PathBuf};

use serde_json::{Map, Value};

use crate::storage::{self, StorageError, StorageErrorCode};

/// Not `aiConsent`, which older versions wrote. Those said that nothing is sent without a press, and
/// sent nothing of other memos. So the user is asked again.
const AI_CONSENT: &str = "aiStructureConsent";

/// Calls block on file access, so never make them on the UI thread.
#[derive(Debug, Clone)]
pub struct SettingsStore {
    path: PathBuf,
}

impl SettingsStore {
    pub fn new(root: impl AsRef<Path>) -> Self {
        Self {
            path: root.as_ref().join("settings.json"),
        }
    }

    /// Whether the user agreed that memos are sent to an AI. A missing, damaged or unreadable file
    /// means no.
    pub fn has_ai_consent(&self) -> bool {
        let settings = storage::read(&self.path).map(|data| parse(&data));
        settings.is_ok_and(|settings| settings.get(AI_CONSENT) == Some(&Value::Bool(true)))
    }

    /// Keeps the other settings, unless the file is damaged.
    pub fn set_ai_consent(&self, consent: bool) -> Result<(), StorageError> {
        let render = |mut settings: Map<_, _>| {
            settings.insert(AI_CONSENT.into(), consent.into());
            serde_json::to_vec_pretty(&settings).expect("settings are always valid JSON")
        };
        match storage::create(&self.path, &render(Map::new())) {
            Err(error) if error.code == StorageErrorCode::Conflict => {
                storage::update(&self.path, |data| Ok((render(parse(data)), ())))
            }
            created => created,
        }
    }
}

/// Empty if the file is damaged.
fn parse(data: &[u8]) -> Map<String, Value> {
    serde_json::from_slice(data).unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::os::unix::fs::symlink;

    use super::*;

    #[test]
    fn consent_is_no_until_it_is_given_and_after_it_is_withdrawn() {
        let folder = tempfile::tempdir().unwrap();
        // The root does not exist yet.
        let root = folder.path().join("new");
        let has_consent = || SettingsStore::new(&root).has_ai_consent();
        assert!(!has_consent());
        SettingsStore::new(&root).set_ai_consent(true).unwrap();
        assert!(has_consent());
        SettingsStore::new(&root).set_ai_consent(false).unwrap();
        assert!(!has_consent());
    }

    #[test]
    fn a_damaged_file_is_no_consent_and_can_be_replaced() {
        for content in [
            b"".as_slice(),
            b"{\"aiStructureConsent\":true",
            b"[true]",
            b"{\"aiStructureConsent\":\"true\"}",
            b"{\"aiStructureConsent\":1}",
            b"\xff\xfe",
        ] {
            let root = tempfile::tempdir().unwrap();
            fs::write(root.path().join("settings.json"), content).unwrap();
            let settings = SettingsStore::new(root.path());
            assert!(!settings.has_ai_consent(), "{content:?}");
            settings.set_ai_consent(true).unwrap();
            assert!(settings.has_ai_consent(), "{content:?}");
        }
    }

    #[test]
    fn a_file_with_the_old_setting_for_automatic_tidies_still_loads_and_that_gives_no_consent() {
        for (content, consent) in [
            (r#"{"aiStructureConsent":true,"autoTidy":true}"#, true),
            (r#"{"aiStructureConsent":true,"autoTidy":false}"#, true),
            (r#"{"aiStructureConsent":false,"autoTidy":true}"#, false),
            (r#"{"autoTidy":true}"#, false),
        ] {
            let root = tempfile::tempdir().unwrap();
            fs::write(root.path().join("settings.json"), content).unwrap();
            let settings = SettingsStore::new(root.path());
            assert_eq!(settings.has_ai_consent(), consent, "{content}");
            settings.set_ai_consent(!consent).unwrap();
            assert_eq!(settings.has_ai_consent(), !consent, "{content}");
        }
    }

    #[test]
    fn an_unreadable_file_is_no_consent() {
        let root = tempfile::tempdir().unwrap();
        let elsewhere = root.path().join("elsewhere.json");
        fs::write(&elsewhere, r#"{"aiStructureConsent":true}"#).unwrap();
        symlink(&elsewhere, root.path().join("settings.json")).unwrap();
        let settings = SettingsStore::new(root.path());
        assert!(!settings.has_ai_consent());
        let error = settings.set_ai_consent(true).unwrap_err();
        assert_eq!(error.code, StorageErrorCode::OutsideRoot);
    }

    #[test]
    fn other_settings_are_kept() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("settings.json");
        fs::write(&path, r#"{"other":[1]}"#).unwrap();
        SettingsStore::new(root.path())
            .set_ai_consent(true)
            .unwrap();
        let saved: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        assert_eq!(
            saved,
            serde_json::json!({ "aiStructureConsent": true, "other": [1] })
        );
    }
}
