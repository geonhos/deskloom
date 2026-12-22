//! Memos as Markdown files in the `memos` folder of the root. The files are the source of truth.

use std::fs::{self, Permissions};
use std::io;
use std::path::{Path, PathBuf};
use std::time::SystemTime;

use chrono::{DateTime, SubsecRound, Utc};
use uuid::Uuid;

use crate::frontmatter::Frontmatter;
use crate::storage::{
    self, format_timestamp, parse_timestamp, Loaded, StorageError, StorageErrorCode,
};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Memo {
    id: String,
    path: PathBuf,
    created_at: DateTime<Utc>,
    updated_at: DateTime<Utc>,
    pub body: String,
    pub title: Option<String>,
    pub category: Option<String>,
    pub summary: Option<String>,
    pub excluded_from_ai: bool,
    frontmatter: Frontmatter,
    /// The file's bytes when it was loaded or last saved, for conflict detection.
    disk_data: Vec<u8>,
}

impl Memo {
    /// The `id` in the file. A file without one uses its name, until a save writes it.
    pub fn id(&self) -> &str {
        &self.id
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    /// An opaque token for the file and the bytes this memo was read from. It changes when either
    /// does, so it tells whether a caller still has the current version.
    pub fn revision(&self) -> String {
        let name = self.path.file_name().unwrap_or_default();
        // FNV-1a: the UI keeps the token across app updates, and std's hashes may change.
        let bytes = name.as_encoded_bytes().iter().chain(&[0]);
        let hash = bytes
            .chain(&self.disk_data)
            .fold(0xcbf2_9ce4_8422_2325_u64, |hash, &byte| {
                (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
            });
        format!("{hash:016x}")
    }

    pub fn created_at(&self) -> DateTime<Utc> {
        self.created_at
    }

    pub fn updated_at(&self) -> DateTime<Utc> {
        self.updated_at
    }

    fn read(path: &Path) -> Result<Self, StorageError> {
        let data = storage::read(path)?;
        Self::parse(path, data)
    }

    fn parse(path: &Path, data: Vec<u8>) -> Result<Self, StorageError> {
        let text = std::str::from_utf8(&data).map_err(|error| {
            StorageError::new(StorageErrorCode::NotUtf8, path, error.to_string())
        })?;
        let (frontmatter, body) = Frontmatter::split(text.strip_prefix('\u{feff}').unwrap_or(text));
        let metadata = fs::metadata(path).map_err(|error| StorageError::io(path, error))?;
        let modified = metadata
            .modified()
            .map_err(|error| StorageError::io(path, error))?;
        let created = metadata.created().unwrap_or(modified);
        let time = |key, fallback| {
            frontmatter
                .get(key)
                .and_then(|text| parse_timestamp(&text))
                .unwrap_or_else(|| DateTime::<Utc>::from(fallback).round_subsecs(3))
        };
        let id = frontmatter.get("id").unwrap_or_else(|| {
            path.file_stem()
                .unwrap_or_default()
                .to_string_lossy()
                .into_owned()
        });
        Ok(Self {
            id,
            path: path.to_owned(),
            created_at: time("created", created),
            updated_at: time("updated", modified),
            body: body.to_owned(),
            title: frontmatter.get("title"),
            category: frontmatter.get("category"),
            summary: frontmatter.get("summary"),
            excluded_from_ai: is_excluded(frontmatter.get("excludedFromAI")),
            frontmatter,
            disk_data: data,
        })
    }

    /// Brings the frontmatter up to date and returns the file contents.
    fn serialize(&mut self) -> Vec<u8> {
        let frontmatter = &mut self.frontmatter;
        if frontmatter.get("id").is_none() {
            frontmatter.set("id", Some(&self.id));
        }
        if frontmatter.get("created").is_none() {
            frontmatter.set("created", Some(&format_timestamp(self.created_at)));
        }
        let written = frontmatter.get("updated");
        if written.and_then(|text| parse_timestamp(&text)) != Some(self.updated_at) {
            frontmatter.set("updated", Some(&format_timestamp(self.updated_at)));
        }
        frontmatter.set("title", self.title.as_deref());
        frontmatter.set("category", self.category.as_deref());
        frontmatter.set("summary", self.summary.as_deref());
        if is_excluded(frontmatter.get("excludedFromAI")) != self.excluded_from_ai {
            let value = self.excluded_from_ai.to_string();
            frontmatter.set("excludedFromAI", Some(&value));
        }
        frontmatter.render(&self.body).into_bytes()
    }
}

/// What a trashed memo file held, so that it can be written again.
#[derive(Debug, Clone)]
pub struct TrashedMemo {
    memo: Memo,
    permissions: Permissions,
    modified: SystemTime,
}

impl TrashedMemo {
    pub fn revision(&self) -> String {
        self.memo.revision()
    }
}

/// Anything other than a clear "no" excludes the memo.
fn is_excluded(value: Option<String>) -> bool {
    value.is_some_and(|value| !["false", "no", "off"].contains(&value.to_lowercase().as_str()))
}

/// Calls block on file access, so never make them on the UI thread.
#[derive(Debug, Clone)]
pub struct MemoStore {
    folder: PathBuf,
}

impl MemoStore {
    pub fn new(root: impl AsRef<Path>) -> Self {
        Self {
            folder: root.as_ref().join("memos"),
        }
    }

    /// Reads every `.md` file, ordered by file name. Never writes.
    pub fn load(&self) -> Result<Loaded<Memo>, StorageError> {
        storage::load(&self.folder, "md", Memo::read)
    }

    pub fn create(&self, body: &str, now: DateTime<Utc>) -> Result<Memo, StorageError> {
        let id = Uuid::new_v4().hyphenated().to_string().to_uppercase();
        let now = format_timestamp(now);
        let path = self.folder.join(format!("{}-{}.md", &now[..10], &id[..8]));
        let mut frontmatter = Frontmatter::default();
        frontmatter.set("id", Some(&id));
        frontmatter.set("created", Some(&now));
        frontmatter.set("updated", Some(&now));
        let data = frontmatter.render(body).into_bytes();
        storage::create(&path, &data)?;
        Memo::parse(&path, data)
    }

    /// Saves the user's changes and sets the updated time. Continue with the returned memo; saving
    /// the old value again is a conflict.
    pub fn save(&self, memo: &Memo, now: DateTime<Utc>) -> Result<Memo, StorageError> {
        self.check_owner(memo)?;
        let mut memo = memo.clone();
        memo.updated_at = now.round_subsecs(3);
        let data = memo.serialize();
        storage::replace(&memo.path, &memo.disk_data, &data)?;
        memo.disk_data = data;
        Ok(memo)
    }

    /// The memo as its file holds it, without unsaved changes. A conflict if the file changed after
    /// `memo` was loaded.
    pub(crate) fn saved(&self, memo: &Memo) -> Result<Memo, StorageError> {
        self.check_owner(memo)?;
        match fs::symlink_metadata(&memo.path) {
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                Err(storage::changed(&memo.path))
            }
            _ if storage::read(&memo.path)? != memo.disk_data => Err(storage::changed(&memo.path)),
            _ => Memo::parse(&memo.path, memo.disk_data.clone()),
        }
    }

    /// Moves the memo's file to the trash, unless it changed after it was loaded. Only for a
    /// request by the user, never for the AI.
    pub fn trash(
        &self,
        memo: &Memo,
        move_to_trash: impl FnOnce(&Path) -> io::Result<()>,
    ) -> Result<TrashedMemo, StorageError> {
        self.check_owner(memo)?;
        // Read before the file is gone, but a failure to trash it is reported first.
        let metadata = fs::symlink_metadata(&memo.path);
        storage::trash(&memo.path, &memo.disk_data, move_to_trash)?;
        let metadata = metadata.map_err(|error| StorageError::io(&memo.path, error))?;
        Ok(TrashedMemo {
            memo: memo.clone(),
            permissions: metadata.permissions(),
            modified: metadata.modified().unwrap_or(memo.updated_at.into()),
        })
    }

    /// Writes the file again under its old name. The one in the trash stays there, because an app
    /// may not be allowed to read the trash.
    pub fn restore(&self, trashed: &TrashedMemo) -> Result<Memo, StorageError> {
        let TrashedMemo {
            memo,
            permissions,
            modified,
        } = trashed;
        self.check_owner(memo)?;
        storage::create(&memo.path, &memo.disk_data)?;
        // The text is back already, so a failure here is not one of the restore.
        let _ = fs::File::options()
            .write(true)
            .open(&memo.path)
            .and_then(|file| {
                file.set_modified(*modified)?;
                file.set_permissions(permissions.clone())
            });
        Memo::parse(&memo.path, memo.disk_data.clone())
    }

    fn check_owner(&self, memo: &Memo) -> Result<(), StorageError> {
        if memo.path.parent() == Some(self.folder.as_path()) {
            return Ok(());
        }
        let message = "the memo belongs to another store";
        Err(StorageError::new(
            StorageErrorCode::OutsideRoot,
            &memo.path,
            message,
        ))
    }
}

#[cfg(test)]
mod tests {
    use tempfile::TempDir;

