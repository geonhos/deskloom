//! What the user decided once for the whole app, in `settings.json` in the root.

use std::path::{Path, PathBuf};

use serde_json::{Map, Value};

use crate::storage::{self, StorageError, StorageErrorCode};

const AI_CONSENT: &str = "aiConsent";
const AUTO_TIDY: &str = "autoTidy";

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
        has_consent(&self.read())
    }

    /// Whether memos are tidied, and so sent, without a request for each. `None` if the user was never
    /// asked, also if the consent is older than this setting. Never on without the consent.
    pub fn auto_tidy(&self) -> Option<bool> {
        auto_tidy(&self.read())
    }

    /// Keeps the other settings, unless the file is damaged. A withdrawal turns the automatic tidy
    /// off, and a new consent does not turn it on again.
    pub fn set_ai_consent(&self, consent: bool) -> Result<(), StorageError> {
        self.change(|settings| {
            if auto_tidy(settings).is_some() {
                let stays_on = consent && auto_tidy(settings) == Some(true);
                settings.insert(AUTO_TIDY.into(), stays_on.into());
            }
            settings.insert(AI_CONSENT.into(), consent.into());
        })
    }

    /// Turning it on also gives the consent. Keeps the other settings, unless the file is damaged.
    pub fn set_auto_tidy(&self, on: bool) -> Result<(), StorageError> {
        self.change(|settings| {
            if on {
                settings.insert(AI_CONSENT.into(), true.into());
            }
            settings.insert(AUTO_TIDY.into(), on.into());
        })
    }

    /// Empty if the file is missing, damaged or unreadable.
    fn read(&self) -> Map<String, Value> {
        let data = storage::read(&self.path);
        data.map(|data| parse(&data)).unwrap_or_default()
    }

    fn change(&self, change: impl Fn(&mut Map<String, Value>)) -> Result<(), StorageError> {
        let render = |mut settings: Map<_, _>| {
            change(&mut settings);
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

fn has_consent(settings: &Map<String, Value>) -> bool {
    settings.get(AI_CONSENT) == Some(&Value::Bool(true))
}

fn auto_tidy(settings: &Map<String, Value>) -> Option<bool> {
    let on = settings.get(AUTO_TIDY)?.as_bool()?;
    // An older version of the app can withdraw the consent and leave this on.
    Some(on && has_consent(settings))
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
            b"{\"aiConsent\":true",
            b"[true]",
            b"{\"aiConsent\":\"true\"}",
            b"{\"aiConsent\":1}",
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
    fn an_older_consent_does_not_cover_automatic_tidies() {
        for (content, consent, auto_tidy) in [
            (r#"{"aiConsent":true}"#, true, None),
            (r#"{"aiConsent":false}"#, false, None),
            (r#"{"aiConsent":true,"autoTidy":true}"#, true, Some(true)),
            (r#"{"aiConsent":true,"autoTidy":"true"}"#, true, None),
            // Withdrawn by an older version.
            (r#"{"aiConsent":false,"autoTidy":true}"#, false, Some(false)),
            ("{", false, None),
        ] {
            let root = tempfile::tempdir().unwrap();
            fs::write(root.path().join("settings.json"), content).unwrap();
            let settings = SettingsStore::new(root.path());
            assert_eq!(settings.has_ai_consent(), consent, "{content}");
            assert_eq!(settings.auto_tidy(), auto_tidy, "{content}");
            // Agreeing again is no answer about automatic tidies.
            settings.set_ai_consent(true).unwrap();
            assert_eq!(settings.auto_tidy(), auto_tidy, "{content}");
        }
    }

    #[test]
    fn automatic_tidies_come_with_the_consent_and_end_with_it() {
        let root = tempfile::tempdir().unwrap();
        let settings = SettingsStore::new(root.path());
        let state = || (settings.has_ai_consent(), settings.auto_tidy());
        assert_eq!(state(), (false, None));
        settings.set_ai_consent(false).unwrap();
        assert_eq!(state(), (false, None));
        settings.set_auto_tidy(true).unwrap();
        assert_eq!(state(), (true, Some(true)));
        settings.set_ai_consent(false).unwrap();
        assert_eq!(state(), (false, Some(false)));
        settings.set_ai_consent(true).unwrap();
        assert_eq!(state(), (true, Some(false)));
        settings.set_auto_tidy(true).unwrap();
        settings.set_auto_tidy(false).unwrap();
        assert_eq!(state(), (true, Some(false)));
    }

    #[test]
    fn an_unreadable_file_is_no_consent() {
        let root = tempfile::tempdir().unwrap();
        let elsewhere = root.path().join("elsewhere.json");
        fs::write(&elsewhere, r#"{"aiConsent":true}"#).unwrap();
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
            serde_json::json!({ "aiConsent": true, "other": [1] })
        );
    }
}
