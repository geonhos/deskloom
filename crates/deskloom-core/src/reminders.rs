//! Apple's reminders on the today screen, where the user checks them off. They stay in Apple's store:
//! this keeps only which ones were completed here, and only while the app runs.

use std::sync::{Mutex, MutexGuard, PoisonError};

use chrono::{DateTime, FixedOffset, NaiveDate};
use serde::Serialize;

use crate::calendar::{AccessStatus, CalendarError, CalendarProvider, Due, ErrorCode, Reminder};

#[derive(Debug, PartialEq, Eq, Serialize)]
pub struct TodayList {
    /// Without full access there are no reminders. This never asks for it.
    pub access: AccessStatus,
    pub reminders: Vec<TodayReminder>,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
pub struct TodayReminder {
    #[serde(flatten)]
    pub reminder: Reminder,
    /// The due day in the time zone of the user.
    pub day: Option<NaiveDate>,
    /// Completed here today.
    pub done: bool,
    /// The due day has passed and the reminder is not done.
    pub overdue: bool,
    /// The due day is after today.
    pub later: bool,
}

impl TodayReminder {
    fn new(reminder: Reminder, done: bool, now: DateTime<FixedOffset>) -> Self {
        let today = now.date_naive();
        let day = reminder.due.as_ref().map(|due| match due {
            Due::Date { date } => *date,
            Due::DateTime { at, .. } => at.with_timezone(now.offset()).date_naive(),
        });
        Self {
            day,
            done,
            overdue: !done && day.is_some_and(|day| day < today),
            later: day.is_some_and(|day| day > today),
            reminder,
        }
    }
}

struct Done {
    /// As the user saw it before it was completed.
    reminder: Reminder,
    day: NaiveDate,
}

impl Done {
    /// Whether `open`, which is incomplete, shows that this is not done any more. The next occurrence
    /// of a recurring reminder does not, even if it has the same id.
    fn is_undone_by(&self, open: &Reminder) -> bool {
        open.id == self.reminder.id
            && (!self.reminder.is_recurring || open.due == self.reminder.due)
    }
}

/// Knows the reminders that were completed here, in that order. They stay in the list until the day
/// changes or the app closes, so that a wrong click can be taken back.
#[derive(Default)]
pub struct TodayReminders(Mutex<Vec<Done>>);

impl TodayReminders {
    /// Incomplete reminders by due day and time, with those of a day without a time first. Then those
    /// without a due date, by list and title. Then those completed here today.
    pub fn list(
        &self,
        provider: &dyn CalendarProvider,
        now: DateTime<FixedOffset>,
    ) -> Result<TodayList, CalendarError> {
        let access = provider.access()?.reminders;
        if access != AccessStatus::FullAccess {
            let reminders = Vec::new();
            return Ok(TodayList { access, reminders });
        }
        let mut open = provider.incomplete_reminders()?;
        let mut all_done = self.done();
        // A read that started before midnight must not drop what was completed after it.
        all_done.retain(|done| done.day >= now.date_naive());
        let done: Vec<_> = all_done
            .iter()
            // Kept, because a read can be older than the click.
            .filter(|done| !open.iter().any(|open| done.is_undone_by(open)))
            .map(|done| TodayReminder::new(done.reminder.clone(), true, now))
            .collect();
        drop(all_done);

        // The source gives no order, and rows must not jump at each read.
        open.sort_by(|a, b| (&a.list_name, &a.title, &a.id).cmp(&(&b.list_name, &b.title, &b.id)));
        let mut reminders: Vec<_> = open
            .into_iter()
            .map(|reminder| TodayReminder::new(reminder, false, now))
            .collect();
        reminders.sort_by_key(|item| {
            let time = match item.reminder.due {
                Some(Due::DateTime { at, .. }) => Some(at),
                _ => None,
            };
            (item.day.is_none(), item.day, time)
        });
        reminders.extend(done);
        Ok(TodayList { access, reminders })
    }

