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
