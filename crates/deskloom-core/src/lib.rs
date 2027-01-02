//! Calendar models, the provider interface, file storage, the AI that tidies memos, plans goals and
//! finds exam dates, and the rules of a voice recording. Knows nothing about Tauri or Apple frameworks.

pub mod ai;
pub mod calendar;
#[cfg(not(target_os = "ios"))]
pub mod claude;
pub mod exam_ai;
pub mod fake;
mod frontmatter;
pub mod gate;
pub mod goal;
pub mod goal_ai;
pub mod memo;
pub mod reminders;
pub mod search;
pub mod settings;
pub mod storage;
pub mod suggestion;
pub mod sync;
pub mod tidy;
pub mod todo;
pub mod voice;
pub mod web;
