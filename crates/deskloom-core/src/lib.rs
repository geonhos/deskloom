//! Calendar models, the provider interface and file storage. Knows nothing about Tauri or Apple
//! frameworks.

pub mod calendar;
pub mod fake;
mod frontmatter;
pub mod memo;
pub mod storage;
pub mod tidy;
pub mod todo;
