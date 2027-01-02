//! Tidies a memo, plans a goal or finds the dates of an exam with the Claude Code CLI that the user
//! installed, on the user's subscription. Not for iOS, which cannot start a process.

use std::env;
use std::ffi::OsStr;
use std::fs;
use std::io::{self, Read, Write};
use std::os::unix::fs::PermissionsExt;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::thread;
use std::time::{Duration, Instant};

use chrono::NaiveDate;
use rustix::process::{kill_process_group, Pid, Signal};
use serde::Deserialize;
use serde_json::{json, Map, Value};
use tempfile::TempDir;

use crate::ai::{self, AiError, Permission};
use crate::exam_ai::{self, ExamDates, ExamRequest};
use crate::goal_ai::{self, PlanRequest, ProposedPlan};
use crate::memo::Memo;
use crate::note_ai::{self, NoteAnswer, NoteQuestion};
use crate::tidy::TidyResult;

/// An alias of the CLI for its newest model of this family.
pub const DEFAULT_MODEL: &str = "sonnet";
pub const DEFAULT_TIMEOUT: Duration = Duration::from_secs(120);
/// Real searches took up to 64 seconds.
pub const DEFAULT_WEB_TIMEOUT: Duration = Duration::from_secs(240);

/// Real answers have a few kilobytes.
const MAX_OUTPUT: usize = 1024 * 1024;
/// The stream repeats all that the searches returned: about 15 KB for one, and the CLI stops after
/// 200 of them.
const MAX_WEB_OUTPUT: usize = 8 * 1024 * 1024;

/// The only tool that a call can get. It asks Anthropic, and nothing on this computer.
///
/// Not `WebFetch`: the CLI tells the model the email address of the account in every call, and has
/// no switch for that. A page could have the model put it into an address, and fetching that would
/// send it to whoever wrote the page.
const WEB_TOOLS: &str = "WebSearch";

/// How long a call can go on after its permission ended.
const CHECK_INTERVAL: Duration = Duration::from_millis(50);

/// All that the CLI gets of the app's environment. Anything else could switch it to API billing or
/// to another provider, or change how it runs.
const KEPT_VARIABLES: [&str; 16] = [
    "HOME",
    "USER",
    "LOGNAME",
    "PATH",
    "TMPDIR",
    "LANG",
    "LC_ALL",
    // Where the login is.
    "CLAUDE_CONFIG_DIR",
    "HTTPS_PROXY",
    "https_proxy",
    "HTTP_PROXY",
    "http_proxy",
    "NO_PROXY",
    "no_proxy",
    "NODE_EXTRA_CA_CERTS",
    "SSL_CERT_FILE",
];

/// What the model can use in a call.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Tools {
    None,
    /// [`WEB_TOOLS`]. Only for a call that the user was told searches the web, because the model can
    /// put what it knows into a search. The instructions name what belongs there, but nothing checks
    /// that. Never for a memo.
    Web,
}

/// Calls block until the CLI is done, up to the timeout, so never make them on the UI thread.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClaudeCli {
    pub program: PathBuf,
    /// An alias or a full model name.
    pub model: String,
    /// For one whole call without the web.
    pub timeout: Duration,
    /// For one whole call that searches the web.
    pub web_timeout: Duration,
    /// Where the CLI keeps its own configuration. A missing file is fine.
    config_files: Vec<PathBuf>,
}

impl ClaudeCli {
    pub fn new(program: impl Into<PathBuf>) -> Self {
        Self {
            program: program.into(),
            model: DEFAULT_MODEL.to_owned(),
            timeout: DEFAULT_TIMEOUT,
            web_timeout: DEFAULT_WEB_TIMEOUT,
            config_files: config_files(
                env::var_os("CLAUDE_CONFIG_DIR").map(PathBuf::from),
                env::var_os("HOME").map(PathBuf::from),
            ),
        }
    }

    /// Looks in `PATH`, and then in the usual places, because the `PATH` of an app that Finder
    /// starts has none of them.
    pub fn find() -> Result<Self, AiError> {
        let path = env::var_os("PATH").unwrap_or_default();
        let home = env::var_os("HOME").map(PathBuf::from);
        let folders = env::split_paths(&path).chain(usual_folders(home.as_deref()));
        find_in(folders)
            .map(Self::new)
            .ok_or(AiError::CliNotInstalled)
    }

    /// Sends the memo's body and `categories` to Anthropic, if `permission` still allows that when
    /// the login is checked. The call and its processes end soon after the permission does. `today`
    /// is the user's local date.
    ///
    /// Refuses a memo that is excluded from AI or blank before it starts anything. That is decided
    /// by `memo` as given, so pass one that was just loaded.
    pub fn tidy(
        &self,
        memo: &Memo,
        today: NaiveDate,
        categories: &[String],
        permission: &dyn Permission,
    ) -> Result<TidyResult, AiError> {
        let input = ai::input(memo, today, categories)?;
        let schema = ai::schema();
        let (status, output) =
            self.run(Tools::None, ai::INSTRUCTIONS, &schema, input, permission)?;
        ai::parse_answer(&answer(status, &output)?, today)
    }

    /// Has Claude search the web for what the goal needs, and plan it. Sends the goal and its tasks
    /// to Anthropic like [`Self::tidy`], and Claude can put them into searches. Saves nothing.
    pub fn plan_goal(
        &self,
        request: &PlanRequest,
        permission: &dyn Permission,
    ) -> Result<ProposedPlan, AiError> {
        let input = request.input().to_owned();
        let schema = goal_ai::schema();
        let (status, output) = self.run(
            Tools::Web,
            goal_ai::INSTRUCTIONS,
            &schema,
            input,
            permission,
        )?;
        let (answer, pages) = web_answer(status, &output)?;
        request.parse_answer(&answer, &pages)
    }

    /// Has Claude search the web for the dates of an exam. Sends the name of the exam and the day
    /// to Anthropic like [`Self::tidy`], and Claude can put them into searches. Saves nothing.
    pub fn find_exam_dates(
        &self,
        request: &ExamRequest,
        permission: &dyn Permission,
    ) -> Result<ExamDates, AiError> {
        let input = request.input().to_owned();
        let schema = exam_ai::schema();
        let (status, output) = self.run(
            Tools::Web,
            exam_ai::INSTRUCTIONS,
            &schema,
            input,
            permission,
        )?;
        let (answer, pages) = web_answer(status, &output)?;
        request.parse_answer(&answer, &pages)
    }

    /// Sends the memos of the question to Anthropic like [`Self::tidy`]. Saves nothing.
    pub fn ask_notes(
        &self,
        question: &NoteQuestion,
        permission: &dyn Permission,
    ) -> Result<NoteAnswer, AiError> {
        let input = question.input().to_owned();
        let schema = note_ai::schema();
        let (status, output) = self.run(
            Tools::None,
            note_ai::INSTRUCTIONS,
            &schema,
            input,
            permission,
        )?;
        question.parse_answer(&answer(status, &output)?)
    }

