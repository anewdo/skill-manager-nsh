use nsh_core::{JsonValue, prelude::*};

use crate::api::native::{run_blocking, to_json};
use crate::core::error::AppError;

/// Native file dialogs used by the TSX flows.
#[module]
pub struct DialogNative;

#[module]
impl DialogNative {
    /// Opens the system picker for local import folders or ZIP files.
    pub async fn choose_paths(kind: String) -> std::result::Result<JsonValue, JsError> {
        run_blocking(move || {
            let dialog = rfd::FileDialog::new();
            let paths = match kind.as_str() {
                "folder" => dialog.pick_folders(),
                "zip" => dialog.add_filter("ZIP", &["zip"]).pick_files(),
                _ => return Err(AppError::invalid_input("expected folder or zip")),
            };
            Ok(paths.map(|paths| {
                paths
                    .into_iter()
                    .map(|path| path.to_string_lossy().into_owned())
                    .collect::<Vec<_>>()
            }))
        })
        .await
        .and_then(to_json)
    }
}
