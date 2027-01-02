//! The app for the Mac, the iPhone and the iPad.

mod commands;
mod exam_commands;
mod goal_commands;
mod reminder_commands;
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
use deskloom_core::todo::TodoStore;
use deskloom_core::voice::Voice;
use deskloom_eventkit::{speech, EventKitCalendar};
use tauri::{Emitter, Manager};

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let voice = Voice::new(Arc::new(speech::SystemRecognizer));
    let recording = voice.clone();
    speech::on_event(move |id, event| recording.receive(id, event));
    let move_to_trash: commands::MoveToTrash = trash::move_to_trash;
    commands::register(tauri::Builder::default(), Arc::new(EventKitCalendar))
        .manage(move_to_trash)
        .manage::<todo_commands::Clock>(|| Local::now().fixed_offset())
        .manage(goal_commands::Planner::new())
        .manage(exam_commands::ExamSearch::new())
        .manage(voice)
        .setup(|app| {
            // The folder that holds the user's files.
            let root = app.path().app_data_dir()?;
            app.manage(tidy_commands::Tidier::new(&root));
            app.manage(suggestion_commands::Suggestions::new(&root));
            app.manage(TodoStore::new(&root));
            app.manage(GoalStore::new(&root));
            sync_commands::start(app.handle(), &root);
            app.manage(MemoStore::new(root));
            let app = app.handle().clone();
            app.manage(exam_commands::Browser::new(app.clone()));
            // Off the main thread, because this opens the event store.
            std::thread::spawn(move || {
                deskloom_eventkit::on_change(move || {
                    // Fails only while the app is quitting.
                    let _ = app.emit("calendar-changed", ());
                });
            });
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("deskloom failed to start");
}