    /// Completes the reminder in Apple's store if it still is as `seen`.
    pub fn complete(
        &self,
        provider: &dyn CalendarProvider,
        seen: Reminder,
        now: DateTime<FixedOffset>,
    ) -> Result<(), CalendarError> {
        provider.set_reminder_completed(&seen, true)?;
        let mut done = self.done();
        done.retain(|done| !done.is_undone_by(&seen));
        let day = now.date_naive();
        done.push(Done {
            reminder: seen,
            day,
        });
        Ok(())
    }

    /// Makes a reminder incomplete again, but not a recurring one: that has its next occurrence
    /// already, and Apple takes the recurrence away from a completed one that becomes incomplete.
    pub fn uncomplete(
        &self,
        provider: &dyn CalendarProvider,
        seen: &Reminder,
    ) -> Result<(), CalendarError> {
        if seen.is_recurring {
            return Err(CalendarError::new(
                ErrorCode::InvalidInput,
                "completing a recurring reminder cannot be undone",
            ));
        }
        let result = provider.set_reminder_completed(seen, false);
        self.forget_after(&result, seen);
        result
    }

    /// Deletes the reminder from Apple's store if it still is as `seen`, and as `done` says.
    pub fn delete(
        &self,
        provider: &dyn CalendarProvider,
        seen: &Reminder,
        done: bool,
    ) -> Result<(), CalendarError> {
        let result = provider.delete_reminder(seen, done);
        // One that was completed here can be open again, and then it is deleted as such.
        if done || result.is_ok() {
            self.forget_after(&result, seen);
        }
        result
    }

    /// Takes a done reminder out of the list, unless the change failed and it still is done. After a
    /// conflict, that is not known any more.
    fn forget_after(&self, result: &Result<(), CalendarError>, seen: &Reminder) {
        if !matches!(result, Err(error) if error.code != ErrorCode::Conflict) {
            self.done().retain(|done| !done.is_undone_by(seen));
        }
    }

    fn done(&self) -> MutexGuard<'_, Vec<Done>> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

#[cfg(test)]
mod tests {
    use std::slice::from_ref;

    use super::*;
    use crate::calendar::Access;
    use crate::fake::FakeCalendar;

    const NOW: &str = "2026-03-10T12:00:00+09:00";

    fn at(text: &str) -> DateTime<FixedOffset> {
        text.parse().unwrap()
    }

    /// `due` is empty, a day or an instant. The title is also the id.
    fn reminder(title: &str, due: &str) -> Reminder {
        let due = match due {
            "" => None,
            due if due.contains('T') => Some(Due::DateTime {
                at: at(due).to_utc(),
                time_zone: None,
            }),
            due => Some(Due::Date {
                date: due.parse().unwrap(),
            }),
        };
        Reminder {
            id: title.into(),
            external_id: None,
            title: title.into(),
            list_name: "집".into(),
            due,
            is_recurring: false,
        }
    }

    fn calendar(reminders: &[Reminder]) -> FakeCalendar {
        let access = Access {
            events: AccessStatus::Denied,
            reminders: AccessStatus::FullAccess,
        };
        let calendar = FakeCalendar::new(access, vec![]);
        calendar.set_reminders(reminders.iter().map(|r| (r.clone(), false)).collect());
        calendar
    }

    /// Each title with whether it is done.
    fn listed(today: &TodayReminders, calendar: &FakeCalendar, now: &str) -> Vec<(String, bool)> {
        let list = today.list(calendar, at(now)).unwrap();
        let rows = list.reminders.into_iter();
        rows.map(|item| (item.reminder.title, item.done)).collect()
    }

    fn row(title: &str, done: bool) -> (String, bool) {
        (title.to_owned(), done)
    }

