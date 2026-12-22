mod commands;

use std::sync::Arc;

use deskloom_eventkit::EventKitCalendar;
use tauri::Emitter;

fn main() {
    commands::register(tauri::Builder::default(), Arc::new(EventKitCalendar))
        .setup(|app| {
            let app = app.handle().clone();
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