    use super::*;

    fn at(text: &str) -> DateTime<Utc> {
        text.parse().unwrap()
    }

    fn t0() -> DateTime<Utc> {
        at("2026-03-10T00:00:00Z")
    }

    struct Root {
        folder: TempDir,
        store: MemoStore,
    }

    impl Root {
        fn new() -> Self {
            let folder = tempfile::tempdir().unwrap();
            fs::create_dir(folder.path().join("memos")).unwrap();
            let store = MemoStore::new(folder.path());
            Self { folder, store }
        }

        fn write(&self, name: &str, content: impl AsRef<[u8]>) -> PathBuf {
            let path = self.folder.path().join("memos").join(name);
            fs::write(&path, content).unwrap();
            path
        }

        fn only_memo(&self) -> Memo {
            let mut loaded = self.store.load().unwrap();
            assert_eq!(loaded.failures, []);
            assert_eq!(loaded.items.len(), 1);
            loaded.items.remove(0)
        }

        fn file_names(&self) -> Vec<String> {
            let mut names: Vec<_> = fs::read_dir(self.folder.path().join("memos"))
                .unwrap()
                .map(|entry| entry.unwrap().file_name().into_string().unwrap())
                .collect();
            names.sort();
            names
        }
    }

    fn text(path: &Path) -> String {
        fs::read_to_string(path).unwrap()
    }