    /// One whole call, with every check before it. Returns what the CLI printed: one JSON object, or
    /// with [`Tools::Web`] one on each line. Text of the user belongs only in `input`, because other
    /// processes may see `instructions` and `schema`.
    fn run(
        &self,
        tools: Tools,
        instructions: &'static str,
        schema: &Value,
        input: String,
        permission: &dyn Permission,
    ) -> Result<(ExitStatus, Vec<u8>), AiError> {
        let (names, format, timeout, limit) = match tools {
            Tools::None => ("", "json", self.timeout, MAX_OUTPUT),
            // Only the stream shows which tools ran and what they returned.
            Tools::Web => (WEB_TOOLS, "stream-json", self.web_timeout, MAX_WEB_OUTPUT),
        };
        if self.config_files.is_empty() {
            let message = "unknown configuration folder";
            return Err(AiError::CliFailed(message.into()));
        }
        self.config_files
            .iter()
            .try_for_each(|path| check_config(path))?;
        let deadline = Instant::now() + timeout;
        let folders = Folders::new().map_err(|error| failed("temporary folder", &error))?;

        let mut status = self.command(&folders);
        status.args(["auth", "status"]);
        let child = start(&mut status)?;
        let (_, output) = finish(child, String::new(), deadline, MAX_OUTPUT, permission)?;
        check_login(&output)?;

        let mut print = self.command(&folders);
        print
            .args(["--print", "--model", &self.model])
            .args(["--tools", names, "--strict-mcp-config"])
            .args(["--safe-mode", "--disable-slash-commands"])
            .args(["--no-session-persistence", "--output-format", format])
            .args(["--json-schema", &schema.to_string()])
            .args(["--system-prompt", instructions]);
        if tools == Tools::Web {
            print
                // Print mode refuses the stream without it.
                .arg("--verbose")
                // Print mode denies a tool that would ask, and this one asks.
                .args(["--allowedTools", WEB_TOOLS]);
        }
        let mut child = None;
        permission.send(&mut || child = Some(start(&mut print)))?;
        let child = child.unwrap_or_else(|| Err(AiError::CliFailed("not started".into())))?;
        finish(child, input, deadline, limit, permission)
    }

    fn command(&self, folders: &Folders) -> Command {
        let mut command = Command::new(&self.program);
        let kept = KEPT_VARIABLES
            .into_iter()
            .filter_map(|name| Some((name, env::var_os(name)?)));
        let fixed = [
            // The CLI's own server. An empty value removes another one.
            ("ANTHROPIC_BASE_URL", OsStr::new("")),
            // Otherwise the CLI can use a profile in the home folder, which is billed as API use,
            // even in place of an expired subscription login.
            ("ANTHROPIC_CONFIG_DIR", folders.profiles.path().as_os_str()),
            // Otherwise the CLI sends the content of each file that the input names as `@path`.
            ("CLAUDE_CODE_DISABLE_ATTACHMENTS", OsStr::new("1")),
            ("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", OsStr::new("1")),
        ];
        let settings: Map<_, _> = fixed
            .iter()
            .map(|(name, value)| ((*name).to_owned(), value.to_string_lossy().into()))
            .collect();
        command
            // No settings of the user, because they can name another provider or an API key.
            .args(["--setting-sources", ""])
            // As settings too, because an `env` in the CLI's `.claude.json` wins over variables.
            .args(["--settings", &json!({ "env": settings }).to_string()])
            .current_dir(folders.work.path())
            .env_clear()
            .envs(kept)
            .envs(fixed);
        command
    }
}

/// Empty folders, removed after the call.
struct Folders {
    /// Where the CLI runs, so that it finds no project.
    work: TempDir,
    /// Where the CLI looks for Anthropic profiles, so that it finds none.
    profiles: TempDir,
}

impl Folders {
    fn new() -> io::Result<Self> {
        Ok(Self {
            work: tempfile::tempdir()?,
            profiles: tempfile::tempdir()?,
        })
    }
}

/// Empty if it is unknown where the CLI looks.
fn config_files(config_folder: Option<PathBuf>, home: Option<PathBuf>) -> Vec<PathBuf> {
    let config_folder = config_folder.filter(|folder| !folder.as_os_str().is_empty());
    let (current, old) = match (config_folder, home) {
        (Some(folder), _) => (folder.clone(), folder),
        (None, Some(home)) => (home.clone(), home.join(".claude")),
        (None, None) => return Vec::new(),
    };
    // The CLI would start from another working directory.
    if !current.is_absolute() {
        return Vec::new();
    }
    vec![current.join(".claude.json"), old.join(".config.json")]
}

/// The CLI applies the `env` of this file over its real environment, whatever its arguments say. It
/// knows too many variables that redirect, log or bill a request to refuse them by name.
fn check_config(path: &Path) -> Result<(), AiError> {
    /// Only this field, because the rest may hold what the CLI can read and `Value` cannot.
    #[derive(Deserialize)]
    struct Config {
        env: Option<Value>,
    }

    let refused = || AiError::CustomEnvironment(path.to_owned());
    let data = match fs::read(path) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
        data => data.map_err(|_| refused())?,
    };
    let config: Config = serde_json::from_slice(&data).map_err(|_| refused())?;
    match config.env {
        None => Ok(()),
        Some(Value::Object(variables)) if variables.is_empty() => Ok(()),
        _ => Err(refused()),
    }
}

fn usual_folders(home: Option<&Path>) -> Vec<PathBuf> {
    let in_home = [".local/bin", ".claude/local", ".npm-global/bin"];
    let in_home = in_home.iter().filter_map(|folder| Some(home?.join(folder)));
    let shared = ["/opt/homebrew/bin", "/usr/local/bin"].map(PathBuf::from);
    in_home.chain(shared).collect()
}

fn find_in(folders: impl IntoIterator<Item = PathBuf>) -> Option<PathBuf> {
    let is_program = |path: &PathBuf| {
        fs::metadata(path)
            .is_ok_and(|file| file.is_file() && file.permissions().mode() & 0o111 != 0)
    };
    folders
        .into_iter()
        // A relative one depends on the working directory.
        .filter(|folder| folder.is_absolute())
        .map(|folder| folder.join(OsStr::new("claude")))
        .find(is_program)
}

fn failed(what: &str, error: &io::Error) -> AiError {
    AiError::CliFailed(format!("{what}: {error}"))
}

fn start(command: &mut Command) -> Result<Child, AiError> {
    command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        // Never read, because it could quote the input.
        .stderr(Stdio::null())
        // Its own group, to end the processes that it starts too.
        .process_group(0)
        .spawn()
        .map_err(|error| match error.kind() {
            io::ErrorKind::NotFound => AiError::CliNotInstalled,
            _ => failed("start", &error),
        })
}

