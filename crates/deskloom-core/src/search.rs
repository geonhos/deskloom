//! Search over memos, todos and goals. It reads the files on each call and keeps nothing.
//!
//! A query matches when each of its words is in the item, whatever the case or Unicode form.

use std::cmp::Reverse;
use std::collections::HashMap;

use chrono::{DateTime, Utc};
use serde::Serialize;
use unicode_normalization::UnicodeNormalization;

use crate::goal::{Goal, GoalStore};
use crate::memo::{Memo, MemoStore};
use crate::todo::TodoStore;

/// How many hits of one kind are returned.
const LIMIT: usize = 50;
/// Characters of a snippet, and how many of them come before the match.
const SNIPPET: usize = 100;
const LEAD: usize = 20;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Group<T> {
    /// The first [`LIMIT`] matches.
    pub hits: Vec<T>,
    /// How many items match.
    pub total: usize,
    /// How many files of this kind could not be read.
    pub unreadable: usize,
    /// The source could not be read at all.
    pub failed: bool,
}

impl<T> Default for Group<T> {
    fn default() -> Self {
        Self {
            hits: Vec::new(),
            total: 0,
            unreadable: 0,
            failed: false,
        }
    }
}

impl<T> Group<T> {
    fn new(mut hits: Vec<T>, unreadable: usize) -> Self {
        let total = hits.len();
        hits.truncate(LIMIT);
        Self {
            hits,
            total,
            unreadable,
            failed: false,
        }
    }

    fn failed() -> Self {
        Self {
            failed: true,
            ..Self::default()
        }
    }
}

#[derive(Debug, Default, Serialize)]
pub struct FileResults {
    /// Newest first.
    pub memos: Group<MemoHit>,
    /// Open ones by due day, then done ones, the last completed first.
    pub todos: Group<TodoHit>,
    /// The one that ends last first.
    pub goals: Group<GoalHit>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoHit {
    pub id: String,
    pub revision: String,
    /// Other files have the same id.
    pub duplicate_id: bool,
    /// The title, or else the first line without the mark of a heading. Empty for an empty memo.
    pub title: String,
    /// The part of the body or summary that matches, or the start of the body.
    pub snippet: String,
    pub category: Option<String>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Serialize)]
pub struct TodoHit {
    pub id: String,
    pub title: String,
    /// `YYYY-MM-DD`
    pub due: Option<String>,
    pub done: bool,
}

#[derive(Debug, Serialize)]
pub struct GoalHit {
    pub id: String,
    pub title: String,
    /// `YYYY-MM-DD`
    pub end: String,
    /// The first task that matches, if the title alone does not.
    pub task: Option<String>,
}

/// The words of a query, in the form that texts are compared in.
struct Words(Vec<String>);

impl Words {
    fn new(query: &str) -> Self {
        Self(fold(query).split_whitespace().map(str::to_owned).collect())
    }

    fn any_in(&self, text: &str) -> bool {
        let text = fold(text);
        self.0.iter().any(|word| text.contains(word.as_str()))
    }

    fn all_in(&self, texts: &[&str]) -> bool {
        let texts: Vec<_> = texts.iter().map(|text| fold(text)).collect();
        let has = |word: &String| texts.iter().any(|text| text.contains(word.as_str()));
        self.0.iter().all(has)
    }
}

fn fold(text: &str) -> String {
    let lower = text.nfc().flat_map(char::to_lowercase);
    // The Greek sigma has another form at the end of a word.
    lower.map(|c| if c == 'ς' { 'σ' } else { c }).collect()
}

/// The text as it is shown: composed, on one line.
fn line(text: &str) -> String {
    let composed: String = text.nfc().collect();
    composed.split_whitespace().collect::<Vec<_>>().join(" ")
}

pub fn search_files(
    query: &str,
    memos: &MemoStore,
    todos: &TodoStore,
    goals: &GoalStore,
) -> FileResults {
    let words = Words::new(query);
    if words.0.is_empty() {
        return FileResults::default();
    }
    FileResults {
        memos: search_memos(&words, memos),
        todos: search_todos(&words, todos),
        goals: search_goals(&words, goals),
    }
}

fn search_memos(words: &Words, store: &MemoStore) -> Group<MemoHit> {
    let Ok(loaded) = store.load() else {
        return Group::failed();
    };
    let mut ids = HashMap::new();
    for memo in &loaded.items {
        *ids.entry(memo.id()).or_insert(0) += 1;
    }
    let mut found: Vec<&Memo> = loaded
        .items
        .iter()
        .filter(|memo| {
            words.all_in(&[
                memo.title.as_deref().unwrap_or_default(),
                &memo.body,
                memo.category.as_deref().unwrap_or_default(),
                memo.summary.as_deref().unwrap_or_default(),
            ])
        })
        .collect();
    found.sort_by_key(|memo| Reverse(memo.updated_at()));
    let total = found.len();
    // Only for the hits that are returned.
    let hits = found.into_iter().take(LIMIT).map(|memo| {
        let title = line(memo.shown_title().unwrap_or_default());
        let body = line(&memo.body);
        let snippet = excerpt(words, &body)
            .or_else(|| excerpt(words, &line(memo.summary.as_deref()?)))
            .unwrap_or_else(|| cut(&body, 0));
        MemoHit {
            id: memo.id().to_owned(),
            revision: memo.revision(),
            duplicate_id: ids[memo.id()] > 1,
            snippet: if snippet == title {
                String::new()
            } else {
                snippet
            },
            title,
            category: memo.category.clone(),
            updated_at: memo.updated_at(),
        }
    });
    Group {
        hits: hits.collect(),
        total,
        unreadable: loaded.failures.len(),
        failed: false,
    }
}