    #[test]
    fn created_memos_get_separate_files_and_reload() {
        // The root and its memos folder do not exist yet.
        let folder = tempfile::tempdir().unwrap();
        let store = MemoStore::new(folder.path().join("new"));
        assert_eq!(store.load().unwrap().items, []);

        let first = store.create("같은 내용\n", t0()).unwrap();
        let second = store.create("같은 내용\n", t0()).unwrap();

        assert_ne!(first.path(), second.path());
        assert_ne!(first.id(), second.id());
        let name = format!("2026-03-10-{}.md", &first.id()[..8]);
        assert_eq!(first.path(), folder.path().join("new/memos").join(name));
        let loaded = store.load().unwrap().items;
        assert_eq!(loaded.len(), 2);
        let reloaded = loaded.iter().find(|memo| memo.id() == first.id()).unwrap();
        assert_eq!(reloaded.body, "같은 내용\n");
        assert_eq!(reloaded.created_at(), t0());
        assert_eq!(reloaded.updated_at(), t0());
        assert_eq!(reloaded.title, None);
        assert!(!reloaded.excluded_from_ai);
    }

    #[test]
    fn saving_keeps_unknown_keys() {
        let root = Root::new();
        let unknown = "tags:\n  - a\n\n  - b\n# a comment\nplugin: {x: 1}\n";
        let file = root.write(
            "a.md",
            format!("---\nid: abc\ncreated: 2026-03-10T09:00:00+09:00\n{unknown}title: 'it''s'\nsummary: >-\n  one\n  two\n---\nbody\n"),
        );
        let mut memo = root.only_memo();
        assert_eq!(memo.title.as_deref(), Some("it's"));
        assert_eq!(memo.summary.as_deref(), Some("one two"));
        assert_eq!(memo.created_at(), t0());

        memo.category = Some("work: \"x\" #1".into());
        memo.summary = Some("new".into());
        root.store.save(&memo, at("2026-03-10T00:01:00Z")).unwrap();

        assert_eq!(
            text(&file),
            format!("---\nid: abc\ncreated: 2026-03-10T09:00:00+09:00\n{unknown}title: 'it''s'\nsummary: \"new\"\nupdated: \"2026-03-10T00:01:00.000Z\"\ncategory: \"work: \\\"x\\\" #1\"\n---\nbody\n")
        );
        assert_eq!(root.only_memo().category.as_deref(), Some("work: \"x\" #1"));
    }