/// Gives the process its input and returns its status and standard output. Whatever happens, the
/// process has ended when this returns.
fn finish(
    mut child: Child,
    input: String,
    deadline: Instant,
    limit: usize,
    permission: &dyn Permission,
) -> Result<(ExitStatus, Vec<u8>), AiError> {
    let result = exchange(&mut child, input, deadline, limit, permission);
    if result.is_err() {
        // The child is not reaped yet, so the id is still its own.
        let _ = kill_process_group(Pid::from_child(&child), Signal::KILL);
        let _ = child.wait();
    }
    result
}

fn exchange(
    child: &mut Child,
    input: String,
    deadline: Instant,
    limit: usize,
    permission: &dyn Permission,
) -> Result<(ExitStatus, Vec<u8>), AiError> {
    permission.check()?;
    let mut stdin = child.stdin.take().expect("stdin is piped");
    let stdout = child.stdout.take().expect("stdout is piped");
    // Both at once, because the child may write before it has read everything. Neither thread is
    // joined, so a process that keeps a pipe open cannot block the caller.
    thread::spawn(move || {
        // A child that stops reading shows in its status or output.
        let _ = stdin.write_all(input.as_bytes());
    });
    let (sender, receiver) = mpsc::channel();
    thread::spawn(move || {
        let mut output = Vec::new();
        let read = stdout.take(limit as u64 + 1).read_to_end(&mut output);
        let _ = sender.send(read.map(|_| output));
    });
    let output = loop {
        let left = deadline.saturating_duration_since(Instant::now());
        match receiver.recv_timeout(left.min(CHECK_INTERVAL)) {
            Ok(output) => break output.map_err(|error| failed("output", &error))?,
            Err(RecvTimeoutError::Timeout) if left > CHECK_INTERVAL => permission.check()?,
            Err(_) => return Err(AiError::Timeout),
        }
    };
    if output.len() > limit {
        return Err(AiError::UnusableAnswer);
    }
    // It closed its output, so it is about to end.
    loop {
        if let Some(status) = child.try_wait().map_err(|error| failed("wait", &error))? {
            return Ok((status, output));
        }
        if Instant::now() >= deadline {
            return Err(AiError::Timeout);
        }
        permission.check()?;
        thread::sleep(Duration::from_millis(5));
    }
}

/// Accepts only a login of a Claude subscription without an API key next to it, from the JSON of
/// `claude auth status`. The user wants no API billing, so in doubt nothing is sent. Whether the
/// account pays for use beyond the plan's limit does not show here.
fn check_login(output: &[u8]) -> Result<(), AiError> {
    let status: Value = serde_json::from_slice(output).unwrap_or_default();
    match status["authMethod"].as_str() {
        // The CLI could turn to a saved key when the login ends.
        Some("claude.ai")
            if status["apiKeySource"].is_null()
                && status["apiProvider"] == "firstParty"
                && status["subscriptionType"]
                    .as_str()
                    .is_some_and(|plan| !plan.is_empty()) =>
        {
            Ok(())
        }
        Some("none") => Err(AiError::NotLoggedIn),
        // `oauth_token` too, because an API-billed profile reports it.
        Some(_) => Err(AiError::NotSubscription),
        None => Err(AiError::CliFailed("unknown login status".into())),
    }
}

/// The structured answer in the JSON that the CLI printed.
fn answer(status: ExitStatus, output: &[u8]) -> Result<Value, AiError> {
    structured(status, serde_json::from_slice(output).unwrap_or_default())
}

/// The structured answer in the CLI's result. A failed request is in there too.
fn structured(status: ExitStatus, mut output: Value) -> Result<Value, AiError> {
    let api_status = output["api_error_status"].as_u64();
    let message = output["result"].as_str().unwrap_or_default();
    // `api_error` is not documented. The message is, with the name of the limit after it.
    let is_limit = output["api_error"] == "usage_limit_reached"
        || api_status == Some(429) && message.starts_with("You've hit your ");
    if is_limit {
        return Err(AiError::UsageLimit);
    }
    if output["api_error"] == "no_credential" || api_status == Some(401) {
        return Err(AiError::NotLoggedIn);
    }
    if output["subtype"] == "error_max_structured_output_retries" {
        return Err(AiError::UnusableAnswer);
    }
    if !status.success() || output["is_error"] == true {
        let api_status = api_status.map(|code| format!(", API status {code}"));
        let message = format!("{status}{}", api_status.unwrap_or_default());
        return Err(AiError::CliFailed(message));
    }
    match output.get_mut("structured_output") {
        Some(answer) => Ok(answer.take()),
        None => Err(AiError::UnusableAnswer),
    }
}

/// The structured answer in the stream that the CLI printed, and the addresses of the pages that the
/// searches returned. Refuses an answer if the model had another tool than
/// [`WEB_TOOLS`].
fn web_answer(status: ExitStatus, output: &[u8]) -> Result<(Value, Vec<String>), AiError> {
    /// The CLI's own tool, which takes the structured answer.
    const ANSWER_TOOL: &str = "StructuredOutput";

    fn list(value: &Value) -> impl Iterator<Item = &Value> {
        value.as_array().into_iter().flatten()
    }

    let messages: Vec<Value> = output
        .split(|byte| *byte == b'\n')
        .filter_map(|line| serde_json::from_slice(line).ok())
        .collect();
    let of_type = |name| {
        messages
            .iter()
            .filter(move |message| message["type"] == name)
    };
    // First, because a call that failed may have printed nothing else.
    let result = of_type("result").next_back().cloned();
    let answer = structured(status, result.unwrap_or_default())?;

    let available = of_type("system")
        .find(|message| message["subtype"] == "init")
        .and_then(|message| message["tools"].as_array())
        .ok_or(AiError::UnusableAnswer)?;
    let used = of_type("assistant")
        .flat_map(|message| list(&message["message"]["content"]))
        .filter(|part| part["type"] == "tool_use")
        .map(|part| &part["name"]);
    let is_expected = |tool: &Value| {
        let mut expected = WEB_TOOLS.split(',').chain([ANSWER_TOOL]);
        expected.any(|name| tool == name)
    };
    if !available.iter().chain(used).all(is_expected) {
        return Err(AiError::CliFailed("unexpected tool".into()));
    }

    // Only the fields that the CLI fills in, not the text, because a page can write anything there.
    let pages = of_type("user")
        .flat_map(|message| list(&message["tool_use_result"]["results"]))
        .flat_map(|search| list(&search["content"]))
        .filter_map(|page| page["url"].as_str())
        .map(str::to_owned)
        .collect();
    Ok((answer, pages))
}

#[cfg(test)]
mod tests {
    use std::os::unix::fs::symlink;

    use chrono::{DateTime, Utc};
    use rustix::io::Errno;
    use rustix::process::test_kill_process;

