//! What becomes of a file that two devices changed without knowing of each other. The result depends
//! only on the two contents and their order, so that each device comes to the same one.

use std::path::Path;

use uuid::{Builder, Uuid};

use super::hash_of;
use crate::frontmatter::Frontmatter;
use crate::goal;
use crate::todo::{file_name, optional, parse_fields, render_fields, set, Fields};

/// Ends the title of a copy, so that the user sees why there are two.
const OTHER_VERSION: &str = "(다른 기기에서 고친 내용)";
const MAX_TITLE: usize = 60;

pub(super) struct Merged {
    pub(super) content: String,
    /// The path and the content of a new file, if one cannot hold both changes.
    pub(super) copy: Option<(String, String)>,
}

/// The file holds the later content. If that lacks something that the user wrote in the earlier one,
/// it stays as a copy.
pub(super) fn merge(path: &str, later: String, earlier: &str) -> Merged {
    let (folder, name) = path.split_once('/').unwrap_or_default();
    let (content, copy) = match folder {
        "memos" => {
            let copy = memo_copy(name, &later, earlier);
            (later, copy)
        }
        "todos" => {
            let copy = todo_copy(path, &later, earlier);
            (later, copy)
        }
        "goals" => match goal::merge(&later, earlier) {
            Some(merged) => (merged, None),
            None => {
                let copy = json_copy(path, earlier);
                (later, copy)
            }
        },
        // The app writes these once, or only marks them as answered.
        _ => (later, None),
    };
    let copy = copy.map(|(name, copy)| (format!("{folder}/{name}"), copy));
    Merged { content, copy }
}

/// The same on each device, and another one for another content.
fn copy_id(content: &str) -> Uuid {
    Builder::from_random_bytes(hash_of(content).to_be_bytes()).into_uuid()
}

fn split(text: &str) -> (Frontmatter, &str) {
    Frontmatter::split(text.strip_prefix('\u{feff}').unwrap_or(text))
}

/// `None` for a memo without one, and for anything else.
pub(super) fn memo_id(path: &str, content: &str) -> Option<String> {
    path.starts_with("memos/")
        .then(|| split(content).0)?
        .get("id")
}

/// `name` can be in a folder.
fn memo_copy(name: &str, later: &str, earlier: &str) -> Option<(String, String)> {
    let (later, later_body) = split(later);
    let (frontmatter, body) = split(earlier);
    let (id, later_id) = (frontmatter.get("id"), later.get("id"));
    if id.is_some() && later_id.is_some() && id != later_id {
        // Two memos that got the same name. Only the name has to change.
        return Some((copy_name(name, copy_id(earlier)), earlier.to_owned()));
    }
    // The rest is what the AI wrote, and can be had again.
    (later_body != body).then(|| changed_copy(name, earlier))
}

/// For a change of a memo that is elsewhere by now.
pub(super) fn moved_copy(path: &str, changed: &str) -> Option<(String, String)> {
    let (folder, name) = path.split_once('/')?;
    let (name, copy) = changed_copy(name, changed);
    Some((format!("{folder}/{name}"), copy))
}

/// The path for a memo whose own one is taken, in the same folder.
pub(super) fn other_name(path: &str, content: &str) -> String {
    copy_name(path, copy_id(content))
}

/// The memo with an id of its own, and a title that tells why it is there.
pub(super) fn own_memo(content: &str) -> String {
    changed_copy("", content).1
}

fn changed_copy(name: &str, content: &str) -> (String, String) {
    let (mut frontmatter, body) = split(content);
    let first_line = body.lines().map(str::trim).find(|line| !line.is_empty());
    let title = frontmatter
        .get("title")
        .or_else(|| first_line.map(|line| line.chars().take(MAX_TITLE).collect()))
        .unwrap_or_default();
    let id = copy_id(content);
    let id_text = id.hyphenated().to_string().to_uppercase();
    frontmatter.set("id", Some(&id_text));
    frontmatter.set("title", Some(&marked(&title)));
    (copy_name(name, id), frontmatter.render(body))
}

/// In the same folder.
fn copy_name(name: &str, id: Uuid) -> String {
    let stem = Path::new(name).file_stem().unwrap_or_default();
    // A name has at most 255 bytes.
    let stem: String = stem.to_string_lossy().chars().take(MAX_TITLE).collect();
    let id = id.simple().to_string().to_uppercase();
    let copy = format!("{stem}-{}.md", &id[..8]);
    Path::new(name)
        .with_file_name(copy)
        .to_string_lossy()
        .into_owned()
}

fn todo_copy(path: &str, later: &str, earlier: &str) -> Option<(String, String)> {
    let user_wrote = |text: &str| {
        let fields = parse_fields(Path::new(path), text.as_bytes()).ok()?;
        let value = |key| optional::<String>(&fields, key).ok().flatten();
        Some((value("title"), value("due")))
    };
    if user_wrote(later) == user_wrote(earlier) {
        return None;
    }
    json_copy(path, earlier)
}

/// `None` if the content is damaged.
fn json_copy(path: &str, content: &str) -> Option<(String, String)> {
    let mut fields: Fields = parse_fields(Path::new(path), content.as_bytes()).ok()?;
    let title: String = optional(&fields, "title").ok()??;
    let id = copy_id(content);
    let id_text = id.hyphenated().to_string().to_uppercase();
    set(&mut fields, "id", Some(id_text));
    set(&mut fields, "title", Some(marked(&title)));
    let copy = String::from_utf8(render_fields(&fields)).ok()?;
    Some((file_name(id), copy))
}

fn marked(title: &str) -> String {
    match title.ends_with(OTHER_VERSION) {
        true => title.to_owned(),
        false => format!("{title} {OTHER_VERSION}").trim_start().to_owned(),
    }
}
