//! The `---` block at the top of a memo. It keeps every line as written and rewrites only the
//! entries whose value changes, so other editors' keys survive. This reads single values only; it
//! is not a YAML parser.

#[derive(Debug, Clone, PartialEq, Eq)]
struct Entry {
    key: Option<String>,
    lines: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Frontmatter {
    entries: Vec<Entry>,
    newline: &'static str,
}

impl Default for Frontmatter {
    fn default() -> Self {
        Self {
            entries: Vec::new(),
            newline: "\n",
        }
    }
}

impl Frontmatter {
    /// Splits a file into frontmatter and body. A file without frontmatter is all body.
    pub(crate) fn split(text: &str) -> (Self, &str) {
        Self::parse(text).unwrap_or_else(|| (Self::default(), text))
    }

    fn parse(text: &str) -> Option<(Self, &str)> {
        let mut lines = text.split('\n');
        let opening = lines.next()?;
        if opening.trim() != "---" {
            return None;
        }
        let mut end = opening.len();
        let mut block = Vec::new();
        let mut closed = false;
        for line in lines {
            end += 1 + line.len();
            if matches!(line.trim_matches(is_newline), "---" | "...") {
                closed = true;
                break;
            }
            block.push(line);
        }
        if !closed {
            return None;
        }
        // Two thematic breaks around prose are not frontmatter.
        let first = block
            .iter()
            .find(|line| !line.trim().is_empty() && !line.starts_with('#'))?;
        key_of(first)?;

        let mut entries: Vec<Entry> = Vec::new();
        let mut blanks = Vec::new();
        for line in block {
            if line.trim().is_empty() {
                blanks.push(line.to_owned());
                continue;
            }
            match entries.last_mut() {
                Some(last) if line.starts_with([' ', '\t', '-', ']', '}']) => {
                    last.lines.append(&mut blanks);
                    last.lines.push(line.to_owned());
                }
                _ => {
                    if !blanks.is_empty() {
                        entries.push(Entry {
                            key: None,
                            lines: std::mem::take(&mut blanks),
                        });
                    }
                    entries.push(Entry {
                        key: key_of(line).map(str::to_owned),
                        lines: vec![line.to_owned()],
                    });
                }
            }
        }
        if !blanks.is_empty() {
            entries.push(Entry {
                key: None,
                lines: blanks,
            });
        }
        let newline = if opening.ends_with('\r') {
            "\r\n"
        } else {
            "\n"
        };
        let body = text.get(end + 1..).unwrap_or("");
        Some((Self { entries, newline }, body))
    }

    pub(crate) fn render(&self, body: &str) -> String {
        let mut text = format!("---{}", self.newline);
        for line in self.entries.iter().flat_map(|entry| &entry.lines) {
            text.push_str(line.strip_suffix('\r').unwrap_or(line));
            text.push_str(self.newline);
        }
        text.push_str("---");
        text.push_str(self.newline);
        text.push_str(body);
        text
    }

    /// The value of `key`, or `None` when it is absent or empty.
    pub(crate) fn get(&self, key: &str) -> Option<String> {
        let entry = self
            .entries
            .iter()
            .rfind(|entry| entry.key.as_deref() == Some(key))?;
        let head = entry.lines[0]
            .split_once(':')
            .map_or("", |(_, value)| value);
        let head = head.trim();
        let rest = entry.lines[1..].iter().map(|line| line.trim());
        let value = if matches!(head, "|" | "|-" | "|+" | ">" | ">-" | ">+") {
            let separator = if head.starts_with('|') { "\n" } else { " " };
            rest.collect::<Vec<_>>().join(separator)
        } else {
            let joined = std::iter::once(head).chain(rest).collect::<Vec<_>>();
            unquote(trim_blanks(&joined.join(" ")))
        };
        (!value.is_empty()).then_some(value)
    }

    /// The values of a list, written as `[a, b]` or with each on a line of its own. A single value is
    /// a list too.
    pub(crate) fn list(&self, key: &str) -> Vec<String> {
        let mut entries = self.entries.iter();
        let Some(entry) = entries.rfind(|entry| entry.key.as_deref() == Some(key)) else {
            return Vec::new();
        };
        let below = entry.lines[1..].iter().filter_map(|line| {
            let item = line.trim().strip_prefix('-')?;
            item.starts_with([' ', '\t']).then(|| item.trim())
        });
        let mut items: Vec<_> = below.map(unquote).collect();
        if items.is_empty() {
            items = match self.get(key) {
                Some(value) => split_list(&value),
                None => Vec::new(),
            };
        }
        items.retain(|item| !item.is_empty());
        items
    }

