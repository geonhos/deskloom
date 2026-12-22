//! Calendar models, the provider interface, file storage and the AI that tidies memos. Knows nothing
//! about Tauri or Apple frameworks.

pub mod ai;
pub mod calendar;
#[cfg(not(target_os = "ios"))]
pub mod claude;
pub mod fake;
mod frontmatter;
pub mod gate;
pub mod memo;
pub mod reminders;
pub mod search;
pub mod settings;
pub mod storage;
pub mod tidy;
pub mod todo;
