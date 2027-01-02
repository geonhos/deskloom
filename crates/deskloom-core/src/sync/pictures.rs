//! Copies the pictures of the memos between the devices, as they are. A picture never changes, so it
//! needs no [`Record`](super::Record): it is either there or not. None is ever deleted here.

use std::collections::{BTreeMap, HashSet};

use uuid::Uuid;

use super::{Cloud, CloudFile, Outcome};
use crate::picture::{self, PictureStore};
use crate::storage::{StorageError, StorageErrorCode};

/// How many pictures one pass copies each way. The memos have their turn in between, and each
/// picture that arrived stays if the app stops.
const PER_PASS: usize = 4;

/// Brings the pictures that this device lacks, and gives the cloud folder those that no device gave.
/// One that fails is tried again in the next pass.
pub(super) fn exchange(
    store: &PictureStore,
    device: &str,
    cloud: &dyn Cloud,
    listed: &[CloudFile],
    outcome: &mut Outcome,
) -> Result<(), StorageError> {
    let mine: HashSet<String> = store.names()?.into_iter().collect();
    // Two devices can have given the same one. Any that is ready will do.
    let mut theirs: BTreeMap<&str, Option<&str>> = BTreeMap::new();
    for file in listed {
        let Some((device, name)) = file.name.split_once('/') else {
            continue;
        };
        if Uuid::parse_str(device).is_ok() && picture::is_name(name) {
            let ready = theirs.entry(name).or_default();
            *ready = ready.or(file.is_ready.then_some(file.name.as_str()));
        }
    }

    let mut tried = 0;
    for (name, ready) in &theirs {
        if mine.contains(*name) {
            continue;
        }
        let Some(file) = ready.filter(|_| tried < PER_PASS) else {
            outcome.waiting += 1;
            continue;
        };
        tried += 1;
        let Ok(data) = cloud.read(file) else {
            outcome.failed += 1;
            continue;
        };
        match store.put(name, &data) {
            Ok(()) => outcome.changed += 1,
            Err(error) if error.code == StorageErrorCode::Conflict => {}
            Err(_) => outcome.failed += 1,
        }
    }

    let mut missing: Vec<_> = mine
        .iter()
        .filter(|name| !theirs.contains_key(name.as_str()))
        .collect();
    missing.sort();
    for name in missing.into_iter().take(PER_PASS) {
        let data = store.read(name).ok().flatten();
        let is_given =
            data.is_some_and(|data| cloud.write(&format!("{device}/{name}"), &data).is_ok());
        outcome.failed += usize::from(!is_given);
    }
    Ok(())
}