    #[test]
    fn reminders_are_ordered_by_local_due_day_and_time_with_undated_ones_last() {
        let calendar = calendar(&[
            reminder("undated b", ""),
            reminder("undated a", ""),
            reminder("tomorrow", "2026-03-11"),
            // Still 10 March in UTC.
            reminder("tomorrow early", "2026-03-11T00:30:00+09:00"),
            reminder("tonight", "2026-03-10T23:30:00+09:00"),
            reminder("this morning", "2026-03-10T08:00:00+09:00"),
            reminder("today", "2026-03-10"),
            reminder("yesterday late", "2026-03-09T23:59:00+09:00"),
            reminder("yesterday", "2026-03-09"),
        ]);

        let list = TodayReminders::default().list(&calendar, at(NOW)).unwrap();

        let rows: Vec<_> = list
            .reminders
            .iter()
            .map(|item| (item.reminder.title.as_str(), item.overdue, item.later))
            .collect();
        assert_eq!(
            rows,
            [
                ("yesterday", true, false),
                ("yesterday late", true, false),
                ("today", false, false),
                ("this morning", false, false),
                ("tonight", false, false),
                ("tomorrow", false, true),
                ("tomorrow early", false, true),
                ("undated a", false, false),
                ("undated b", false, false),
            ]
        );
        assert_eq!(list.reminders[6].day, "2026-03-11".parse().ok());
    }

    #[test]
    fn a_completed_reminder_stays_as_done_until_the_day_changes() {
        let milk = reminder("milk", "2026-03-09");
        let calendar = calendar(&[milk.clone(), reminder("call", "")]);
        let today = TodayReminders::default();

        today.complete(&calendar, milk, at(NOW)).unwrap();

        let rows = [row("call", false), row("milk", true)];
        assert_eq!(listed(&today, &calendar, NOW), rows);
        assert_eq!(listed(&today, &calendar, "2026-03-10T23:59:59+09:00"), rows);
        assert_eq!(
            listed(&today, &calendar, "2026-03-11T00:00:00+09:00"),
            [row("call", false)]
        );
    }

    #[test]
    fn a_read_from_before_midnight_keeps_what_was_completed_after_it() {
        let milk = reminder("milk", "");
        let calendar = calendar(from_ref(&milk));
        let today = TodayReminders::default();
        let after = "2026-03-11T00:00:01+09:00";
        today.complete(&calendar, milk, at(after)).unwrap();

        listed(&today, &calendar, "2026-03-10T23:59:59+09:00");

        assert_eq!(listed(&today, &calendar, after), [row("milk", true)]);
    }

    #[test]
    fn a_reminder_completed_twice_is_listed_once() {
        let milk = reminder("milk", "");
        let calendar = calendar(from_ref(&milk));
        let today = TodayReminders::default();
        today.complete(&calendar, milk.clone(), at(NOW)).unwrap();
        // Made incomplete in another app, with no read in between.
        calendar.set_reminders(vec![(milk.clone(), false)]);

        today.complete(&calendar, milk, at(NOW)).unwrap();

        assert_eq!(listed(&today, &calendar, NOW), [row("milk", true)]);
    }

    #[test]
    fn a_done_reminder_can_be_made_incomplete_again() {
        let milk = reminder("milk", "");
        let calendar = calendar(from_ref(&milk));
        let today = TodayReminders::default();
        today.complete(&calendar, milk.clone(), at(NOW)).unwrap();

        today.uncomplete(&calendar, &milk).unwrap();

        assert_eq!(listed(&today, &calendar, NOW), [row("milk", false)]);
    }

    #[test]
    fn a_reminder_that_changed_is_not_completed() {
        let milk = reminder("milk", "");
        for now_stored in [
            vec![],
            vec![(reminder("milk", "2026-03-10"), false)],
            vec![(milk.clone(), true)],
        ] {
            let calendar = calendar(&[]);
            calendar.set_reminders(now_stored);
            let today = TodayReminders::default();
            let before = listed(&today, &calendar, NOW);

            let error = today
                .complete(&calendar, milk.clone(), at(NOW))
                .unwrap_err();

            assert_eq!(error.code, ErrorCode::Conflict);
            assert_eq!(listed(&today, &calendar, NOW), before);
        }
    }

    #[test]
    fn a_done_reminder_that_is_incomplete_again_elsewhere_is_listed_once() {
        let milk = reminder("milk", "");
        let calendar = calendar(from_ref(&milk));
        let today = TodayReminders::default();
        today.complete(&calendar, milk.clone(), at(NOW)).unwrap();

        // Also with another due date.
        let changed = reminder("milk", "2026-03-10");
        calendar.set_reminders(vec![(changed, false)]);
        assert_eq!(listed(&today, &calendar, NOW), [row("milk", false)]);
    }