    #[test]
    fn a_plain_file_loads_as_body_without_being_modified() {
        for content in [
            "just text\n",
            "---\n\nprose between rules\n\n---\nmore\n",
            "---\nunclosed: true\n",
            "",
        ] {
            let root = Root::new();
            let file = root.write("plain.md", content);
            let memo = root.only_memo();
            assert_eq!(memo.body, content);
            assert_eq!(memo.id(), "plain", "{content:?}");
            assert_eq!(text(&file), content);
        }
    }

    #[test]
    fn saving_a_plain_file_keeps_its_body_and_id() {
        let root = Root::new();
        let file = root.write("plain.md", "first\r\nsecond");
        root.store.save(&root.only_memo(), t0()).unwrap();
        fs::rename(&file, file.with_file_name("renamed.md")).unwrap();

        let reloaded = root.only_memo();
        assert_eq!(reloaded.id(), "plain");
        assert_eq!(reloaded.body, "first\r\nsecond");
    }

    #[test]
    fn windows_line_endings_survive_saving() {
        let root = Root::new();
        let file = root.write("w.md", "---\r\nid: w\r\nother: 1\r\n---\r\nbody\r\n");
        let mut memo = root.only_memo();
        assert_eq!(memo.body, "body\r\n");
        memo.title = Some("t".into());
        root.store.save(&memo, t0()).unwrap();
        assert!(text(&file).starts_with("---\r\nid: w\r\nother: 1\r\n"));
        assert!(text(&file).ends_with("title: \"t\"\r\n---\r\nbody\r\n"));
    }

    #[test]
    fn the_exclusion_flag_fails_closed() {
        for (value, excluded) in [
            ("true", true),
            ("Yes", true),
            ("maybe", true),
            ("false # ok", false),
            ("", false),
        ] {
            let root = Root::new();
            root.write("a.md", format!("---\nexcludedFromAI: {value}\n---\n"));
            assert_eq!(root.only_memo().excluded_from_ai, excluded, "{value:?}");
        }
    }

    #[test]
    fn a_byte_order_mark_does_not_hide_metadata() {
        let root = Root::new();
        root.write("a.md", "\u{feff}---\nexcludedFromAI: true\n---\nbody");
        let memo = root.only_memo();
        assert!(memo.excluded_from_ai);
        assert_eq!(memo.body, "body");
    }

