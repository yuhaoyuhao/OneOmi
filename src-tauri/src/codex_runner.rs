//! 本机 Codex CLI 的受限执行器。
//!
//! 「选区问答」（`reading_ai`）和「全文理解检查」（`knowledge_ai`）都通过这里
//! 调用 Codex，不各自管理子进程：
//! - 一次请求 = 一个 requestId 租约（`reserve_request` / `release_request`），
//!   取消命令按 requestId 找到租约并真实终止子进程；
//! - 一次会话 = `CodexSession`：一个一次性临时目录 + 输出 schema，可在其中
//!   连续执行多轮，每轮开始前会清掉上一轮的 answer 文件；
//! - Codex 使用只读沙箱，关闭工具、插件、浏览器和宿主技能发现，不拼 shell 字符串；
//! - 可执行文件是 seam：生产走 `CodexSession::open`（探测本机 codex），
//!   测试走 `CodexSession::with_executable`（假 CLI 脚本）。

use crate::proc::{self, ChildOutcome, PIPE_JOIN_TIMEOUT};
use std::ffi::OsString;
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{self, Receiver};
use std::sync::{Arc, OnceLock};
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const CODEX_TIMEOUT: Duration = Duration::from_secs(240);
const CODEX_PROBE_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_ANSWER_BYTES: usize = 2 * 1024 * 1024;
const MAX_REQUEST_ID_CHARS: usize = 128;
const MAX_DRAIN_STDERR: usize = 256 * 1024;
const MAX_JSONL_LINE_BYTES: usize = 256 * 1024;

/// 一次 Codex 请求的取消标记与子进程槽位。
pub(crate) type RequestState = proc::CancellableChild;

static NEXT_TEMP_ID: AtomicU64 = AtomicU64::new(1);

static REQUESTS: OnceLock<proc::RequestRegistry<RequestState>> = OnceLock::new();

fn requests() -> &'static proc::RequestRegistry<RequestState> {
    REQUESTS.get_or_init(proc::RequestRegistry::new)
}

pub(crate) fn reserve_request(request_id: &str) -> Result<Arc<RequestState>, String> {
    requests().reserve(request_id, RequestState::new, "相同 requestId 的任务仍在运行")
}

pub(crate) fn release_request(request_id: &str) {
    requests().release(request_id);
}

/// 真实取消：设置取消标记，kill 子进程并 wait。请求尚未登记时留下「启动前
/// 取消」标记，返回该标记是否生效。会阻塞到子进程结束，调用方应放在
/// blocking pool 里。
pub(crate) fn cancel_request(request_id: &str) -> bool {
    requests().cancel(request_id, |state| state.cancel())
}

/// 应用退出时同步终止所有仍在运行的 Codex 子进程，并等待其结束。
/// worker 会在随后自行释放 requestId；这里不直接清空登记表，避免与 worker
/// 的 finally 竞态，也覆盖了「子进程尚未完成 spawn」的窗口。
pub fn cancel_all() {
    for state in requests().active_states() {
        state.cancel();
    }
}

/// `codex` 候选顺序固定：先走 PATH，再走常见的 macOS 用户安装位置。
#[cfg(not(windows))]
fn codex_candidates() -> Vec<PathBuf> {
    let mut out = vec![PathBuf::from("codex")];
    out.push(PathBuf::from("/usr/local/bin/codex"));
    out.push(PathBuf::from("/opt/homebrew/bin/codex"));
    if let Some(home) = std::env::var_os("HOME") {
        out.push(PathBuf::from(home).join(".local/bin/codex"));
    }
    out
}

/// Windows：`Command::new("codex")` 只会在 PATH 里找 `codex.exe`。
/// `npm install -g` 装出来的是 `codex.cmd`，必须写出完整路径才能启动。
#[cfg(windows)]
fn codex_candidates() -> Vec<PathBuf> {
    let mut out = vec![PathBuf::from("codex")];
    let mut directories = Vec::new();
    if let Some(path) = std::env::var_os("PATH") {
        directories.extend(std::env::split_paths(&path));
    }
    directories.extend(windows_npm_dir());
    for directory in directories {
        let candidate = directory.join("codex.cmd");
        if !out.contains(&candidate) {
            out.push(candidate);
        }
    }
    out
}

/// npm 全局安装目录：`%APPDATA%\npm`。
#[cfg(windows)]
fn windows_npm_dir() -> Option<PathBuf> {
    std::env::var_os("APPDATA").map(|appdata| PathBuf::from(appdata).join("npm"))
}

