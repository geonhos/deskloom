//! The app for the Mac, the iPhone and the iPad.

mod commands;
mod exam_commands;
mod goal_commands;
mod note_commands;
mod picture_commands;
mod search_commands;
mod suggestion_commands;
mod sync_commands;
mod tidy_commands;
mod todo_commands;
mod trash;
mod voice_commands;

use std::sync::Arc;

use chrono::Local;
use deskloom_core::goal::GoalStore;
use deskloom_core::memo::MemoStore;
use deskloom_core::picture::PictureStore;
use deskloom_core::todo::TodoStore;
use deskloom_core::voice::Voice;
use deskloom_eventkit::speech;
use tauri::Manager;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let voice = Voice::new(Arc::new(speech::SystemRecognizer));
    let recording = voice.clone();
    speech::on_event(move |id, event| recording.receive(id, event));
    let move_to_trash: commands::MoveToTrash = trash::move_to_trash;
    commands::register(tauri::Builder::default())
        .manage(move_to_trash)
        .manage::<todo_commands::Clock>(|| Local::now().fixed_offset())
        .manage(voice)
        .setup(|app| {
            // The folder that holds the user's files.
            let root = app.path().app_data_dir()?;
            let sync = sync_commands::start(app.handle(), &root);
            let assistant = sync_commands::assistant(&sync);
            let tidier = tidy_commands::Tidier::new(&root, assistant.clone());
            #[cfg(not(target_os = "ios"))]
            sync.help_with(&root, tidier.gate(), assistant.clone());
            let notes = note_commands::NoteSearch::new(&root, tidier.gate(), assistant.clone());
            app.manage(notes);
            app.manage(goal_commands::Planner::new(assistant.clone()));
            app.manage(exam_commands::ExamSearch::new(assistant));
            app.manage(tidier);
            app.manage(suggestion_commands::Suggestions::new(&root));
            app.manage(TodoStore::new(&root));
            app.manage(GoalStore::new(&root));
            app.manage(PictureStore::new(&root));
            app.manage(MemoStore::new(root));
            app.manage(exam_commands::Browser::new(app.handle().clone()));
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("deskloom failed to start");
}
