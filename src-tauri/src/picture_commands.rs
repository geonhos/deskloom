//! The commands for the pictures of the memos. They need a managed [`PictureStore`].

use std::time::SystemTime;

use deskloom_core::picture::{PictureStore, MAX_BYTES};
use deskloom_core::storage::{StorageError, StorageErrorCode};
use serde::Serialize;
use tauri::{
    async_runtime::spawn_blocking,
    ipc::{InvokeBody, Request, Response},
    State,
};

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
enum PictureErrorCode {
    /// Not a picture that every device shows, or too large.
    BadPicture,
    OutsideRoot,
    Io,
}

#[derive(Debug, Serialize)]
pub struct PictureError {
    code: PictureErrorCode,
    message: String,
}

impl PictureError {
    fn new(code: PictureErrorCode, message: impl ToString) -> Self {
        Self {
            code,
            message: message.to_string(),
        }
    }
}

impl From<StorageError> for PictureError {
    fn from(error: StorageError) -> Self {
        let code = match error.code {
            StorageErrorCode::NotUtf8 => PictureErrorCode::BadPicture,
            StorageErrorCode::OutsideRoot => PictureErrorCode::OutsideRoot,
            StorageErrorCode::Conflict | StorageErrorCode::Io => PictureErrorCode::Io,
        };
        Self::new(code, error.message)
    }
}

/// Saves the picture that is the body of the call, and returns its name.
#[tauri::command]
pub async fn add_picture(
    store: State<'_, PictureStore>,
    request: Request<'_>,
) -> Result<String, PictureError> {
    let InvokeBody::Raw(data) = request.body() else {
        let message = "the picture has to come as bytes";
        return Err(PictureError::new(PictureErrorCode::BadPicture, message));
    };
    if data.len() > MAX_BYTES {
        let message = "the picture is too large";
        return Err(PictureError::new(PictureErrorCode::BadPicture, message));
    }
    let (store, data) = (store.inner().clone(), data.clone());
    let name = spawn_blocking(move || store.add(&data, SystemTime::now().into())).await;
    Ok(name.map_err(|error| PictureError::new(PictureErrorCode::Io, error))??)
}

/// The bytes of a picture. None at all if it is not on this device yet.
#[tauri::command]
pub async fn read_picture(
    store: State<'_, PictureStore>,
    name: String,
) -> Result<Response, PictureError> {
    let store = store.inner().clone();
    let data = spawn_blocking(move || store.read(&name)).await;
    let data = data.map_err(|error| PictureError::new(PictureErrorCode::Io, error))??;
    Ok(Response::new(data.unwrap_or_default()))
}

#[cfg(test)]
mod tests {
    use serde_json::json;
    use tauri::{
        ipc::{CallbackFn, InvokeResponseBody},
        test::{get_ipc_response, mock_builder, mock_context, noop_assets},
        webview::InvokeRequest,
        Manager, WebviewWindowBuilder,
    };

    use super::*;

    #[test]
    fn the_screen_gets_back_the_picture_that_it_gave() {
        let root = tempfile::tempdir().unwrap();
        let app = crate::commands::register(mock_builder())
            .build(mock_context(noop_assets()))
            .unwrap();
        app.manage(PictureStore::new(root.path()));
        let window = WebviewWindowBuilder::new(&app, "main", Default::default())
            .build()
            .unwrap();
        let invoke = |cmd: &str, body: InvokeBody| {
            let request = InvokeRequest {
                cmd: cmd.into(),
                callback: CallbackFn(0),
                error: CallbackFn(1),
                url: "tauri://localhost".parse().unwrap(),
                body,
                headers: Default::default(),
                invoke_key: tauri::test::INVOKE_KEY.to_string(),
            };
            get_ipc_response(&window, request)
        };
        let bytes = |name: &str| match invoke("read_picture", json!({ "name": name }).into()) {
            Ok(InvokeResponseBody::Raw(data)) => data,
            other => panic!("{other:?}"),
        };
        let data = b"\xff\xd8\xff\x00".to_vec();

        let name = invoke("add_picture", InvokeBody::Raw(data.clone())).unwrap();
        let name: String = name.deserialize().unwrap();

        assert_eq!(bytes(&name), data);
        assert!(bytes("20260310-00000000.jpg").is_empty());
        let error = invoke("add_picture", InvokeBody::Raw(b"text".to_vec())).unwrap_err();
        assert_eq!(error["code"], "badPicture");
    }
}