/// GUI 启动时通常没有 shell 的完整 PATH。保留现有 PATH，并补上 codex
/// 和其 `/usr/bin/env node` shebang 可能需要的系统路径；不读取任何 shell rc。
fn enhanced_path() -> Option<OsString> {
    let mut paths = Vec::new();
    if let Some(existing) = std::env::var_os("PATH") {
        paths.extend(std::env::split_paths(&existing));
    }
    let mut append = |path: PathBuf| {
        if !paths.iter().any(|existing| existing == &path) {
            paths.push(path);
        }
    };
    #[cfg(windows)]
    if let Some(npm) = windows_npm_dir() {
        append(npm);
    }
    #[cfg(not(windows))]
    {
        append(PathBuf::from("/usr/local/bin"));
        append(PathBuf::from("/opt/homebrew/bin"));
        if let Some(home) = std::env::var_os("HOME") {
            append(PathBuf::from(home).join(".local/bin"));
        }
        append(PathBuf::from("/usr/bin"));
        append(PathBuf::from("/bin"));
    }
    std::env::join_paths(paths).ok()
}

pub(crate) fn apply_enhanced_path(command: &mut Command) {
    if let Some(path) = enhanced_path() {
        command.env("PATH", path);
    }
}

#[derive(Clone, Debug)]
pub(crate) struct CodexProbe {
    pub(crate) executable: PathBuf,
    pub(crate) version: String,
}

/// 只探测版本可执行，不尝试判断登录状态。
pub(crate) fn probe_codex() -> Option<CodexProbe> {
    for candidate in codex_candidates() {
        let mut version_command = Command::new(&candidate);
        apply_enhanced_path(&mut version_command);
        let Ok(output) = proc::run_captured(version_command.arg("--version"), CODEX_PROBE_TIMEOUT, 4096) else {
            continue;
        };
        if !output.status.success() {
            continue;
        }
        let raw = String::from_utf8_lossy(&output.stdout);
        let version = raw
            .lines()
            .find(|line| !line.trim().is_empty())
            .map(sanitize_status_line)
            .filter(|line| !line.is_empty())
            .unwrap_or_else(|| "未知版本".into());
        return Some(CodexProbe {
            executable: candidate,
            version,
        });
    }
    None
}

fn sanitize_status_line(line: &str) -> String {
    line.chars()
        .filter(|c| !c.is_control())
        .take(128)
        .collect::<String>()
        .trim()
        .to_string()
}

pub(crate) fn validate_request_id(request_id: &str) -> Result<(), String> {
    if request_id.is_empty() || request_id.chars().count() > MAX_REQUEST_ID_CHARS {
        return Err("requestId 长度必须在 1..=128 个字符之间".into());
    }
    if !request_id
        .bytes()
        .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
    {
        return Err("requestId 只能含字母、数字、点、下划线与连字符".into());
    }
    Ok(())
}

/// Conservative application-visible token estimate. ASCII runs approximate
/// one token per four characters; CJK code points and punctuation use one,
/// while other non-ASCII code points (for example emoji) use two. This is
/// only a material-budget estimate; the CLI usage event remains authoritative
/// for service-side input/output accounting.
pub(crate) fn estimate_visible_tokens(text: &str) -> usize {
    let mut tokens = 0usize;
    let mut ascii_run = 0usize;
    for character in text.chars() {
        if character.is_ascii() {
            ascii_run += 1;
            continue;
        }
        tokens = tokens.saturating_add(ascii_run.saturating_add(3) / 4);
        ascii_run = 0;
        tokens = tokens.saturating_add(if is_cjk_or_cjk_punctuation(character) { 1 } else { 2 });
    }
    tokens.saturating_add(ascii_run.saturating_add(3) / 4).max(1)
}

fn is_cjk_or_cjk_punctuation(character: char) -> bool {
    matches!(
        character as u32,
        0x2E80..=0x2EFF
            | 0x3000..=0x303F
            | 0x3040..=0x30FF
            | 0x3100..=0x312F
            | 0x3130..=0x318F
            | 0x31A0..=0x31BF
            | 0x3400..=0x4DBF
            | 0x4E00..=0x9FFF
            | 0xA960..=0xA97F
            | 0xAC00..=0xD7FF
            | 0xF900..=0xFAFF
            | 0xFE30..=0xFE4F
            | 0xFF00..=0xFFEF
            | 0x20000..=0x2FA1F
    )
}


