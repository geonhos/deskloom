//! The commands for the exchange with other devices. They need a managed [`SyncService`].

use std::path::Path;
use std::sync::Arc;

use chrono::Utc;
use deskloom_core::assistant::SharedAssistant;
use deskloom_core::sync::service::{News, Problem, Status, SyncService};
use deskloom_eventkit::cloud::{self, ICloudDrive};
use serde::Serialize;
use tauri::{async_runtime::spawn_blocking, AppHandle, Emitter, Manager, Runtime, State};

/// Exchanges nothing before the user turns it on.
pub fn start<R: Runtime>(app: &AppHandle<R>, root: &Path) -> SyncService {
    let drive = ICloudDrive {
        folder: folder_name(app),
    };
    let service = SyncService::new(root, Arc::new(drive));
    app.manage(service.clone());
    let (app, started) = (app.clone(), service.clone());
    std::thread::spawn(move || {
        let woken = service.clone();
        service.run(
            Utc::now,
            move |place| {
                let woken = woken.clone();
                cloud::watch(&place.path, move || woken.wake());
            },
            move |news| {
                let event = match news {
                    News::Files => "files-changed",
                    News::Status => "sync-changed",
                };
                // Fails only while the app is quitting.
                let _ = app.emit(event, ());
            },
        )
    });
    started
}

/// The AI of this device, which also answers the other devices of the user.
#[cfg(not(target_os = "ios"))]
pub fn assistant(_: &SyncService) -> SharedAssistant {
    Arc::new(deskloom_core::claude::InstalledClaude)
}

/// iOS cannot start the CLI, so it asks the Mac.
#[cfg(target_os = "ios")]
pub fn assistant(service: &SyncService) -> SharedAssistant {
    Arc::new(deskloom_core::sync::relay::RemoteAssistant(service.clone()))
}

/// Another build of the app, with a name of its own, gets a folder of its own.
fn folder_name<R: Runtime>(app: &AppHandle<R>) -> String {
    let name = app.config().product_name.clone();
    name.unwrap_or_else(|| "deskloom".into())
}

#[tauri::command]
pub async fn sync_status<R: Runtime>(
    app: AppHandle<R>,
    service: State<'_, SyncService>,
) -> Result<SyncView, SyncFailure> {
    Ok(SyncView::new(&app, service.status()))
}

/// Waits for the user where they have to choose the folder.
#[tauri::command]
pub async fn turn_on_sync<R: Runtime>(
    app: AppHandle<R>,
    service: State<'_, SyncService>,
) -> Result<SyncView, SyncFailure> {
    with_service(&app, &service, SyncService::turn_on).await
}

#[tauri::command]
pub async fn turn_off_sync<R: Runtime>(
    app: AppHandle<R>,
    service: State<'_, SyncService>,
) -> Result<SyncView, SyncFailure> {
    with_service(&app, &service, SyncService::turn_off).await
}

async fn with_service<R: Runtime>(
    app: &AppHandle<R>,
    service: &SyncService,
    call: fn(&SyncService) -> Result<Status, Problem>,
) -> Result<SyncView, SyncFailure> {
    let service = service.clone();
    let status = spawn_blocking(move || call(&service)).await;
    match status.unwrap_or(Err(Problem::Internal)) {
        Ok(status) => Ok(SyncView::new(app, status)),
        Err(code) => Err(SyncFailure { code }),
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncView {
    #[serde(flatten)]
    status: Status,
    /// The name of the folder in the cloud drive.
    folder: String,
    /// The user has to choose the folder by hand.
    asks_for_folder: bool,
}

impl SyncView {
    fn new<R: Runtime>(app: &AppHandle<R>, status: Status) -> Self {
        Self {
            status,
            folder: folder_name(app),
            asks_for_folder: cfg!(target_os = "ios"),
        }
    }
}

#[derive(Debug, Serialize)]
pub struct SyncFailure {
    code: Problem,
}
