//! [`Drive`] backed by iCloud Drive. The app needs no iCloud entitlement for it: a Mac opens the folder by
//! its path, and the user chooses it on iOS.

use std::ffi::c_void;
use std::io;
use std::path::Path;
use std::sync::OnceLock;

use deskloom_core::sync::service::{Drive, Place, Problem};
use deskloom_core::sync::{Cloud, CloudFile, CloudFolder};
use serde::{de::DeserializeOwned, Deserialize};
use swift_rs::{autoreleasepool, swift, SRString};

swift!(fn deskloom_cloud_choose(name: &SRString) -> SRString);
swift!(fn deskloom_cloud_open(token: &SRString) -> SRString);
swift!(fn deskloom_cloud_files(path: &SRString) -> SRString);
// `callback` is an `extern "C" fn()`. The macro takes no function pointers.
swift!(fn deskloom_cloud_watch(path: &SRString, callback: *const c_void));

pub struct ICloudDrive {
    /// The name of the app's folder there.
    pub folder: String,
}

impl Drive for ICloudDrive {
    fn choose(&self) -> Result<Option<Place>, Problem> {
        call(&self.folder, |name| unsafe { deskloom_cloud_choose(name) })
    }

    fn open(&self, token: &str) -> Result<Place, Problem> {
        call(token, |token| unsafe { deskloom_cloud_open(token) })
    }

    fn cloud(&self, place: &Place) -> Box<dyn Cloud> {
        Box::new(ICloudFolder(CloudFolder(place.path.clone())))
    }
}

/// The system knows which files are only in the cloud. The others are ordinary files.
struct ICloudFolder(CloudFolder);

impl Cloud for ICloudFolder {
    fn list(&self) -> io::Result<Vec<CloudFile>> {
        let path = self.0 .0.to_string_lossy();
        call(&path, |path| unsafe { deskloom_cloud_files(path) })
            .map_err(|problem| io::Error::other(format!("{problem:?}")))
    }

    fn read(&self, name: &str) -> io::Result<Vec<u8>> {
        self.0.read(name)
    }

    fn write(&self, name: &str, data: &[u8]) -> io::Result<()> {
        self.0.write(name, data)
    }
}

static ON_CHANGE: OnceLock<Box<dyn Fn() + Send + Sync>> = OnceLock::new();

/// Calls `handler` whenever something in the folder changes, on whichever thread the system uses. A later
/// call watches another folder, but keeps the first handler.
pub fn watch(folder: &Path, handler: impl Fn() + Send + Sync + 'static) {
    extern "C" fn changed() {
        if let Some(handler) = ON_CHANGE.get() {
            handler();
        }
    }
    let _ = ON_CHANGE.set(Box::new(handler));
    let path = folder.to_string_lossy();
    let changed = changed as extern "C" fn() as *const c_void;
    autoreleasepool!(unsafe { deskloom_cloud_watch(&path.as_ref().into(), changed) });
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
enum Reply<T> {
    Ok(T),
    Error(Problem),
}

fn call<T: DeserializeOwned>(
    argument: &str,
    function: impl FnOnce(&SRString) -> SRString,
) -> Result<T, Problem> {
    // Rust threads have no autorelease pool, and Swift returns autoreleased objects.
    autoreleasepool!(decode(&function(&argument.into())))
}

fn decode<T: DeserializeOwned>(json: &str) -> Result<T, Problem> {
    match serde_json::from_str(json) {
        Ok(Reply::Ok(value)) => Ok(value),
        Ok(Reply::Error(problem)) => Err(problem),
        Err(_) => Err(Problem::Internal),
    }
}

#[cfg(test)]
mod tests {
    use std::fs;

    use super::*;

    #[test]
    fn decodes_what_swift_writes() {
        let place = Place {
            token: "a".into(),
            path: "/b".into(),
        };
        let json = r#"{"ok":{"token":"a","path":"/b"}}"#;
        assert_eq!(decode::<Option<Place>>(json), Ok(Some(place)));
        assert_eq!(decode::<Option<Place>>(r#"{"ok":null}"#), Ok(None));
        for (name, problem) in [
            ("noDrive", Problem::NoDrive),
            ("notInCloud", Problem::NotInCloud),
            ("otherFolder", Problem::OtherFolder),
            ("folderMissing", Problem::FolderMissing),
            ("cloudUnreadable", Problem::CloudUnreadable),
            ("internal", Problem::Internal),
        ] {
            let json = format!(r#"{{"error":"{name}"}}"#);
            assert_eq!(decode::<Place>(&json), Err(problem), "{name}");
        }
    }

    /// Goes through the real Swift library, with an ordinary folder.
    #[test]
    fn swift_lists_what_rust_wrote() {
        let path = std::env::temp_dir().join(format!("deskloom-cloud-{}", std::process::id()));
        fs::create_dir_all(&path).unwrap();
        let cloud = ICloudFolder(CloudFolder(path.clone()));
        cloud.write("device/a.json", b"{}").unwrap();
        let files = cloud.list().unwrap();
        let missing = ICloudFolder(CloudFolder(path.join("missing"))).list();
        fs::remove_dir_all(&path).unwrap();
        assert_eq!(files.len(), 1);
        assert_eq!(
            (files[0].name.as_str(), files[0].is_ready),
            ("device/a.json", true)
        );
        assert!(missing.is_err());
    }
}