    /// Writes the list with each value on a line of its own.
    pub(crate) fn add_to_list(&mut self, key: &str, value: &str) {
        let mut values = self.list(key);
        values.push(value.to_owned());
        let matches = |entry: &Entry| entry.key.as_deref() == Some(key);
        let end = self.entries.len();
        let position = self.entries.iter().position(matches).unwrap_or(end);
        self.entries.retain(|entry| !matches(entry));
        let items = values.iter().map(|value| format!("  - {}", quote(value)));
        let lines = std::iter::once(format!("{key}:")).chain(items).collect();
        let key = Some(key.to_owned());
        self.entries.insert(position, Entry { key, lines });
    }

    pub(crate) fn set(&mut self, key: &str, value: Option<&str>) {
        if value == self.get(key).as_deref() {
            return;
        }
        let matches = |entry: &Entry| entry.key.as_deref() == Some(key);
        let position = self
            .entries
            .iter()
            .position(matches)
            .unwrap_or(self.entries.len());
        self.entries.retain(|entry| !matches(entry));
        if let Some(value) = value {
            let line = format!("{key}: {}", quote(value));
            self.entries.insert(
                position,
                Entry {
                    key: Some(key.to_owned()),
                    lines: vec![line],
                },
            );
        }
    }
}

fn is_newline(c: char) -> bool {
    matches!(c, '\n'..='\r' | '\u{85}' | '\u{2028}' | '\u{2029}')
}

fn trim_blanks(text: &str) -> &str {
    text.trim_matches(|c: char| c.is_whitespace() && !is_newline(c))
}

fn key_of(line: &str) -> Option<&str> {
    let first = line.chars().next()?;
    if first.is_whitespace() || ":#-[]{}".contains(first) {
        return None;
    }
    let (key, value) = line.split_once(':')?;
    let separated = value.chars().next().is_none_or(char::is_whitespace);
    separated.then(|| trim_blanks(key))
}

/// The values of `[a, "b, c"]`, or the whole text if it is no such list.
fn split_list(text: &str) -> Vec<String> {
    let inner = text
        .strip_prefix('[')
        .and_then(|text| text.strip_suffix(']'));
    let Some(inner) = inner else {
        return vec![text.to_owned()];
    };
    let (mut items, mut item, mut mark) = (Vec::new(), String::new(), None);
    for c in inner.chars() {
        match mark {
            None if c == ',' => items.push(std::mem::take(&mut item)),
            _ => {
                if mark == Some(c) {
                    mark = None;
                } else if mark.is_none() && "\"'".contains(c) && item.trim().is_empty() {
                    mark = Some(c);
                }
                item.push(c);
            }
        }
    }
    items.push(item);
    items.iter().map(|item| unquote(item.trim())).collect()
}

/// A JSON string is also a valid YAML double-quoted string.
fn quote(value: &str) -> String {
    serde_json::Value::from(value).to_string()
}

fn unquote(value: &str) -> String {
    if value.starts_with('"') {
        if let Ok(decoded) = serde_json::from_str(value) {
            return decoded;
        }
    }
    if let Some(inner) = value.strip_prefix('\'').and_then(|v| v.strip_suffix('\'')) {
        return inner.replace("''", "'");
    }
    let mut previous = None;
    for (index, c) in value.char_indices() {
        if c == '#' && previous.is_none_or(|(_, p): (usize, char)| p.is_whitespace()) {
            return value[..previous.map_or(0, |(i, _)| i)].to_owned();
        }
        previous = Some((index, c));
    }
    value.to_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_list_reads_in_every_way_that_it_is_written_and_keeps_its_values_when_one_is_added() {
        for written in [
            "aliases: [치과, \"a, b\"]",
            "aliases:\n  - 치과\n  - \"a, b\"",
            "aliases:\n- 치과\n- 'a, b'",
        ] {
            let text = format!("---\nid: x\n{written}\ntags: [q]\n---\nbody");
            let (mut matter, body) = Frontmatter::split(&text);
            assert_eq!(matter.list("aliases"), ["치과", "a, b"], "{written}");

            matter.add_to_list("aliases", "새: 것");
            let text = matter.render(body);
            let (again, _) = Frontmatter::split(&text);
            assert_eq!(again.list("aliases"), ["치과", "a, b", "새: 것"]);
            assert!(text.ends_with("tags: [q]\n---\nbody"), "{text}");
        }
        let (matter, _) = Frontmatter::split("---\naliases: 하나\n---\n");
        assert_eq!(matter.list("aliases"), ["하나"]);
        assert!(matter.list("none").is_empty());
    }
}