/// The part of `text` around the first word that is in it.
fn excerpt(words: &Words, text: &str) -> Option<String> {
    let folded = fold(text);
    let at = words.0.iter().filter_map(|word| folded.find(word)).min()?;
    // Lowercasing can change the length, so count characters of `text` up to the match.
    let mut length = 0;
    let before = text.chars().take_while(|c| {
        length += c.to_lowercase().map(char::len_utf8).sum::<usize>();
        length <= at
    });
    Some(cut(text, before.count().saturating_sub(LEAD)))
}

/// [`SNIPPET`] characters from the `start`th, with marks where text is left out.
fn cut(text: &str, start: usize) -> String {
    let mut rest = text.chars().skip(start);
    let part: String = rest.by_ref().take(SNIPPET).collect();
    let head = if start > 0 { "…" } else { "" };
    let tail = if rest.next().is_some() { "…" } else { "" };
    format!("{head}{part}{tail}")
}

fn search_todos(words: &Words, store: &TodoStore) -> Group<TodoHit> {
    let Ok(loaded) = store.load() else {
        return Group::failed();
    };
    let mut found = loaded.items;
    found.retain(|todo| words.all_in(&[&todo.title]));
    found.sort_by_key(|todo| {
        let done = todo.completed_at;
        let due = (todo.due.is_none(), todo.due);
        (done.is_some(), Reverse(done), due, todo.created_at())
    });
    let hits = found.into_iter().map(|todo| TodoHit {
        id: todo.id().to_string(),
        title: line(&todo.title),
        due: todo.due.map(|due| due.to_string()),
        done: todo.completed_at.is_some(),
    });
    Group::new(hits.collect(), loaded.failures.len())
}

