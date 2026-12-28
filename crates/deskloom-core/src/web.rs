//! Text, addresses and sources that come from a web search of an AI.

use serde_json::Value;
use url::{Host, Url};

use crate::ai::text;

const MAX_TITLE: usize = 200;
const MAX_URL: usize = 2_000;

/// A page that the search returned.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WebSource {
    /// `http` or `https`, with a host name, without credentials and in ASCII.
    pub url: String,
    /// The name of the host if the page has no title.
    pub title: String,
    /// Whether the AI takes it for a page of the body that is responsible for what it states. Nothing
    /// checks that.
    pub is_official: bool,
}

impl WebSource {
    /// `None` if the address is not one of `pages`, which are those that the search returned.
    pub(crate) fn new(
        pages: &[Url],
        url: &Value,
        title: &Value,
        is_official: &Value,
    ) -> Option<Self> {
        let key = page_key(&Url::parse(url.as_str()?).ok()?);
        let page = pages.iter().find(|page| page_key(page) == key)?;
        Some(Self {
            url: page.to_string(),
            title: plain(title, MAX_TITLE).or_else(|| page.host_str().map(str::to_owned))?,
            is_official: is_official == true,
        })
    }
}

/// Those that can be shown as a source.
pub(crate) fn web_pages(addresses: &[String]) -> Vec<Url> {
    addresses.iter().filter_map(|page| web_page(page)).collect()
}

/// Like [`text`], and without characters that are invisible or turn the direction of the text,
/// because they can make it look like another one.
pub(crate) fn plain(value: &Value, limit: usize) -> Option<String> {
    let is_hidden = |c| {
        matches!(c, '\u{ad}' | '\u{61c}' | '\u{200b}'..='\u{200f}' | '\u{202a}'..='\u{202e}'
            | '\u{2060}'..='\u{206f}' | '\u{feff}' | '\u{e0000}'..='\u{e007f}')
    };
    text(&value.as_str()?.replace(is_hidden, "").into(), limit)
}

/// The address of a page that can be shown as a source. Its host is a name with a dot, and not
/// the number or the short name of a machine.
pub fn web_page(address: &str) -> Option<Url> {
    let url = Url::parse(address).ok()?;
    let is_web = matches!(url.scheme(), "http" | "https");
    let is_public =
        matches!(url.host(), Some(Host::Domain(name)) if name.trim_end_matches('.').contains('.'));
    let has_credentials = !url.username().is_empty() || url.password().is_some();
    (is_web && is_public && !has_credentials && url.as_str().len() <= MAX_URL).then_some(url)
}

/// Whether two addresses are spellings of the same one. Another app can have changed the spelling.
pub fn is_same_page(one: &str, other: &str) -> bool {
    let key = |address| Url::parse(address).ok().map(|url| page_key(&url));
    key(one).is_some_and(|one| key(other) == Some(one))
}

/// The same for two spellings of one address. Leaves out the scheme, a part of the page and a slash
/// at the end of the path. `Url` has done the case of the host, its default port and its Punycode.
fn page_key(url: &Url) -> String {
    let port = url.port().map(|port| format!(":{port}"));
    let query = url.query().map(|query| format!("?{}", same_escapes(query)));
    [
        url.host_str().unwrap_or_default(),
        &port.unwrap_or_default(),
        same_escapes(url.path()).trim_end_matches('/'),
        &query.unwrap_or_default(),
    ]
    .concat()
}

/// Escapes exactly what must be, in upper case. An escaped delimiter stays one, because it has
/// another meaning than a plain one.
fn same_escapes(part: &str) -> String {
    let escaped = |byte: u8| match byte {
        b'-' | b'.' | b'_' | b'~' => char::from(byte).to_string(),
        byte if byte.is_ascii_alphanumeric() => char::from(byte).to_string(),
        _ => format!("%{byte:02X}"),
    };
    let mut result = String::new();
    let mut rest = part.as_bytes();
    while let [byte, after @ ..] = rest {
        rest = after;
        let is_escape = |code: &&[u8]| *byte == b'%' && code.iter().all(u8::is_ascii_hexdigit);
        let code = after.get(..2).filter(is_escape);
        let code = code.and_then(|code| std::str::from_utf8(code).ok());
        match code.and_then(|code| u8::from_str_radix(code, 16).ok()) {
            Some(code) => {
                result += &escaped(code);
                rest = &after[2..];
            }
            None if b"!$&'()*+,/:;=?@[]%".contains(byte) => result.push(char::from(*byte)),
            None => result += &escaped(*byte),
        }
    }
    result
}