    #[test]
    fn saving_over_an_external_change_is_a_conflict() {
        for theirs in [Some("theirs"), None] {
            let root = Root::new();
            let mut memo = root.store.create("mine", t0()).unwrap();
            match theirs {
                Some(content) => fs::write(memo.path(), content).unwrap(),
                None => fs::remove_file(memo.path()).unwrap(),
            }
            let names = root.file_names();
            memo.body = "mine, edited".into();

            let error = root.store.save(&memo, t0()).unwrap_err();

            assert_eq!(error.code, StorageErrorCode::Conflict);
            assert_eq!(fs::read_to_string(memo.path()).ok().as_deref(), theirs);
            assert_eq!(root.file_names(), names);
        }
    }

    #[test]
    fn only_the_returned_memo_can_be_saved_again() {
        let root = Root::new();
        let first = root.store.create("one", t0()).unwrap();
        let second = root.store.save(&first, t0() + chrono::Duration::seconds(1));
        let later = t0() + chrono::Duration::seconds(2);

        let stale = root.store.save(&first, later).unwrap_err();
        assert_eq!(stale.code, StorageErrorCode::Conflict);
        assert!(root.store.save(&second.unwrap(), later).is_ok());
    }

    #[test]
    fn an_unreadable_file_is_reported_and_the_others_load() {
        let root = Root::new();
        root.write("bad.md", [0xff, 0xfe, 0x00]);
        root.write("good.md", "good");
        root.write(".hidden.md", "hidden");
        root.write("other.txt", "not a memo");

        let loaded = root.store.load().unwrap();

        let bodies: Vec<_> = loaded.items.iter().map(|memo| &memo.body).collect();
        assert_eq!(bodies, ["good"]);
        assert_eq!(loaded.failures.len(), 1);
        assert!(loaded.failures[0].path.ends_with("bad.md"));
        assert_eq!(loaded.failures[0].error.code, StorageErrorCode::NotUtf8);
    }

    /// Stands in for the system trash: a folder next to `memos`.
    fn move_aside(path: &Path) -> io::Result<()> {
        let trash = path.ancestors().nth(2).unwrap().join("trash");
        fs::create_dir_all(&trash)?;
        fs::rename(path, trash.join(path.file_name().unwrap()))
    }

    #[test]
    fn a_trashed_memo_can_be_restored_exactly_as_it_was() {
        let root = Root::new();
        // Without frontmatter, the shown date comes from the file.
        let path = root.write("a.md", "우유\r\n");
        let file = fs::File::options().write(true).open(&path).unwrap();
        file.set_modified(t0().into()).unwrap();
        let mut permissions = file.metadata().unwrap().permissions();
        permissions.set_readonly(true);
        file.set_permissions(permissions.clone()).unwrap();
        let memo = root.store.load().unwrap().items.remove(0);

        let trashed = root.store.trash(&memo, move_aside).unwrap();
        assert_eq!(root.store.load().unwrap().items, []);
        assert_eq!(text(&root.folder.path().join("trash/a.md")), "우유\r\n");

        let restored = root.store.restore(&trashed).unwrap();
        assert_eq!(text(&path), "우유\r\n");
        assert_eq!(restored.updated_at(), t0());
        assert_eq!(fs::metadata(&path).unwrap().permissions(), permissions);
        assert_eq!(restored.revision(), memo.revision());
    }

    #[test]
    fn a_memo_that_changed_or_disappeared_is_not_trashed() {
        let root = Root::new();
        let memo = root.store.create("mine", t0()).unwrap();
        let trash = || root.store.trash(&memo, |_| panic!("must not be trashed"));

        fs::write(memo.path(), "theirs").unwrap();
        assert_eq!(trash().unwrap_err().code, StorageErrorCode::Conflict);
        assert_eq!(text(memo.path()), "theirs");

        fs::remove_file(memo.path()).unwrap();
        assert_eq!(trash().unwrap_err().code, StorageErrorCode::Conflict);
    }

    #[test]
    fn a_restore_never_replaces_a_file() {
        let root = Root::new();
        let memo = root.store.create("mine", t0()).unwrap();
        let trashed = root.store.trash(&memo, move_aside).unwrap();
        fs::write(memo.path(), "theirs").unwrap();

        let error = root.store.restore(&trashed).unwrap_err();

        assert_eq!(error.code, StorageErrorCode::Conflict);
        assert_eq!(text(memo.path()), "theirs");
    }