/// A goal is found by its title and its tasks.
fn search_goals(words: &Words, store: &GoalStore) -> Group<GoalHit> {
    let Ok(loaded) = store.load() else {
        return Group::failed();
    };
    let title = |goal: &Goal| goal.details().title.clone();
    let mut found = loaded.items;
    found.retain(|goal| {
        let title = title(goal);
        let tasks = goal.tasks().iter().map(|task| task.title());
        let texts: Vec<_> = tasks.chain([title.as_str()]).collect();
        words.all_in(&texts)
    });
    found.sort_by_key(|goal| Reverse(goal.details().end));
    let hits = found.into_iter().map(|goal| {
        let title = title(&goal);
        let mut tasks = goal.tasks().iter().map(|task| task.title());
        let task = match words.all_in(&[&title]) {
            true => None,
            false => tasks.find(|task| words.any_in(task)).map(line),
        };
        GoalHit {
            id: goal.id().to_string(),
            title: line(&title),
            end: goal.details().end.to_string(),
            task,
        }
    });
    Group::new(hits.collect(), loaded.failures.len())
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::Path;

    use super::*;
    use crate::goal::{GoalDetails, NewTask};
    use crate::todo::Day;

    fn at(text: &str) -> DateTime<Utc> {
        text.parse().unwrap()
    }

    fn write_memo(root: &Path, name: &str, text: &str) {
        fs::create_dir_all(root.join("memos")).unwrap();
        fs::write(root.join("memos").join(name), text).unwrap();
    }

    fn files(root: &Path, query: &str) -> FileResults {
        search_files(
            query,
            &MemoStore::new(root),
            &TodoStore::new(root),
            &GoalStore::new(root),
        )
    }

    fn memo_ids(root: &Path, query: &str) -> Vec<String> {
        let hits = files(root, query).memos.hits;
        hits.into_iter().map(|hit| hit.id).collect()
    }

    #[test]
    fn every_word_must_be_in_the_title_body_category_or_summary() {
        let root = tempfile::tempdir().unwrap();
        write_memo(
            root.path(),
            "a.md",
            "---\nid: a\ntitle: Dentist\ncategory: 건강\nsummary: 보험 서류\n---\n강남역 근처",
        );
        for query in [
            "dentist",
            "건강",
            "서류",
            "강남",
            "DENT 강남 보험 건강",
            "  ",
        ] {
            let expected: &[&str] = if query.trim().is_empty() { &[] } else { &["a"] };
            assert_eq!(memo_ids(root.path(), query), expected, "{query:?}");
        }
        assert!(memo_ids(root.path(), "강남 우유").is_empty());
    }

    #[test]
    fn korean_is_found_whether_it_or_the_query_is_decomposed() {
        // "치과" as one code point for each syllable, and as separate letters.
        let composed = "\u{ce58}\u{acfc}";
        let decomposed = "\u{110e}\u{1175}\u{1100}\u{116a}";
        for (stored, query) in [(decomposed, composed), (composed, decomposed)] {
            let root = tempfile::tempdir().unwrap();
            write_memo(root.path(), "a.md", &format!("{stored} 예약"));
            TodoStore::new(root.path())
                .add(stored, None, None, at("2026-03-01T00:00:00Z"))
                .unwrap();

            let results = files(root.path(), query);

            assert_eq!(results.memos.total, 1, "{query:?}");
            assert_eq!(results.memos.hits[0].title, "\u{ce58}\u{acfc} 예약");
            assert_eq!(results.todos.total, 1, "{query:?}");
        }
    }

    #[test]
    fn the_snippet_shows_the_match_deep_in_a_body() {
        let root = tempfile::tempdir().unwrap();
        let body = format!(
            "## 제목 줄\n\n{}İ 여기 Needle 있음 {}",
            "가".repeat(200),
            "나".repeat(200)
        );
        write_memo(root.path(), "a.md", &body);

        let hit = &files(root.path(), "needle").memos.hits[0];

        assert_eq!(hit.title, "제목 줄");
        let expected = format!(
            "…{}İ 여기 Needle 있음 {}…",
            "가".repeat(15),
            "나".repeat(70)
        );
        assert_eq!(hit.snippet, expected);
    }

    #[test]
    fn a_goal_is_found_by_its_title_and_its_tasks() {
        let root = tempfile::tempdir().unwrap();
        let store = GoalStore::new(root.path());
        let goal = |title: &str, end: &str| GoalDetails {
            title: title.into(),
            end: Day(end.parse().unwrap()),
        };
        let task = NewTask {
            week: Day("2026-03-09".parse().unwrap()),
            title: "기출 풀기".into(),
        };
        let now = at("2026-03-10T00:00:00Z");
        store
            .create(&goal("정보처리기사 합격", "2026-03-29"), &[task], now)
            .unwrap();
        store
            .create(&goal("기사 책 쓰기", "2026-04-05"), &[], now)
            .unwrap();
        let found = |query: &str| {
            let hits = files(root.path(), query).goals.hits;
            let hits = hits.into_iter().map(|hit| (hit.title, hit.task));
            hits.collect::<Vec<_>>()
        };
        let exam = |task: Option<&str>| ("정보처리기사 합격".into(), task.map(str::to_owned));

        assert_eq!(found("기사"), [("기사 책 쓰기".into(), None), exam(None)]);
        assert_eq!(found("합격 기출"), [exam(Some("기출 풀기"))]);
        assert_eq!(found("토익"), []);
    }

    #[test]
    fn a_match_in_the_summary_only_shows_the_summary() {
        let root = tempfile::tempdir().unwrap();
        write_memo(
            root.path(),
            "a.md",
            "---\nsummary: 우유 사기\n---\n제목\n본문",
        );

        assert_eq!(
            files(root.path(), "우유").memos.hits[0].snippet,
            "우유 사기"
        );
    }

    #[test]
    fn done_todos_are_found_after_open_ones() {
        let root = tempfile::tempdir().unwrap();
        let store = TodoStore::new(root.path());
        let now = at("2026-03-01T00:00:00Z");
        let done = store.add("우유 사기", None, None, now).unwrap();
        store.complete(done.id(), now).unwrap();
        store.add("우유 버리기", None, None, now).unwrap();
        store.add("빵", None, None, now).unwrap();

        let hits = files(root.path(), "우유").todos.hits;

        let found: Vec<_> = hits.iter().map(|h| (h.title.as_str(), h.done)).collect();
        assert_eq!(found, [("우유 버리기", false), ("우유 사기", true)]);
    }

    #[test]
    fn only_the_first_hits_are_returned_with_the_count_of_all() {
        let root = tempfile::tempdir().unwrap();
        for number in 0..51 {
            write_memo(root.path(), &format!("{number}.md"), "우유");
        }

        let memos = files(root.path(), "우유").memos;

        assert_eq!((memos.hits.len(), memos.total), (50, 51));
    }

    #[test]
    fn what_cannot_be_read_is_reported_and_the_rest_is_searched() {
        let root = tempfile::tempdir().unwrap();
        write_memo(root.path(), "a.md", "우유");
        fs::write(root.path().join("memos/b.md"), [0xff]).unwrap();
        // A file where the folder should be.
        fs::write(root.path().join("todos"), "").unwrap();

        let results = files(root.path(), "우유");

        assert_eq!((results.memos.total, results.memos.unreadable), (1, 1));
        assert!(!results.memos.failed);
        assert!(results.todos.failed);
    }
}