    #[test]
    fn a_done_reminder_that_is_gone_leaves_the_list_when_it_cannot_be_unchecked() {
        let milk = reminder("milk", "");
        let calendar = calendar(from_ref(&milk));
        let today = TodayReminders::default();
        today.complete(&calendar, milk.clone(), at(NOW)).unwrap();
        calendar.set_reminders(vec![]);

        let error = today.uncomplete(&calendar, &milk).unwrap_err();

        assert_eq!(error.code, ErrorCode::Conflict);
        assert_eq!(listed(&today, &calendar, NOW), []);
    }

    #[test]
    fn a_done_reminder_stays_done_when_unchecking_it_fails() {
        let milk = reminder("milk", "");
        let calendar = calendar(from_ref(&milk));
        let today = TodayReminders::default();
        today.complete(&calendar, milk.clone(), at(NOW)).unwrap();
        let access = Access {
            events: AccessStatus::Denied,
            reminders: AccessStatus::Denied,
        };

        let error = today
            .uncomplete(&FakeCalendar::new(access, vec![]), &milk)
            .unwrap_err();

        assert_eq!(error.code, ErrorCode::NotAuthorized);
        assert_eq!(listed(&today, &calendar, NOW), [row("milk", true)]);
    }

    #[test]
    fn a_reminder_is_deleted_only_as_it_was_seen() {
        let milk = reminder("milk", "");
        let calendar = calendar(&[milk.clone(), reminder("call", "")]);
        let today = TodayReminders::default();

        for (seen, done) in [
            (reminder("milk", "2026-03-10"), false),
            (milk.clone(), true),
        ] {
            let error = today.delete(&calendar, &seen, done).unwrap_err();
            assert_eq!(error.code, ErrorCode::Conflict);
        }
        let both = [row("call", false), row("milk", false)];
        assert_eq!(listed(&today, &calendar, NOW), both);

        today.delete(&calendar, &milk, false).unwrap();
        assert_eq!(listed(&today, &calendar, NOW), [row("call", false)]);
    }

    #[test]
    fn a_deleted_done_reminder_leaves_the_list() {
        let milk = reminder("milk", "");
        let calendar = calendar(from_ref(&milk));
        let today = TodayReminders::default();
        today.complete(&calendar, milk.clone(), at(NOW)).unwrap();

        today.delete(&calendar, &milk, true).unwrap();

        assert_eq!(listed(&today, &calendar, NOW), []);
    }

    #[test]
    fn a_reminder_deleted_after_it_was_reopened_elsewhere_does_not_come_back_as_done() {
        let milk = reminder("milk", "");
        let calendar = calendar(from_ref(&milk));
        let today = TodayReminders::default();
        today.complete(&calendar, milk.clone(), at(NOW)).unwrap();
        calendar.set_reminders(vec![(milk.clone(), false)]);

        today.delete(&calendar, &milk, false).unwrap();

        assert_eq!(listed(&today, &calendar, NOW), []);
    }

    #[test]
    fn a_done_recurring_reminder_stays_next_to_its_next_occurrence_and_cannot_be_undone() {
        let water = |due| Reminder {
            is_recurring: true,
            ..reminder("water", due)
        };
        let first = water("2026-03-10");
        let calendar = calendar(from_ref(&first));
        let today = TodayReminders::default();
        today.complete(&calendar, first.clone(), at(NOW)).unwrap();
        // The next occurrence can have the same id.
        calendar.set_reminders(vec![(water("2026-03-11"), false), (first.clone(), true)]);
        let rows = [row("water", false), row("water", true)];
        assert_eq!(listed(&today, &calendar, NOW), rows);

        let error = today.uncomplete(&calendar, &first).unwrap_err();

        assert_eq!(error.code, ErrorCode::InvalidInput);
        assert_eq!(listed(&today, &calendar, NOW), rows);
    }
}