    #[test]
    fn a_memo_of_another_store_is_not_saved_or_trashed() {
        let (mine, other) = (Root::new(), Root::new());
        let memo = other.store.create("theirs", t0()).unwrap();
        let before = text(memo.path());

        let error = mine.store.save(&memo, t0()).unwrap_err();

        assert_eq!(error.code, StorageErrorCode::OutsideRoot);
        let error = mine.store.trash(&memo, move_aside).unwrap_err();
        assert_eq!(error.code, StorageErrorCode::OutsideRoot);
        assert_eq!(text(memo.path()), before);
    }

    #[cfg(unix)]
    #[test]
    fn symbolic_links_are_not_followed_out_of_the_root() {
        use std::os::unix::fs::symlink;

        let outside = tempfile::tempdir().unwrap();
        let secret = outside.path().join("secret.md");
        fs::write(&secret, "secret").unwrap();

        // A file that is a link, at load time and after it.
        let root = Root::new();
        let memo = root.store.create("mine", t0()).unwrap();
        fs::remove_file(memo.path()).unwrap();
        symlink(&secret, memo.path()).unwrap();
        let loaded = root.store.load().unwrap();
        assert_eq!(loaded.items, []);
        assert_eq!(loaded.failures[0].error.code, StorageErrorCode::OutsideRoot);
        let error = root.store.save(&memo, t0()).unwrap_err();
        assert_eq!(error.code, StorageErrorCode::OutsideRoot);
        let error = root.store.trash(&memo, move_aside).unwrap_err();
        assert_eq!(error.code, StorageErrorCode::OutsideRoot);

        // A memos folder that is a link.
        let folder = tempfile::tempdir().unwrap();
        symlink(outside.path(), folder.path().join("memos")).unwrap();
        let store = MemoStore::new(folder.path());
        let loading = store.load().unwrap_err();
        assert_eq!(loading.code, StorageErrorCode::OutsideRoot);
        let creating = store.create("new", t0()).unwrap_err();
        assert_eq!(creating.code, StorageErrorCode::OutsideRoot);

        assert_eq!(text(&secret), "secret");
        assert_eq!(fs::read_dir(outside.path()).unwrap().count(), 1);
    }

    /// The fixture is what the Swift `MemoStore` wrote for these values.
    #[test]
    fn a_file_written_by_the_swift_app_reads_back_identically() {
        let fixture = include_str!("../tests/fixtures/swift-memo.md");
        let root = Root::new();
        let file = root.write("2026-03-10-F95A2652.md", fixture);

        let memo = root.only_memo();

        assert_eq!(memo.id(), "F95A2652-655E-427F-A72C-9D7AEC66D4B2");
        assert_eq!(memo.created_at(), at("2026-03-10T00:00:00.123Z"));
        assert_eq!(memo.updated_at(), at("2026-03-10T00:01:01Z"));
        assert_eq!(
            memo.title.as_deref(),
            Some("제목: \"x\" #1 a/b \\ \t\u{1}\u{1f}\u{7f}\u{2028}é")
        );
        assert_eq!(memo.category.as_deref(), Some("업무"));
        assert_eq!(memo.summary.as_deref(), Some("one\ntwo\r\u{8}\u{c}"));
        assert!(memo.excluded_from_ai);
        assert_eq!(
            memo.body,
            "# 회의 메모\n\n- a/b \"q\" \\ end\nlast line without newline"
        );
        root.store.save(&memo, memo.updated_at()).unwrap();
        assert_eq!(text(&file), fixture);

        // Writing every value again produces the same bytes as Swift did.
        let mut rewritten = memo.clone();
        rewritten.frontmatter = Frontmatter::default();
        assert_eq!(String::from_utf8(rewritten.serialize()).unwrap(), fixture);
    }
}
