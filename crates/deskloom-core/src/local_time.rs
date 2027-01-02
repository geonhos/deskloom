//! Days and times as a text gives them, without a time zone of their own.

use std::fmt;

use chrono::{Datelike, NaiveTime};

use crate::todo::Day;

/// A day at some place, with its local time if that is known.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub struct LocalTime {
    pub day: Day,
    pub time: Option<NaiveTime>,
}

impl LocalTime {
    /// Reads `YYYY-MM-DD` or `YYYY-MM-DDTHH:MM`, and leaves out a time that is not valid.
    pub(crate) fn parse(text: &str) -> Option<Self> {
        let text = text.trim();
        let (day, time) = match text.split_once('T') {
            Some((day, time)) => (day, NaiveTime::parse_from_str(time, "%H:%M").ok()),
            None => (text, None),
        };
        let day = Day::parse(day)?;
        Some(Self { day, time })
    }
}

/// What [`LocalTime::parse`] reads.
impl fmt::Display for LocalTime {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.day.fmt(f)?;
        match self.time {
            Some(time) => write!(f, "T{}", time.format("%H:%M")),
            None => Ok(()),
        }
    }
}

/// The title of a todo for something at a certain time. A todo has only a day, so the title tells the
/// time, and the days if there are several.
pub fn todo_title(title: &str, start: LocalTime, end: Option<LocalTime>) -> String {
    let clock = |at: LocalTime| at.time.map(|time| time.format("%H:%M").to_string());
    let full = |at: LocalTime| {
        let day = format!("{}월 {}일", at.day.0.month(), at.day.0.day());
        match clock(at) {
            Some(time) => format!("{day} {time}"),
            None => day,
        }
    };
    let when = match end {
        Some(end) if end.day != start.day => Some(format!("{}~{}", full(start), full(end))),
        _ => match (clock(start), end.and_then(clock)) {
            (Some(start), Some(end)) if start != end => Some(format!("{start}~{end}")),
            (Some(start), _) => Some(start),
            (None, Some(end)) => Some(format!("~{end}")),
            (None, None) => None,
        },
    };
    match when {
        Some(when) => format!("{} ({when})", title.trim()),
        None => title.trim().to_owned(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_title_of_a_todo_tells_what_its_day_does_not() {
        for (start, end, expected) in [
            ("2026-04-01", None, "치과"),
            ("2026-04-01", Some("2026-04-01"), "치과"),
            ("2026-04-01T15:00", None, "치과 (15:00)"),
            ("2026-04-01T15:00", Some("2026-04-01"), "치과 (15:00)"),
            ("2026-04-01T15:00", Some("2026-04-01T15:00"), "치과 (15:00)"),
            (
                "2026-04-01T15:00",
                Some("2026-04-01T16:30"),
                "치과 (15:00~16:30)",
            ),
            ("2026-04-01", Some("2026-04-01T18:00"), "치과 (~18:00)"),
            ("2026-04-01", Some("2026-05-03"), "치과 (4월 1일~5월 3일)"),
            (
                "2026-04-01T10:00",
                Some("2026-04-03T18:00"),
                "치과 (4월 1일 10:00~4월 3일 18:00)",
            ),
        ] {
            let at = |text| LocalTime::parse(text).unwrap();
            let title = todo_title(" 치과 ", at(start), end.map(at));
            assert_eq!(title, expected, "{start} {end:?}");
        }
    }
}