    use super::*;
    use crate::ai::Cancellable;
    use crate::gate::AiGate;
    use crate::goal::{GoalDetails, NewTask};
    use crate::memo::MemoStore;
    use crate::todo::Day;
    use crate::web::WebSource;

    const LOGGED_IN: &str =
        r#"echo '{"authMethod":"claude.ai","apiProvider":"firstParty","subscriptionType":"max"}'"#;
    const REPLY: &str = r#"echo '{"is_error":false,"structured_output":{"title":"치과"}}'"#;

    /// A CLI whose answers are shell scripts. `$folder` in them is the returned folder.
    fn fake(status: &str, print: &str) -> (TempDir, ClaudeCli) {
        let folder = TempDir::new().unwrap();
        let program = folder.path().join("claude");
        let script = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/fake-claude.sh");
        symlink(script, &program).unwrap();
        fs::write(folder.path().join("status.sh"), status).unwrap();
        fs::write(folder.path().join("print.sh"), print).unwrap();
        let mut cli = ClaudeCli::new(program);
        // Not the configuration of whoever runs the test.
        cli.config_files = vec![folder.path().join("config.json")];
        (folder, cli)
    }

    fn memo(body: &str) -> Memo {
        let root = TempDir::new().unwrap();
        let now = "2026-03-10T00:00:00Z".parse().unwrap();
        MemoStore::new(root.path()).create(body, now).unwrap()
    }

    fn tidy(cli: &ClaudeCli, memo: &Memo) -> Result<TidyResult, AiError> {
        tidy_with(cli, memo, &Always)
    }

    fn tidy_with(
        cli: &ClaudeCli,
        memo: &Memo,
        permission: &dyn Permission,
    ) -> Result<TidyResult, AiError> {
        let today = "2026-03-10".parse().unwrap();
        cli.tidy(memo, today, &["건강검진".into()], permission)
    }

    struct Always;

    impl Permission for Always {
        fn send(&self, start: &mut dyn FnMut()) -> Result<(), AiError> {
            start();
            Ok(())
        }

        fn check(&self) -> Result<(), AiError> {
            Ok(())
        }
    }

    /// Whether the process whose id is in the file is gone.
    fn is_gone(path: &Path) -> bool {
        let id = fs::read_to_string(path).unwrap();
        let id = Pid::from_raw(id.trim().parse().unwrap()).unwrap();
        test_kill_process(id) == Err(Errno::SRCH)
    }

    fn titled(title: &str) -> TidyResult {
        TidyResult {
            title: Some(title.into()),
            ..TidyResult::default()
        }
    }

    #[test]
    fn the_memo_goes_through_stdin_to_a_cli_without_tools_or_settings() {
        let record = r#"
            printf '%s\n' "$@" > "$folder/args"
            env > "$folder/env"
            ls -A . "$ANTHROPIC_CONFIG_DIR" | grep -v ':$' | tr -d '\n' > "$folder/files"
            cat > "$folder/stdin"
        "#;
        let (folder, cli) = fake(LOGGED_IN, &format!("{record}{REPLY}"));
        assert_eq!(tidy(&cli, &memo("내일 치과")), Ok(titled("치과")));

        let recorded = |name| fs::read_to_string(folder.path().join(name)).unwrap();
        let input: Value = serde_json::from_str(&recorded("stdin")).unwrap();
        assert_eq!(input["memo"], "내일 치과");
        assert_eq!(recorded("files"), "");

        let args = recorded("args");
        assert!(!args.contains("내일 치과") && !args.contains("건강검진"));
        for expected in [
            "--setting-sources\n\n",
            "--print\n",
            "--model\nsonnet\n",
            "--tools\n\n",
            "--strict-mcp-config\n",
            "--safe-mode\n",
            "--no-session-persistence\n",
            "--output-format\njson\n",
        ] {
            assert!(args.contains(expected), "{expected:?}");
        }

        let settings = args.split("--settings\n").nth(1).unwrap();
        let settings: Value = serde_json::from_str(settings.lines().next().unwrap()).unwrap();
        let variables = &settings["env"];
        assert_eq!(variables["ANTHROPIC_BASE_URL"], "");
        assert_eq!(variables["CLAUDE_CODE_DISABLE_ATTACHMENTS"], "1");
        let profiles = variables["ANTHROPIC_CONFIG_DIR"].as_str().unwrap();

        // Cargo sets many variables for this test, and none of them may get through.
        assert!(env::var_os("CARGO_PKG_NAME").is_some());
        let env = recorded("env");
        let set_by_shell = ["PWD", "OLDPWD", "SHLVL", "_", "__CF_USER_TEXT_ENCODING"];
        for line in env.lines() {
            let name = line.split('=').next().unwrap();
            let expected = KEPT_VARIABLES.contains(&name)
                || set_by_shell.contains(&name)
                || name == "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"
                || name == "CLAUDE_CODE_DISABLE_ATTACHMENTS"
                || name == "ANTHROPIC_CONFIG_DIR"
                || line == "ANTHROPIC_BASE_URL=";
            assert!(expected, "{name}");
        }
        assert!(env.contains("CLAUDE_CODE_DISABLE_ATTACHMENTS=1\n"));
        assert!(profiles.starts_with('/'));
        assert!(env.contains(&format!("ANTHROPIC_CONFIG_DIR={profiles}\n")));
        assert!(!KEPT_VARIABLES
            .iter()
            .any(|name| name.starts_with("ANTHROPIC_")));
    }

    #[test]
    fn nothing_starts_for_a_refused_memo() {
        let started = r#"touch "$folder/started""#;
        let (folder, cli) = fake(started, started);
        let mut excluded = memo("비밀");
        excluded.excluded_from_ai = true;
        assert_eq!(tidy(&cli, &excluded), Err(AiError::ExcludedFromAi));
        assert_eq!(tidy(&cli, &memo(" \n")), Err(AiError::EmptyMemo));
        assert!(!folder.path().join("started").exists());
    }

