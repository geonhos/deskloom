//! Tidies a memo or plans a goal with the Claude Code CLI that the user installed, on the user's
//! subscription. Not for iOS, which cannot start a process.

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
use crate::goal::NewTask;
use crate::goal_ai::{self, PlanRequest};
use crate::memo::Memo;
use crate::tidy::TidyResult;

/// An alias of the CLI for its newest model of this family.
pub const DEFAULT_MODEL: &str = "sonnet";
pub const DEFAULT_TIMEOUT: Duration = Duration::from_secs(120);

/// Real answers have a few kilobytes.
const MAX_OUTPUT: usize = 1024 * 1024;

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

/// Calls block until the CLI is done, up to the timeout, so never make them on the UI thread.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClaudeCli {
    pub program: PathBuf,
    /// An alias or a full model name.
    pub model: String,
    /// For one whole call.
    pub timeout: Duration,
    /// Where the CLI keeps its own configuration. A missing file is fine.
    config_files: Vec<PathBuf>,
}

impl ClaudeCli {
    pub fn new(program: impl Into<PathBuf>) -> Self {
        Self {
            program: program.into(),
            model: DEFAULT_MODEL.to_owned(),
            timeout: DEFAULT_TIMEOUT,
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
        let answer = self.ask(ai::INSTRUCTIONS, &ai::schema(), input, permission)?;
        ai::parse_answer(&answer)
    }

    /// Sends the goal and its tasks to Anthropic like [`Self::tidy`], and returns the proposed
    /// tasks. Saves nothing.
    pub fn plan_goal(
        &self,
        request: &PlanRequest,
        permission: &dyn Permission,
    ) -> Result<Vec<NewTask>, AiError> {
        let input = request.input().to_owned();
        let schema = goal_ai::schema();
        let answer = self.ask(goal_ai::INSTRUCTIONS, &schema, input, permission)?;
        request.parse_answer(&answer)
    }

    /// One whole call, with every check before it. Text of the user belongs only in `input`, because
    /// other processes may see `instructions` and `schema`.
    fn ask(
        &self,
        instructions: &'static str,
        schema: &Value,
        input: String,
        permission: &dyn Permission,
    ) -> Result<Value, AiError> {
        if self.config_files.is_empty() {
            let message = "unknown configuration folder";
            return Err(AiError::CliFailed(message.into()));
        }
        self.config_files
            .iter()
            .try_for_each(|path| check_config(path))?;
        let deadline = Instant::now() + self.timeout;
        let folders = Folders::new().map_err(|error| failed("temporary folder", &error))?;

        let mut status = self.command(&folders);
        status.args(["auth", "status"]);
        let child = start(&mut status)?;
        let (_, output) = finish(child, String::new(), deadline, permission)?;
        check_login(&output)?;

        let mut print = self.command(&folders);
        print
            .args(["--print", "--model", &self.model])
            .args(["--tools", "", "--strict-mcp-config"])
            .args(["--safe-mode", "--disable-slash-commands"])
            .args(["--no-session-persistence", "--output-format", "json"])
            .args(["--json-schema", &schema.to_string()])
            .args(["--system-prompt", instructions]);
        let mut child = None;
        permission.send(&mut || child = Some(start(&mut print)))?;
        let child = child.unwrap_or_else(|| Err(AiError::CliFailed("not started".into())))?;
        let (status, output) = finish(child, input, deadline, permission)?;
        answer(status, &output)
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
    permission: &dyn Permission,
) -> Result<(ExitStatus, Vec<u8>), AiError> {
    let result = exchange(&mut child, input, deadline, permission);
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
        let read = stdout.take(MAX_OUTPUT as u64 + 1).read_to_end(&mut output);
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
    if output.len() > MAX_OUTPUT {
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

/// The structured answer in the JSON that the CLI printed. A failed request is in there too.
fn answer(status: ExitStatus, output: &[u8]) -> Result<Value, AiError> {
    let mut output: Value = serde_json::from_slice(output).unwrap_or_default();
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

#[cfg(test)]
mod tests {
    use std::os::unix::fs::symlink;

    use rustix::io::Errno;
    use rustix::process::test_kill_process;

    use super::*;
    use crate::ai::Cancellable;
    use crate::gate::AiGate;
    use crate::goal::GoalDetails;
    use crate::memo::MemoStore;
    use crate::todo::Day;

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

    const PLAN: &str = r#"echo '{"structured_output":{"tasks":[{"week":1,"title":"단어"}]}}'"#;

    /// For one week.
    fn plan_goal(cli: &ClaudeCli, permission: &dyn Permission) -> Result<Vec<NewTask>, AiError> {
        let details = GoalDetails {
            title: "영어 시험".into(),
            end: Day::parse("2026-03-15").unwrap(),
            hours_per_week: None,
            notes: Some("주말만 가능".into()),
        };
        let today = "2026-03-10".parse().unwrap();
        let request = PlanRequest::new(&details, &[], today).unwrap();
        cli.plan_goal(&request, permission)
    }

    fn planned() -> Vec<NewTask> {
        vec![NewTask {
            week: Day::parse("2026-03-09").unwrap(),
            title: "단어".into(),
        }]
    }

    #[test]
    fn a_goal_goes_through_stdin_with_the_same_arguments_and_variables_as_a_memo() {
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
        let (goal_folder, cli) = fake(&status, &format!("{print}{PLAN}"));
        assert_eq!(plan_goal(&cli, &Cancellable::default()), Ok(planned()));

        let recorded = |folder: &TempDir, name| {
            let path = folder.path().join(name);
            fs::read_to_string(path).unwrap()
        };
        let input: Value = serde_json::from_str(&recorded(&goal_folder, "stdin")).unwrap();
        assert_eq!(input["goal"], "영어 시험");
        assert_eq!(input["notes"], "주말만 가능");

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
            ("--json-schema", goal_ai::schema().to_string()),
            ("--system-prompt", goal_ai::INSTRUCTIONS.to_owned()),
        ] {
            let index = expected.iter().position(|arg| arg == name).unwrap();
            expected[index + 1] = value;
        }
        assert_eq!(args(&goal_folder, "print-args"), expected);
        for name in ["status-env", "print-env"] {
            assert_eq!(recorded(&goal_folder, name), recorded(&memo_folder, name));
        }
    }

    #[test]
    fn a_goal_is_not_sent_without_a_subscription_or_with_a_custom_configuration() {
        let print = format!("touch \"$folder/sent\"\n{PLAN}");
        let status = r#"echo '{"authMethod":"api_key"}'"#;
        let (folder, cli) = fake(status, &print);
        let refused = plan_goal(&cli, &Cancellable::default());
        assert_eq!(refused, Err(AiError::NotSubscription));
        assert!(!folder.path().join("sent").exists());

        let (folder, cli) = fake(LOGGED_IN, &print);
        let config = folder.path().join("config.json");
        fs::write(&config, r#"{"env":{"SOME_VARIABLE":"1"}}"#).unwrap();
        let refused = plan_goal(&cli, &Cancellable::default());
        assert_eq!(refused, Err(AiError::CustomEnvironment(config)));
        assert!(!folder.path().join("sent").exists());
    }

    #[test]
    fn the_user_can_cancel_a_goal_call_at_any_time() {
        let hang = "echo $$ > \"$folder/id\"; mv \"$folder/id\" \"$folder/own\"; sleep 600";
        let print = format!("touch \"$folder/sent\"\n{hang}");
        for (status, is_sent) in [(hang, false), (LOGGED_IN, true)] {
            let (folder, cli) = fake(status, &print);
            let own = folder.path().join("own");
            let permission = Cancellable::default();
            thread::scope(|scope| {
                let call = scope.spawn(|| plan_goal(&cli, &permission));
                let deadline = Instant::now() + Duration::from_secs(10);
                while !own.exists() {
                    assert!(Instant::now() < deadline);
                    thread::yield_now();
                }
                permission.clone().cancel();
                assert_eq!(call.join().unwrap(), Err(AiError::Cancelled));
            });
            assert!(is_gone(&own));
            assert_eq!(folder.path().join("sent").exists(), is_sent);
        }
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