/// prompt 里只出现来源文件名，不出现完整路径。
pub(crate) fn source_basename(path: &str) -> String {
    path.replace('\\', "/")
        .rsplit('/')
        .find(|name| !name.is_empty())
        .unwrap_or("未命名来源")
        .to_string()
}

/// 一次会话：一个临时目录和一份输出 schema，可连续执行多轮。
pub(crate) struct CodexSession {
    executable: PathBuf,
    temp: OwnedTempDir,
}

impl CodexSession {
    /// 探测本机 codex 后开会话。
    pub(crate) fn open(schema: &str) -> Result<Self, String> {
        let probe = probe_codex().ok_or_else(|| "未找到可执行的本机 Codex CLI".to_string())?;
        Self::with_executable(probe.executable, schema)
    }

    /// 指定可执行文件开会话；测试用它接入假 CLI。
    pub(crate) fn with_executable(executable: PathBuf, schema: &str) -> Result<Self, String> {
        let temp = OwnedTempDir::new()?;
        fs::write(temp.path.join("schema.json"), schema.as_bytes())
            .map_err(|_| "写入 Codex 输出 schema 失败".to_string())?;
        Ok(Self { executable, temp })
    }

    pub(crate) fn run(&self, prompt: &str, state: &Arc<RequestState>) -> Result<CodexExecution, String> {
        execute_codex_with_timeout(&self.executable, &self.temp, prompt, state, CODEX_TIMEOUT)
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct CodexUsage {
    pub(crate) input_tokens: usize,
    pub(crate) output_tokens: usize,
    pub(crate) cached_input_tokens: usize,
    pub(crate) cache_write_input_tokens: Option<usize>,
    pub(crate) reasoning_output_tokens: Option<usize>,
}

#[derive(Debug)]
pub(crate) struct CodexExecution {
    pub(crate) answer: String,
    pub(crate) usage: Option<CodexUsage>,
}

fn execute_codex_with_timeout(
    executable: &Path,
    temp: &OwnedTempDir,
    prompt: &str,
    state: &Arc<RequestState>,
    timeout: Duration,
) -> Result<CodexExecution, String> {
    if state.is_cancelled() {
        return Err("阅读分析已取消".into());
    }
    let answer_path = temp.path.join("answer.json");
    match fs::remove_file(&answer_path) {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(_) => return Err("清理上一轮 Codex 阅读分析结果失败".into()),
    }

    // 直接传 executable 和参数，绝不拼 shell 字符串。
    let mut command = Command::new(executable);
    command
        .arg("exec")
        .arg("--ignore-user-config")
        .arg("--ignore-rules")
        .arg("--ephemeral")
        .arg("--skip-git-repo-check")
        .arg("--sandbox")
        .arg("read-only")
        .arg("-C")
        .arg(&temp.path)
        .arg("--json")
        .arg("--output-schema")
        .arg("schema.json")
        .arg("--output-last-message")
        .arg("answer.json")
        .arg("--disable")
        .arg("shell_tool")
        .arg("--disable")
        .arg("apps")
        .arg("--disable")
        .arg("plugins")
        .arg("--disable")
        .arg("hooks")
        .arg("--disable")
        .arg("multi_agent")
        .arg("--disable")
        .arg("browser_use")
        .arg("--disable")
        .arg("computer_use")
        .arg("--disable")
        .arg("in_app_browser")
        .arg("--disable")
        .arg("skill_search")
        .arg("--enable")
        .arg("skip_host_skill_discovery")
        .arg("-c")
        .arg(r#"web_search="disabled""#)
        .arg("-c")
        .arg("project_doc_max_bytes=0")
        .arg("-c")
        .arg(r#"model_reasoning_effort="low""#)
        .arg("-c")
        .arg("suppress_unstable_features_warning=true")
        .arg("-")
        .current_dir(&temp.path)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    apply_enhanced_path(&mut command);

    let proc::ChildPipes { stdin, stdout, stderr } = state.spawn(&mut command).map_err(|failure| match failure {
        proc::SpawnFailure::Cancelled => "阅读分析已取消".to_string(),
        proc::SpawnFailure::Io(_) => "启动本机 Codex CLI 失败".to_string(),
    })?;
    let stdout_drain = stdout.map(|pipe| drain_jsonl(pipe, MAX_JSONL_LINE_BYTES));
    let stderr_drain = stderr.map(|pipe| proc::drain_bounded(pipe, MAX_DRAIN_STDERR));
    let stdin_writer = stdin.map(|input| write_prompt(input, prompt.to_owned()));

    let status = state.wait(timeout);
    let stdout_result = join_jsonl_drain(stdout_drain);
    let stderr_result = proc::join_drain(stderr_drain, PIPE_JOIN_TIMEOUT);
    let prompt_written = stdin_writer.map(join_writer).unwrap_or(true);
    match status {
        ChildOutcome::Cancelled => Err("阅读分析已取消".into()),
        ChildOutcome::TimedOut => Err("阅读分析超过 240 秒，已终止".into()),
        ChildOutcome::Failed(_) => Err(classify_cli_failure(&stderr_result)),
        ChildOutcome::Exited(status) if !status.success() => {
            Err(classify_cli_failure(&stderr_result))
        }
        ChildOutcome::Exited(_) if state.is_cancelled() => {
            Err("阅读分析已取消".into())
        }
        // CLI 正常退出却没读完 prompt：答案不能当作针对完整请求的结果。
        ChildOutcome::Exited(_) if !prompt_written => Err("写入 Codex 阅读请求失败".into()),
        ChildOutcome::Exited(_) => {
            let metadata = fs::metadata(&answer_path)
                .map_err(|_| "Codex 未生成阅读分析结果".to_string())?;
            if metadata.len() > MAX_ANSWER_BYTES as u64 {
                return Err("Codex 阅读分析结果超过大小上限".into());
            }
            let answer = fs::read_to_string(answer_path)
                .map_err(|_| "读取 Codex 阅读分析结果失败".to_string())?;
            Ok(CodexExecution {
                answer,
                usage: stdout_result.usage,
            })
        }
    }
}

/// stdin 写入放在独立线程，让它和子进程一样受超时与取消约束：CLI 不读 stdin
/// 时 pipe 写满会阻塞，直到子进程被 kill、读端关闭，写端才以 EPIPE 退出。
fn write_prompt(mut input: ChildStdin, prompt: String) -> Receiver<bool> {
    let (sender, receiver) = mpsc::channel();
    thread::spawn(move || {
        let written = input.write_all(prompt.as_bytes()).is_ok();
        // drop stdin，向 CLI 发送 EOF，避免它继续等待输入。
        drop(input);
        let _ = sender.send(written);
    });
    receiver
}

/// 写线程没在限时内收尾（读端被孙进程持有）时按已写入处理，交给退出码和
/// answer 文件判断。
fn join_writer(writer: Receiver<bool>) -> bool {
    writer.recv_timeout(PIPE_JOIN_TIMEOUT).unwrap_or(true)
}

#[derive(Debug, Default)]
struct JsonlDrainResult {
    usage: Option<CodexUsage>,
}

fn parse_usage_line(line: &[u8]) -> Option<CodexUsage> {
    let value: serde_json::Value = serde_json::from_slice(line).ok()?;
    if value.get("type").and_then(serde_json::Value::as_str) != Some("turn.completed") {
        return None;
    }
    let usage = value.get("usage")?.as_object()?;
    let input_tokens = usage.get("input_tokens")?.as_u64()?.try_into().ok()?;
    let output_tokens = usage.get("output_tokens")?.as_u64()?.try_into().ok()?;
    let cached_input_tokens = usage
        .get("cached_input_tokens")?
        .as_u64()?
        .try_into()
        .ok()?;
    let optional_count = |name: &str| {
        usage
            .get(name)
            .and_then(serde_json::Value::as_u64)
            .and_then(|value| value.try_into().ok())
    };
    Some(CodexUsage {
        input_tokens,
        output_tokens,
        cached_input_tokens,
        cache_write_input_tokens: optional_count("cache_write_input_tokens"),
        reasoning_output_tokens: optional_count("reasoning_output_tokens"),
    })
}

/// Read stdout as JSONL records instead of keeping a prefix-sized byte
/// buffer. Oversized or malformed records are discarded while draining
/// continues, so a valid usage record at EOF is still retained.
fn drain_jsonl<R>(reader: R, max_line_bytes: usize) -> Receiver<JsonlDrainResult>
where
    R: Read + Send + 'static,
{
    let (sender, receiver) = mpsc::channel();
    thread::spawn(move || {
        let mut reader = BufReader::new(reader);
        let mut line = Vec::with_capacity(max_line_bytes.min(8192));
        let mut discarding = false;
        let mut result = JsonlDrainResult::default();
        loop {
            let (take, ended) = match reader.fill_buf() {
                Ok(buffer) if buffer.is_empty() => (0, true),
                Ok(buffer) => {
                    let newline = buffer.iter().position(|byte| *byte == b'\n');
                    let take = newline.map(|index| index + 1).unwrap_or(buffer.len());
                    (take, newline.is_some())
                }
                Err(_) => (0, true),
            };
            if ended && take == 0 {
                if !discarding && !line.is_empty() && result.usage.is_none() {
                    result.usage = parse_usage_line(&line);
                }
                break;
            }
            let buffer = match reader.fill_buf() {
                Ok(buffer) => buffer,
                Err(_) => break,
            };
            if !discarding {
                if line.len().saturating_add(take) <= max_line_bytes {
                    line.extend_from_slice(&buffer[..take]);
                } else {
                    discarding = true;
                }
            }
            reader.consume(take);
            if ended {
                if !discarding && result.usage.is_none() {
                    result.usage = parse_usage_line(&line);
                }
                line.clear();
                discarding = false;
            }
        }
        let _ = sender.send(result);
    });
    receiver
}

fn join_jsonl_drain(handle: Option<Receiver<JsonlDrainResult>>) -> JsonlDrainResult {
    handle
        .and_then(|drain| drain.recv_timeout(PIPE_JOIN_TIMEOUT).ok())
        .unwrap_or_default()
}

/// 只根据有限 stderr 的关键词分类失败，不把 CLI 原文回传给前端。
fn classify_cli_failure(stderr: &[u8]) -> String {
    let text = String::from_utf8_lossy(stderr).to_ascii_lowercase();
    if ["login", "auth", "unauthorized", "sign in", "未登录", "认证"]
        .iter()
        .any(|keyword| text.contains(keyword))
    {
        return "Codex 认证失败，请检查本机登录状态".into();
    }
    if ["quota", "rate limit", "rate_limit", "too many requests", "额度", "限流"]
        .iter()
        .any(|keyword| text.contains(keyword))
    {
        return "Codex 额度或速率限制".into();
    }
    if ["network", "connection", "connect", "timeout", "timed out", "网络", "连接"]
        .iter()
        .any(|keyword| text.contains(keyword))
    {
        return "Codex 网络连接失败".into();
    }
    "Codex 阅读分析进程失败".into()
}

struct OwnedTempDir {
    path: PathBuf,
}

impl OwnedTempDir {
    fn new() -> Result<Self, String> {
        let base = std::env::temp_dir();
        for _ in 0..32 {
            let sequence = NEXT_TEMP_ID.fetch_add(1, Ordering::Relaxed);
            let now = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|duration| duration.as_nanos())
                .unwrap_or(0);
            let path = base.join(format!(
                "oneomi-reading-ai-{}-{sequence}-{now}",
                std::process::id()
            ));
            match fs::create_dir(&path) {
                Ok(()) => return Ok(Self { path }),
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
                Err(_) => return Err("创建阅读分析临时目录失败".into()),
            }
        }
        Err("创建阅读分析临时目录失败".into())
    }
}

impl Drop for OwnedTempDir {
    fn drop(&mut self) {
        // 该目录只由 OwnedTempDir 创建，且从未接受用户路径，因此只清理它本身。
        let _ = fs::remove_dir_all(&self.path);
    }
}

/// 供 `reading_ai` / `knowledge_ai` 的测试接入假 CLI。
/// 假 CLI 是 `#!/bin/sh` 脚本，只在 Unix 上提供。
#[cfg(test)]
pub(crate) mod test_support {
    use super::*;

    #[cfg(unix)]
    pub(crate) fn fake_cli(script: &str) -> PathBuf {
        use std::os::unix::fs::PermissionsExt;
        let path = std::env::temp_dir().join(format!(
            "oneomi-fake-codex-{}-{}",
            std::process::id(),
            NEXT_TEMP_ID.fetch_add(1, Ordering::Relaxed)
        ));
        fs::write(&path, script).unwrap();
        let mut permissions = fs::metadata(&path).unwrap().permissions();
        permissions.set_mode(0o700);
        fs::set_permissions(&path, permissions).unwrap();
        path
    }

    pub(crate) fn fake_state() -> Arc<RequestState> {
        Arc::new(RequestState::new())
    }

    /// 写出固定 answer 的假 CLI。`answer` 必须是不含单引号的 JSON 文本。
    #[cfg(unix)]
    pub(crate) fn fake_cli_answering(answer: &str) -> PathBuf {
        fake_cli(&format!(
            "#!/bin/sh\ncat >/dev/null\nprintf '%s' '{answer}' > answer.json\n"
        ))
    }
}

#[cfg(test)]
mod tests {
    #[cfg(unix)]
    use super::test_support::{fake_cli, fake_state};
    use super::*;
    use std::fs::OpenOptions;
    #[cfg(unix)]
    use std::time::Instant;

    #[cfg(unix)]
    const SCHEMA: &str = "{}";

    #[cfg(unix)]
    fn session(executable: &Path) -> CodexSession {
        CodexSession::with_executable(executable.to_path_buf(), SCHEMA).unwrap()
    }

    // 假 CLI 是 /bin/sh 脚本。
    #[cfg(unix)]
    #[test]
    fn jsonl_usage_after_large_stdout_is_retained_without_double_counting() {
        let executable = fake_cli(
            r##"#!/bin/sh
cat >/dev/null
dd if=/dev/zero bs=1024 count=2048 2>/dev/null
printf '\n'
printf '%s\n' '{"type":"turn.completed","usage":{"input_tokens":23186,"cached_input_tokens":0,"output_tokens":114,"reasoning_output_tokens":0}}'
printf '%s\n' '{"type":"turn.completed","usage":{"input_tokens":99999,"cached_input_tokens":3,"output_tokens":999,"reasoning_output_tokens":2}}'
printf '%s' '{}' > answer.json
"##,
        );
        let execution = session(&executable).run("prompt", &fake_state()).unwrap();
        let usage = execution.usage.expect("large stdout 后的 usage 应保留");
        assert_eq!(usage.input_tokens, 23_186);
        assert_eq!(usage.output_tokens, 114);
        assert_eq!(usage.cached_input_tokens, 0);
        assert_eq!(usage.reasoning_output_tokens, Some(0));
        let _ = fs::remove_file(executable);
    }

    // 假 CLI 是 /bin/sh 脚本。
    #[cfg(unix)]
    #[test]
    fn jsonl_missing_usage_remains_unknown() {
        let executable = fake_cli(
            r##"#!/bin/sh
cat >/dev/null
printf '%s' '{}' > answer.json
"##,
        );
        let execution = session(&executable).run("prompt", &fake_state()).unwrap();
        assert!(execution.usage.is_none());
        let _ = fs::remove_file(executable);
    }

    // 假 CLI 是 /bin/sh 脚本。
    #[cfg(unix)]
    #[test]
    fn metered_round_cannot_reuse_stale_answer_file() {
        let executable = fake_cli(
            r##"#!/bin/sh
cat >/dev/null
if [ ! -f ran-once ]; then
  touch ran-once
  printf '%s' '{"answer":"理解完成"}' > answer.json
fi
"##,
        );
        let session = session(&executable);
        let first = session.run("prompt", &fake_state()).unwrap();
        assert!(first.answer.contains("理解完成"));
        let second = session.run("prompt", &fake_state()).unwrap_err();
        assert!(second.contains("未生成"));
        let _ = fs::remove_file(executable);
    }

    // 假 CLI 是 /bin/sh 脚本。
    #[cfg(unix)]
    #[test]
    fn fake_cli_timeout_can_be_cancelled_and_waited() {
        let executable = fake_cli(
            r##"#!/bin/sh
sleep 300 &
child=$!
echo "$child" > child.pid
cat >/dev/null
wait
"##,
        );
        let state = fake_state();
        let session = Arc::new(session(&executable));
        let worker_state = Arc::clone(&state);
        let worker_session = Arc::clone(&session);
        let handle = thread::spawn(move || worker_session.run("prompt", &worker_state));
        let start = Instant::now();
        while !state.has_child() {
            assert!(start.elapsed() < Duration::from_secs(5));
            thread::sleep(Duration::from_millis(10));
        }
        state.cancel();
        let error = handle.join().unwrap().unwrap_err();
        assert!(error.contains("取消"));
        let _ = fs::remove_file(executable);
    }

    #[cfg(unix)]
    #[test]
    fn fake_cli_short_timeout_kills_and_waits() {
        let executable = fake_cli(
            r##"#!/bin/sh
sleep 300 &
child=$!
echo "$child" > child.pid
echo "$$" > parent.pid
while [ ! -f go ]; do
  sleep 0.01
done
cat >/dev/null
wait
"##,
        );
        let state = fake_state();
        let temp = OwnedTempDir::new().unwrap();
        let mut command = Command::new(&executable);
        command.current_dir(&temp.path).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
        proc::own_process_group(&mut command);
        state.adopt(command.spawn().unwrap());
        // The short-timeout assertion is about killing the process group, not
        // whether a shell happened to get scheduled before the timeout. Hold
        // the fake CLI at a readiness barrier, then release it after its
        // process has written the PID we will inspect below.
        let ready_deadline = Instant::now() + Duration::from_secs(5);
        let parent_pid = loop {
            if let Ok(raw) = fs::read_to_string(temp.path.join("parent.pid")) {
                if let Ok(pid) = raw.trim().parse::<libc::pid_t>() {
                    break pid;
                }
            }
            if Instant::now() >= ready_deadline {
                state.cancel();
                panic!("fake CLI 未在超时前写入 readiness PID");
            }
            thread::sleep(Duration::from_millis(10));
        };
        fs::write(temp.path.join("go"), b"go").unwrap();
        let started = Instant::now();
        let outcome = state.wait(Duration::from_millis(800));
        assert!(matches!(outcome, ChildOutcome::TimedOut));
        assert!(started.elapsed() < Duration::from_secs(5));
        assert!(!state.has_child());
        let child_pid = fs::read_to_string(temp.path.join("child.pid"))
            .unwrap()
            .trim()
            .parse::<libc::pid_t>()
            .unwrap();
        assert!(!process_alive(parent_pid));
        assert!(!process_alive(child_pid));
        let _ = fs::remove_file(executable);
    }

    #[cfg(unix)]
    fn process_alive(pid: libc::pid_t) -> bool {
        // SAFETY: kill(pid, 0) only probes liveness and sends no signal.
        unsafe { libc::kill(pid, 0) == 0 }
    }

    // 假 CLI 是 /bin/sh 脚本。
    #[cfg(unix)]
    #[test]
    fn cancel_request_terminates_the_registered_child() {
        let executable = fake_cli(
            r##"#!/bin/sh
cat >/dev/null
sleep 300
"##,
        );
        let id = "cancel-request-terminates-test";
        let state = reserve_request(id).unwrap();
        let session = Arc::new(session(&executable));
        let worker_state = Arc::clone(&state);
        let worker_session = Arc::clone(&session);
        let handle = thread::spawn(move || worker_session.run("prompt", &worker_state));
        let start = Instant::now();
        while !state.has_child() {
            assert!(start.elapsed() < Duration::from_secs(5));
            thread::sleep(Duration::from_millis(10));
        }
        assert!(cancel_request(id));
        assert!(state.is_cancelled());
        let error = handle.join().unwrap().unwrap_err();
        assert!(error.contains("取消"));
        release_request(id);
        let _ = fs::remove_file(executable);
    }

    /// 比 pipe 缓冲区大得多的 prompt：CLI 不读 stdin 时 write_all 必然阻塞。
    #[cfg(unix)]
    fn oversized_prompt() -> String {
        "x".repeat(4 * 1024 * 1024)
    }

    // 假 CLI 是 /bin/sh 脚本。
    #[cfg(unix)]
    #[test]
    fn stdin_write_is_bounded_by_the_timeout_when_cli_never_reads() {
        let executable = fake_cli("#!/bin/sh\nsleep 300\n");
        let temp = OwnedTempDir::new().unwrap();
        let state = fake_state();
        let started = Instant::now();
        let error = execute_codex_with_timeout(
            &executable,
            &temp,
            &oversized_prompt(),
            &state,
            Duration::from_millis(500),
        )
        .unwrap_err();
        assert_eq!(error, "阅读分析超过 240 秒，已终止");
        assert!(started.elapsed() < Duration::from_secs(10));
        assert!(!state.has_child());
        let _ = fs::remove_file(executable);
    }

    // 假 CLI 是 /bin/sh 脚本。
    #[cfg(unix)]
    #[test]
    fn stdin_write_failure_after_cli_exit_reports_the_cli_failure_not_cancellation() {
        let executable = fake_cli("#!/bin/sh\necho 'error: unauthorized' >&2\nexit 1\n");
        let state = fake_state();
        let error = session(&executable)
            .run(&oversized_prompt(), &state)
            .unwrap_err();
        assert_eq!(error, "Codex 认证失败，请检查本机登录状态");
        assert!(!state.is_cancelled());
        let _ = fs::remove_file(executable);
    }

    #[cfg(unix)]
    #[test]
    fn lingering_grandchild_holding_pipes_does_not_block_a_finished_round() {
        let executable = fake_cli(
            r##"#!/bin/sh
cat >/dev/null
sleep 300 &
echo "$!" > child.pid
printf '%s' '{"answer":"理解完成"}' > answer.json
"##,
        );
        let session = session(&executable);
        let started = Instant::now();
        let execution = session.run("prompt", &fake_state()).unwrap();
        assert!(execution.answer.contains("理解完成"));
        assert!(started.elapsed() < Duration::from_secs(10));
        let grandchild = fs::read_to_string(session.temp.path.join("child.pid"))
            .unwrap()
            .trim()
            .parse::<libc::pid_t>()
            .unwrap();
        // 🔴 不只是「这一轮没被拖住」：CLI 正常退出后，孙进程必须被回收，
        //    否则它们会一直挂在进程表里并持有管道。
        let deadline = Instant::now() + Duration::from_secs(5);
        while process_alive(grandchild) {
            assert!(Instant::now() < deadline, "孙进程 {grandchild} 没被回收");
            thread::sleep(Duration::from_millis(20));
        }
        let _ = fs::remove_file(executable);
    }

    #[test]
    fn duplicate_request_id_is_rejected_until_released() {
        let first = reserve_request("duplicate-test").unwrap();
        let duplicate = reserve_request("duplicate-test").err().unwrap();
        assert!(duplicate.contains("requestId"));
        drop(first);
        release_request("duplicate-test");
        assert!(reserve_request("duplicate-test").is_ok());
        release_request("duplicate-test");
    }

    #[test]
    fn cancel_before_reserve_tombstones_only_that_request_id() {
        let id = "cancel-before-reserve-test";
        assert!(cancel_request(id));
        assert!(reserve_request(id).is_err());
        assert!(cancel_request(id));
        requests().forget_marker(id);
        assert!(reserve_request(id).is_ok());
        release_request(id);
    }

    #[test]
    fn request_id_validation_rejects_empty_long_and_unsafe_ids() {
        assert!(validate_request_id("ok-1.a_b").is_ok());
        assert!(validate_request_id("").is_err());
        assert!(validate_request_id(&"x".repeat(129)).is_err());
        assert!(validate_request_id("a/b").is_err());
    }

    #[test]
    fn visible_token_estimate_is_conservative_for_cjk_text() {
        let ascii = "a".repeat(400);
        let cjk = "中文".repeat(200);
        assert_eq!(estimate_visible_tokens(&ascii), 100);
        assert!(estimate_visible_tokens(&cjk) >= 400);
        assert!(estimate_visible_tokens("🙂") >= 2);
    }

    #[test]
    fn enhanced_path_preserves_existing_entries_and_adds_gui_locations() {
        let path = enhanced_path().expect("PATH should be joinable");
        let entries: Vec<PathBuf> = std::env::split_paths(&path).collect();
        let current = std::env::var_os("PATH")
            .map(|value| std::env::split_paths(&value).collect::<Vec<_>>())
            .unwrap_or_default();
        for entry in current {
            assert!(entries.contains(&entry));
        }
        #[cfg(not(windows))]
        {
            assert!(entries.contains(&PathBuf::from("/usr/local/bin")));
            assert!(entries.contains(&PathBuf::from("/opt/homebrew/bin")));
        }
        #[cfg(windows)]
        if let Some(npm) = windows_npm_dir() {
            assert!(entries.contains(&npm));
        }
    }

    #[test]
    fn owned_temp_dir_is_removed_on_drop() {
        let path = {
            let temp = OwnedTempDir::new().unwrap();
            let path = temp.path.clone();
            let file = path.join("owned.txt");
            let mut handle = OpenOptions::new()
                .create_new(true)
                .write(true)
                .open(file)
                .unwrap();
            handle.write_all(b"x").unwrap();
            path
        };
        assert!(!path.exists());
    }
}