    #[test]
    fn nothing_starts_if_the_cli_configuration_sets_variables() {
        for (config, is_refused) in [
            (r#"{"userID":"a"}"#, false),
            (r#"{"env":{}}"#, false),
            (r#"{"env":null}"#, false),
            // Half of a character pair, as in a text that was cut.
            (r#"{"text":"\ud83d"}"#, false),
            (r#"{"env":{"SOME_VARIABLE":"1"}}"#, true),
            (r#"{"env":"#, true),
        ] {
            let started = "touch \"$folder/started\"\n";
            let (folder, cli) = fake(&format!("{started}{LOGGED_IN}"), REPLY);
            let path = folder.path().join("config.json");
            fs::write(&path, config).unwrap();
            let expected = match is_refused {
                true => Err(AiError::CustomEnvironment(path)),
                false => Ok(titled("치과")),
            };
            assert_eq!(tidy(&cli, &memo("a")), expected, "{config}");
            assert_eq!(folder.path().join("started").exists(), !is_refused);
        }
    }

    #[test]
    fn both_configuration_files_of_the_cli_are_known() {
        let path = |text: &str| Some(PathBuf::from(text));
        assert_eq!(
            config_files(None, path("/home/me")),
            ["/home/me/.claude.json", "/home/me/.claude/.config.json"].map(PathBuf::from)
        );
        assert_eq!(
            config_files(path("/work"), path("/home/me")),
            ["/work/.claude.json", "/work/.config.json"].map(PathBuf::from)
        );
        assert_eq!(
            config_files(path(""), path("/home/me")),
            config_files(None, path("/home/me"))
        );
        for (folder, home) in [
            (None, None),
            (None, path("")),
            (path("work"), path("/home/me")),
        ] {
            assert_eq!(config_files(folder, home), Vec::<PathBuf>::new());
        }
    }

    #[test]
    fn nothing_starts_if_the_cli_configuration_cannot_be_found() {
        let started = "touch \"$folder/started\"";
        let (folder, mut cli) = fake(started, started);
        cli.config_files.clear();
        let error = AiError::CliFailed("unknown configuration folder".into());
        assert_eq!(tidy(&cli, &memo("a")), Err(error));
        assert!(!folder.path().join("started").exists());
    }

    #[test]
    fn a_missing_cli_is_not_installed() {
        let mut cli = ClaudeCli::new("/nonexistent/claude");
        cli.config_files = vec!["/nonexistent/config.json".into()];
        assert_eq!(tidy(&cli, &memo("a")), Err(AiError::CliNotInstalled));
    }

    #[test]
    fn only_a_subscription_login_gets_the_memo() {
        let method = |method| format!("echo '{}'", json!({ "authMethod": method }));
        let unknown = AiError::CliFailed("unknown login status".into());
        for (status, expected) in [
            (LOGGED_IN.into(), Ok(titled("치과"))),
            (method("claude.ai"), Err(AiError::NotSubscription)),
            (
                LOGGED_IN.replace("firstParty", "gateway"),
                Err(AiError::NotSubscription),
            ),
            (LOGGED_IN.replace("max", ""), Err(AiError::NotSubscription)),
            (method("oauth_token"), Err(AiError::NotSubscription)),
            (method("none") + "; exit 1", Err(AiError::NotLoggedIn)),
            (method("api_key"), Err(AiError::NotSubscription)),
            (method("api_key_helper"), Err(AiError::NotSubscription)),
            (method("third_party"), Err(AiError::NotSubscription)),
            (
                LOGGED_IN.replace("{", r#"{"apiKeySource":"/login managed key","#),
                Err(AiError::NotSubscription),
            ),
            ("exit 1".into(), Err(unknown)),
        ] {
            let print = format!("touch \"$folder/sent\"\n{REPLY}");
            let (folder, cli) = fake(&status, &print);
            assert_eq!(tidy(&cli, &memo("a")), expected, "{status}");
            assert_eq!(folder.path().join("sent").exists(), expected.is_ok());
        }
    }

    /// The first four have the status fields that CLI 2.1.354 printed.
    #[test]
    fn failures_are_told_apart_and_never_quote_the_cli() {
        let failed = |message: &str| AiError::CliFailed(message.into());
        for (output, code, expected) in [
            (
                r#"{"is_error":true,"subtype":"success","api_error_status":429,"api_error":"usage_limit_reached","result":"You have hit your 5-hour limit · resets 11:31pm"}"#,
                1,
                AiError::UsageLimit,
            ),
            (
                r#"{"is_error":true,"subtype":"success","api_error_status":429,"api_error":null,"result":"API Error: Server is temporarily limiting requests (not your usage limit)"}"#,
                1,
                failed("exit status: 1, API status 429"),
            ),
            (
                r#"{"is_error":true,"subtype":"success","api_error_status":401,"api_error":null,"result":"Failed to authenticate."}"#,
                1,
                AiError::NotLoggedIn,
            ),
            (
                r#"{"is_error":true,"subtype":"success","api_error_status":null,"api_error":"no_credential","result":"Not logged in"}"#,
                1,
                AiError::NotLoggedIn,
            ),
            (
                r#"{"is_error":true,"api_error_status":429,"result":"You\u0027ve hit your weekly limit · resets Mon 12:00am"}"#,
                1,
                AiError::UsageLimit,
            ),
            (
                r#"{"is_error":true,"result":"the memo"}"#,
                0,
                failed("exit status: 0"),
            ),
            ("the memo", 3, failed("exit status: 3")),
            (
                r#"{"is_error":true,"subtype":"error_max_structured_output_retries"}"#,
                1,
                AiError::UnusableAnswer,
            ),
            (r#"{"is_error":false}"#, 0, AiError::UnusableAnswer),
            ("the memo", 0, AiError::UnusableAnswer),
            ("", 0, AiError::UnusableAnswer),
            ("[]", 0, AiError::UnusableAnswer),
        ] {
            let print = format!("cat > /dev/null; printf '%s' '{output}'; exit {code}");
            let (_folder, cli) = fake(LOGGED_IN, &print);
            assert_eq!(tidy(&cli, &memo("the memo")), Err(expected), "{output}");
        }
    }

    #[test]
    fn a_timeout_ends_the_cli_and_what_it_started() {
        let hang = r#"
            sleep 600 &
            echo $! > "$folder/started"
            echo $$ > "$folder/own"
            wait
        "#;
        let (folder, mut cli) = fake(LOGGED_IN, hang);
        cli.timeout = Duration::from_secs(2);
        assert_eq!(tidy(&cli, &memo("a")), Err(AiError::Timeout));

        let is_gone = |name| is_gone(&folder.path().join(name));
        assert!(is_gone("own"), "the child is reaped");
        // The system reaps this one, a moment later.
        let deadline = Instant::now() + Duration::from_secs(10);
        while !is_gone("started") {
            assert!(Instant::now() < deadline);
            thread::sleep(Duration::from_millis(5));
        }
    }

    /// A gate over the folder of the fake, whose scripts can change what it reads.
    fn gate(folder: &TempDir) -> (AiGate, Memo) {
        let gate = AiGate::new(folder.path());
        gate.set_consent(true).unwrap();
        let now = "2026-03-10T00:00:00Z".parse().unwrap();
        let memo = MemoStore::new(folder.path()).create("a", now).unwrap();
        (gate, memo)
    }

    #[test]
    fn the_memo_is_not_sent_if_the_permission_ends_during_the_login_check() {
        for (change, expected) in [
            (
                r#"echo '{"aiConsent":false}' > "$folder/settings.json""#,
                AiError::NoConsent,
            ),
            (
                r#"for memo in "$folder"/memos/*.md; do
                    printf -- '---\nexcludedFromAI: true\n---\na' > "$memo"
                done"#,
                AiError::MemoChanged,
            ),
        ] {
            let print = format!("touch \"$folder/sent\"\n{REPLY}");
            let (folder, cli) = fake(&format!("{change}\n{LOGGED_IN}"), &print);
            let (gate, memo) = gate(&folder);
            let call = gate.start(&memo).unwrap();
            assert_eq!(tidy_with(&cli, &memo, &call), Err(expected));
            assert!(!folder.path().join("sent").exists());
        }
    }

    #[test]
    fn a_running_call_ends_when_the_user_withdraws_consent_or_excludes_the_memo() {
        type End = fn(&AiGate, &Memo);
        let withdraw: End = |gate, _| gate.set_consent(false).unwrap();
        let exclude: End = |gate, memo| {
            gate.set_excluded(memo, true).unwrap();
        };
        let hang = "echo $$ > \"$folder/id\"; mv \"$folder/id\" \"$folder/own\"; sleep 600";
        for (status, print, end, expected) in [
            (LOGGED_IN, hang, withdraw, AiError::NoConsent),
            (LOGGED_IN, hang, exclude, AiError::ExcludedFromAi),
            (hang, REPLY, withdraw, AiError::NoConsent),
        ] {
            let (folder, cli) = fake(status, print);
            let (gate, memo) = gate(&folder);
            let own = folder.path().join("own");
            thread::scope(|scope| {
                scope.spawn(|| {
                    while !own.exists() {
                        thread::sleep(Duration::from_millis(5));
                    }
                    end(&gate, &memo);
                    assert!(is_gone(&own), "it ends before the user is told");
                });
                let call = gate.start(&memo).unwrap();
                assert_eq!(tidy_with(&cli, &memo, &call), Err(expected));
            });
        }
    }

    const INIT: &str =
        r#"{"type":"system","subtype":"init","tools":["StructuredOutput","WebSearch"]}"#;
    /// One search that returned `/a` and `/b`, in the form of CLI 2.1.354.
    const SEARCHED: &str = r#"{"type":"assistant","message":{"content":[{"type":"tool_use","name":"WebSearch","input":{"query":"a"}}]}}
{"type":"user","message":{"content":[{"type":"tool_result","content":"Links: []"}]},"tool_use_result":{"query":"a","results":[{"tool_use_id":"1","content":[{"title":"A","url":"https://exam.example/a"},{"title":"B","url":"https://exam.example/b"}]},"text"]}}"#;

    /// A script that prints these lines.
    fn stream(lines: &[&str]) -> String {
        format!("cat > /dev/null; cat <<'END'\n{}\nEND", lines.join("\n"))
    }

    /// A plan that names a page that the search returned, and one that it did not.
    const PLAN: &str = r#"{"type":"result","structured_output":{"tasks":[{"week":1,"title":"단어"}],"sources":[{"url":"https://exam.example/a","title":"출제기준","isOfficial":true},{"url":"https://exam.example/c","title":"다른 곳","isOfficial":true}]}}"#;

    /// For one week.
    fn plan_goal(cli: &ClaudeCli, permission: &dyn Permission) -> Result<ProposedPlan, AiError> {
        let details = GoalDetails {
            title: "영어 시험".into(),
            end: Day::parse("2026-03-15").unwrap(),
        };
        let today = "2026-03-10".parse().unwrap();
        let request = PlanRequest::new(&details, &[], today).unwrap();
        cli.plan_goal(&request, permission)
    }

    fn planned() -> ProposedPlan {
        ProposedPlan {
            tasks: vec![NewTask {
                week: Day::parse("2026-03-09").unwrap(),
                title: "단어".into(),
            }],
            sources: vec![WebSource {
                url: "https://exam.example/a".into(),
                title: "출제기준".into(),
                is_official: true,
            }],
            found_pages: true,
        }
    }

    #[test]
    fn a_plan_that_was_made_without_a_search_says_so() {
        let (_folder, cli) = fake(LOGGED_IN, &stream(&[INIT, PLAN]));
        let expected = ProposedPlan {
            sources: vec![],
            found_pages: false,
            ..planned()
        };
        assert_eq!(plan_goal(&cli, &Always), Ok(expected));
    }

    #[test]
    fn a_goal_goes_through_stdin_with_the_same_login_check_and_variables_as_a_memo() {
        let record = |name: &str| {
            format!(
                r#"
                printf '%s\0' "$@" > "$folder/{name}-args"
                env | sed 's/=.*//' | sort > "$folder/{name}-env"
                "#
            )
        };
        let status = format!("{}{LOGGED_IN}", record("status"));
        let print = format!("{}cat > \"$folder/stdin\"\n", record("print"));
        let (memo_folder, cli) = fake(&status, &format!("{print}{REPLY}"));
        assert_eq!(tidy(&cli, &memo("a")), Ok(titled("치과")));
        let (goal_folder, cli) = fake(
            &status,
            &format!("{print}{}", stream(&[INIT, SEARCHED, PLAN])),
        );
        assert_eq!(plan_goal(&cli, &Cancellable::default()), Ok(planned()));

        let recorded = |folder: &TempDir, name| {
            let path = folder.path().join(name);
            fs::read_to_string(path).unwrap()
        };
        let input: Value = serde_json::from_str(&recorded(&goal_folder, "stdin")).unwrap();
        assert_eq!(input["goal"], "영어 시험");

        let args = |folder, name| -> Vec<String> {
            let args = recorded(folder, name);
            let mut args: Vec<_> = args.split('\0').map(str::to_owned).collect();
            // The only part that differs between two calls is the name of a temporary folder.
            let settings = args.iter().position(|arg| arg == "--settings").unwrap() + 1;
            let mut value: Value = serde_json::from_str(&args[settings]).unwrap();
            assert!(value["env"]["ANTHROPIC_CONFIG_DIR"].is_string());
            value["env"]["ANTHROPIC_CONFIG_DIR"] = "".into();
            args[settings] = value.to_string();
            args
        };
        let status_args = |folder| args(folder, "status-args");
        assert_eq!(status_args(&goal_folder), status_args(&memo_folder));
        let mut expected = args(&memo_folder, "print-args");
        for (name, value) in [
            ("--tools", "WebSearch".to_owned()),
            ("--output-format", "stream-json".to_owned()),
            ("--json-schema", goal_ai::schema().to_string()),
            ("--system-prompt", goal_ai::INSTRUCTIONS.to_owned()),
        ] {
            let index = expected.iter().position(|arg| arg == name).unwrap();
            expected[index + 1] = value;
        }
        let more = ["--verbose", "--allowedTools", "WebSearch"].map(str::to_owned);
        // Before the end of the last argument.
        expected.splice(expected.len() - 1..expected.len() - 1, more);
        assert_eq!(args(&goal_folder, "print-args"), expected);
        for name in ["status-env", "print-env"] {
            assert_eq!(recorded(&goal_folder, name), recorded(&memo_folder, name));
        }
    }

    /// The calls that need only the user's request. They return the error of the call.
    type Call = fn(&ClaudeCli, &dyn Permission) -> Option<AiError>;
    const CALLS: [Call; 2] = [
        |cli, permission| plan_goal(cli, permission).err(),
        |cli, permission| find_exam_dates(cli, permission).err(),
    ];

    #[test]
    fn a_goal_or_an_exam_is_not_sent_without_a_subscription_or_with_a_custom_configuration() {
        for call in CALLS {
            let print = "touch \"$folder/sent\"";
            let status = r#"echo '{"authMethod":"api_key"}'"#;
            let (folder, cli) = fake(status, print);
            let refused = call(&cli, &Cancellable::default());
            assert_eq!(refused, Some(AiError::NotSubscription));
            assert!(!folder.path().join("sent").exists());

            let (folder, cli) = fake(LOGGED_IN, print);
            let config = folder.path().join("config.json");
            fs::write(&config, r#"{"env":{"SOME_VARIABLE":"1"}}"#).unwrap();
            let refused = call(&cli, &Cancellable::default());
            assert_eq!(refused, Some(AiError::CustomEnvironment(config)));
            assert!(!folder.path().join("sent").exists());
        }
    }

    #[test]
    fn the_user_can_cancel_a_goal_or_an_exam_call_at_any_time() {
        let hang = "echo $$ > \"$folder/id\"; mv \"$folder/id\" \"$folder/own\"; sleep 600";
        let print = format!("touch \"$folder/sent\"\n{hang}");
        let cases = [(hang, false), (LOGGED_IN, true)];
        for (call, (status, is_sent)) in
            CALLS.iter().flat_map(|call| cases.map(|case| (call, case)))
        {
            let (folder, cli) = fake(status, &print);
            let own = folder.path().join("own");
            let permission = Cancellable::default();
            thread::scope(|scope| {
                let call = scope.spawn(|| call(&cli, &permission));
                let deadline = Instant::now() + Duration::from_secs(10);
                while !own.exists() {
                    assert!(Instant::now() < deadline);
                    thread::yield_now();
                }
                permission.clone().cancel();
                assert_eq!(call.join().unwrap(), Some(AiError::Cancelled));
            });
            assert!(is_gone(&own));
            assert_eq!(folder.path().join("sent").exists(), is_sent);
        }
    }

    /// The result of an answer with one entry for each of these sources.
    fn exam_result(sources: &[&str]) -> String {
        let entries = sources.iter().map(|url| {
            json!({
                "kind": "exam",
                "title": url,
                "start": "2026-04-18",
                "end": null,
                "timeZone": null,
                "sourceUrl": url,
                "sourceTitle": "시험일정",
                "isOfficial": true,
            })
        });
        let answer = json!({
            "status": "found",
            "exam": "정보처리기사",
            "candidates": [],
            "entries": entries.collect::<Vec<_>>(),
        });
        json!({ "type": "result", "is_error": false, "structured_output": answer }).to_string()
    }

    fn find_exam_dates(cli: &ClaudeCli, permission: &dyn Permission) -> Result<ExamDates, AiError> {
        let now: DateTime<Utc> = "2026-03-10T00:00:00Z".parse().unwrap();
        let request = ExamRequest::new("정보처리기사", &now).unwrap();
        cli.find_exam_dates(&request, permission)
    }

    /// The sources of the entries that were taken.
    fn sources(cli: &ClaudeCli) -> Result<Vec<String>, AiError> {
        match find_exam_dates(cli, &Always)? {
            ExamDates::Found { entries, .. } => {
                Ok(entries.into_iter().map(|entry| entry.source.url).collect())
            }
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn a_goal_or_an_exam_call_gets_only_the_search_and_a_memo_no_tool() {
        let record = r#"
            printf '%s\0' "$@" > "$folder/args"
            env | sed 's/=.*//' | sort > "$folder/env"
            cat > "$folder/stdin"
        "#;
        let exam = [INIT, SEARCHED, &exam_result(&["https://exam.example/a"])];
        let (memo_schema, goal_schema) = (ai::schema().to_string(), goal_ai::schema().to_string());
        let exam_schema = exam_ai::schema().to_string();
        let note_schema = note_ai::schema().to_string();
        type Check = fn(&ClaudeCli);
        let asked: Check = |cli| {
            let question =
                NoteQuestion::new("언제?", &[memo("금요일")], "2026-03-10".parse().unwrap())
                    .unwrap();
            let answer = cli.ask_notes(&question, &Always).unwrap();
            assert_eq!(answer.text, "금요일 [[1]]");
        };
        let tidied: Check = |cli| assert_eq!(tidy(cli, &memo("a")), Ok(titled("치과")));
        let planned: Check = |cli| assert_eq!(plan_goal(cli, &Always), Ok(planned()));
        let searched: Check =
            |cli| assert_eq!(sources(cli), Ok(vec!["https://exam.example/a".into()]));
        let web = ["--verbose", "--allowedTools", "WebSearch"];
        let mut environments = Vec::new();
        let goal_input = json!({
            "today": "2026-03-10",
            "weekday": "Tuesday",
            "goal": "영어 시험",
            "end": "2026-03-15",
            "weeks": [{ "number": 1, "start": "2026-03-09", "end": "2026-03-15" }],
        });
        let exam_input = json!({ "exam": "정보처리기사", "today": "2026-03-10" });
        for (reply, check, tools, format, schema, instructions, more, input) in [
            (
                REPLY.into(),
                tidied,
                "",
                "json",
                memo_schema,
                ai::INSTRUCTIONS,
                &[][..],
                None,
            ),
            (
                r#"echo '{"is_error":false,"structured_output":{"isFound":true,"answer":"금요일 [[1]]"}}'"#.into(),
                asked,
                "",
                "json",
                note_schema,
                note_ai::INSTRUCTIONS,
                &[][..],
                None,
            ),
            (
                stream(&[INIT, SEARCHED, PLAN]),
                planned,
                "WebSearch",
                "stream-json",
                goal_schema,
                goal_ai::INSTRUCTIONS,
                &web[..],
                Some(goal_input),
            ),
            (
                stream(&exam),
                searched,
                "WebSearch",
                "stream-json",
                exam_schema,
                exam_ai::INSTRUCTIONS,
                &web[..],
                Some(exam_input),
            ),
        ] {
            let (folder, cli) = fake(LOGGED_IN, &format!("{record}\n{reply}"));
            check(&cli);
            let recorded = |name| fs::read_to_string(folder.path().join(name)).unwrap();
            let args = recorded("args");
            let mut args: Vec<_> = args.trim_end_matches('\0').split('\0').collect();
            let settings: Value = serde_json::from_str(args.remove(3)).unwrap();
            let variables = settings["env"].as_object().unwrap();
            assert_eq!(variables["CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"], "1");
            let names: Vec<_> = variables.keys().cloned().collect();
            environments.push((names, recorded("env")));
            let mut expected = vec![
                "--setting-sources",
                "",
                "--settings",
                "--print",
                "--model",
                "sonnet",
                "--tools",
                tools,
                "--strict-mcp-config",
                "--safe-mode",
                "--disable-slash-commands",
                "--no-session-persistence",
                "--output-format",
                format,
                "--json-schema",
                &schema,
                "--system-prompt",
                instructions,
            ];
            expected.extend(more);
            assert_eq!(args, expected);
            if let Some(input) = input {
                let sent: Value = serde_json::from_str(&recorded("stdin")).unwrap();
                assert_eq!(sent, input);
            }
        }
        assert_eq!(environments[0], environments[1]);
        assert_eq!(environments[0], environments[2]);
    }

    #[test]
    fn only_pages_that_the_search_returned_are_sources() {
        // Text that claims to be a search result, and a search that failed.
        let others = r#"{"type":"user","message":{"content":[{"type":"tool_result","content":"Links: [{\"url\":\"https://exam.example/c\"}]"}]},"tool_use_result":{"query":"b","results":["Links: [{\"url\":\"https://exam.example/c\"}]"]}}
{"type":"user","message":{"content":[]},"tool_use_result":"Error: https://exam.example/d"}"#;
        let result = exam_result(&[
            "https://exam.example/a",
            "https://exam.example/b",
            "https://exam.example/c",
            "https://exam.example/d",
        ]);
        let (_folder, cli) = fake(LOGGED_IN, &stream(&[INIT, SEARCHED, others, &result]));
        let known = ["https://exam.example/a", "https://exam.example/b"].map(String::from);
        assert_eq!(sources(&cli), Ok(known.to_vec()));
    }

    #[test]
    fn an_answer_is_refused_if_another_tool_was_there_or_the_tools_are_unknown() {
        let result = exam_result(&["https://exam.example/a"]);
        let bash = r#"{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Bash","input":{}}]}}"#;
        let with_fetch = INIT.replace(r#""WebSearch""#, r#""WebSearch","WebFetch""#);
        let unexpected = AiError::CliFailed("unexpected tool".into());
        for (init, used, expected) in [
            (&*with_fetch, SEARCHED, unexpected.clone()),
            (INIT, bash, unexpected),
            ("", SEARCHED, AiError::UnusableAnswer),
        ] {
            let print = stream(&[init, SEARCHED, used, &result]);
            let (_folder, cli) = fake(LOGGED_IN, &print);
            assert_eq!(sources(&cli), Err(expected.clone()), "{init} {used}");
            let print = stream(&[init, SEARCHED, used, PLAN]);
            let (_folder, cli) = fake(LOGGED_IN, &print);
            assert_eq!(plan_goal(&cli, &Always), Err(expected), "{init} {used}");
        }
    }

    #[test]
    fn a_failed_search_tells_why() {
        let limit = r#"{"type":"result","is_error":true,"api_error":"usage_limit_reached"}"#;
        for (lines, code, expected) in [
            (vec![INIT, limit], 1, AiError::UsageLimit),
            (vec![], 3, AiError::CliFailed("exit status: 3".into())),
            (vec![INIT, SEARCHED], 0, AiError::UnusableAnswer),
        ] {
            let (_folder, cli) = fake(LOGGED_IN, &format!("{}\nexit {code}", stream(&lines)));
            assert_eq!(sources(&cli), Err(expected));
        }
    }

    #[test]
    fn a_search_has_its_own_timeout() {
        let result = exam_result(&["https://exam.example/a"]);
        let (_folder, mut cli) = fake(LOGGED_IN, &stream(&[INIT, SEARCHED, &result]));
        cli.timeout = Duration::ZERO;
        assert_eq!(sources(&cli), Ok(vec!["https://exam.example/a".into()]));
        assert_eq!(tidy(&cli, &memo("a")), Err(AiError::Timeout));
        let (_folder, mut planning) = fake(LOGGED_IN, &stream(&[INIT, SEARCHED, PLAN]));
        planning.timeout = Duration::ZERO;
        assert_eq!(plan_goal(&planning, &Always), Ok(planned()));
        cli.web_timeout = Duration::ZERO;
        assert_eq!(sources(&cli), Err(AiError::Timeout));
    }

    #[test]
    fn a_large_memo_and_a_large_output_do_not_block_each_other() {
        let spaces = "head -c 1000000 /dev/zero | tr '\\0' ' '";
        let print = format!("{spaces}\ncat > \"$folder/stdin\"\n{REPLY}");
        let (folder, cli) = fake(LOGGED_IN, &print);
        let body = "a".repeat(1_000_000);
        assert_eq!(tidy(&cli, &memo(&body)), Ok(titled("치과")));
        let input = fs::read_to_string(folder.path().join("stdin")).unwrap();
        assert!(input.contains(&body));
    }

    #[test]
    fn endless_output_is_cut_off() {
        let (_folder, cli) = fake(LOGGED_IN, "exec yes");
        assert_eq!(tidy(&cli, &memo("a")), Err(AiError::UnusableAnswer));
        assert_eq!(sources(&cli), Err(AiError::UnusableAnswer));
    }

    #[test]
    fn only_a_search_can_print_more_than_a_megabyte() {
        let spaces = "head -c 7000000 /dev/zero | tr '\\0' ' '; echo";
        let result = exam_result(&["https://exam.example/a"]);
        let print = format!("{spaces}\n{}", stream(&[INIT, SEARCHED, &result]));
        let (_folder, cli) = fake(LOGGED_IN, &print);
        assert_eq!(sources(&cli), Ok(vec!["https://exam.example/a".into()]));
        let (_folder, cli) = fake(LOGGED_IN, &format!("{spaces}\n{REPLY}"));
        assert_eq!(tidy(&cli, &memo("a")), Err(AiError::UnusableAnswer));
    }

    #[test]
    fn the_first_executable_file_is_found() {
        let root = TempDir::new().unwrap();
        let folder = |name: &str, mode| {
            let folder = root.path().join(name);
            fs::create_dir(&folder).unwrap();
            let program = folder.join("claude");
            fs::write(&program, "").unwrap();
            fs::set_permissions(&program, fs::Permissions::from_mode(mode)).unwrap();
            folder
        };
        let not_executable = folder("a", 0o644);
        let is_folder = root.path().join("b");
        fs::create_dir_all(is_folder.join("claude")).unwrap();
        let (first, second) = (folder("c", 0o755), folder("d", 0o755));

        let missing = root.path().join("missing");
        let folders = [missing, not_executable, is_folder, first.clone(), second];
        assert_eq!(find_in(folders), Some(first.join("claude")));
        assert_eq!(find_in([PathBuf::from("relative")]), None);
        let home = usual_folders(Some(Path::new("/home/me")));
        assert!(home.contains(&"/home/me/.local/bin".into()));
        assert!(home.contains(&"/opt/homebrew/bin".into()));
    }
}
