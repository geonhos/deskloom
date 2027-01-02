//! What the app asks an AI, whichever device runs it.

use std::sync::Arc;

use chrono::NaiveDate;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::ai::{self, AiError, Known, Permission};
use crate::exam_ai::{ExamDates, ExamRequest};
use crate::goal_ai::{PlanRequest, ProposedPlan};
use crate::memo::Memo;
use crate::note_ai::{NoteAnswer, NoteQuestion};
use crate::tidy::TidyResult;

/// Decides the instructions, the form of the answer and the tools. So a device that asks another one
/// cannot have it do anything else.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Kind {
    Tidy,
    Notes,
    Goal,
    Exam,
}

impl Kind {
    /// The user has to agree once before the first memo is sent.
    pub fn sends_memos(self) -> bool {
        matches!(self, Self::Tidy | Self::Notes)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Ask {
    pub kind: Kind,
    /// What the instructions of the kind describe.
    pub input: String,
    /// The ids of the memos in the input.
    pub memos: Vec<String>,
}

/// As the AI gave it, and not checked yet.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Answer {
    pub answer: Value,
    /// The addresses of the pages that its searches returned.
    pub pages: Vec<String>,
}

/// An AI on the user's subscription. Calls block until it is done, so never make them on the UI
/// thread. They save nothing.
pub trait Assistant: Send + Sync {
    /// Whether it makes sense to offer it to the user now.
    fn is_available(&self) -> bool {
        true
    }

    /// Sends the input to Anthropic, if `permission` still allows that by then. The call ends soon
    /// after the permission does.
    fn ask(&self, ask: Ask, permission: &dyn Permission) -> Result<Answer, AiError>;

    /// Sends the memo's body and what is `known` of the others. `today` is the user's local date.
    ///
    /// Refuses a memo that is excluded from AI or blank before it starts anything. That is decided
    /// by `memo` as given, so pass one that was just loaded.
    fn tidy(
        &self,
        memo: &Memo,
        today: NaiveDate,
        known: &Known,
        permission: &dyn Permission,
    ) -> Result<TidyResult, AiError> {
        let ask = Ask {
            kind: Kind::Tidy,
            input: ai::input(memo, today, known)?,
            memos: vec![memo.id().to_owned()],
        };
        let answer = self.ask(ask, permission)?.answer;
        let text = ai::tidied_text(&answer, &memo.body, &known.titles);
        Ok(TidyResult {
            kept_text: text.as_ref().err().copied(),
            text: text.ok(),
            ..ai::parse_answer(&answer, today)?
        })
    }

    /// Has the AI search the web for what the goal needs, and plan it. Sends the goal and its tasks,
    /// and the AI can put them into searches.
    fn plan_goal(
        &self,
        request: &PlanRequest,
        permission: &dyn Permission,
    ) -> Result<ProposedPlan, AiError> {
        let found = self.ask(without_memos(Kind::Goal, request.input()), permission)?;
        request.parse_answer(&found.answer, &found.pages)
    }

    /// Has the AI search the web for the dates of an exam. Sends the name of the exam and the day,
    /// and the AI can put them into searches.
    fn find_exam_dates(
        &self,
        request: &ExamRequest,
        permission: &dyn Permission,
    ) -> Result<ExamDates, AiError> {
        let found = self.ask(without_memos(Kind::Exam, request.input()), permission)?;
        request.parse_answer(&found.answer, &found.pages)
    }

    /// Sends the memos of the question.
    fn ask_notes(
        &self,
        question: &NoteQuestion,
        permission: &dyn Permission,
    ) -> Result<NoteAnswer, AiError> {
        let memos = question.memos().iter().map(|memo| memo.id().to_owned());
        let ask = Ask {
            kind: Kind::Notes,
            input: question.input().to_owned(),
            memos: memos.collect(),
        };
        question.parse_answer(&self.ask(ask, permission)?.answer)
    }
}

pub type SharedAssistant = Arc<dyn Assistant>;

fn without_memos(kind: Kind, input: &str) -> Ask {
    Ask {
        kind,
        input: input.to_owned(),
        memos: Vec::new(),
    }
}
