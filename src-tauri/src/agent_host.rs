//! 2.0 E1 应用内连接：由 App 启动、监视和停止 `watch` 进程。
//!
//! 终端方式保留。用户在终端运行的 watch 由用户自己管理：App 只显示它在线，
//! 不接管、不终止它。
//!
//! 🔴 App 只管自己启动的那一个 watch。
//! 🔴 watch 直接由 App 派生（不经过 `oneomi.mjs` 分发进程），并带上
//!    `ONEOMI_DISPATCHER_PID=<App 的 pid>`。App 被强制结束时，watch 发现父进程变了，
//!    会自己收尾退出，不会留下占着在线槽位的孤儿进程。

use crate::{agent, codex_runner, onboarding, paths, proc};
use parking_lot::Mutex;
use serde_json::{json, Value};
use std::collections::VecDeque;
use std::fs;
use std::io::{BufRead, BufReader, Read};
#[cfg(unix)]
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::sync::OnceLock;
use std::thread;
#[cfg(unix)]
use std::time::{Duration, Instant};

/// 可接入的 agent。名单的唯一出处是 `resources/agent-contract.json`，测试核对。
pub(crate) const AGENT_NAMES: [&str; 4] = ["claude", "codex", "minimax", "hermes"];
const MAX_LOG_LINES: usize = 400;
const RETURNED_LOG_LINES: usize = 200;
const MAX_LINE_CHARS: usize = 1_000;
/// watch 收到 SIGTERM 后要先停掉正在跑的 agent（最多约 1.25 秒）再退出。
#[cfg(unix)]
const GRACEFUL_STOP: Duration = Duration::from_secs(4);

struct Hosted {
    child: Child,
    agent: String,
    started_at: String,
    generation: u64,
}

#[derive(Default)]
struct HostState {
    hosted: Option<Hosted>,
    log: VecDeque<Value>,
    last_exit: Option<Value>,
    /// 每次启动加一。旧进程的管道线程晚到的输出不会写进新一轮的日志。
    generation: u64,
}

fn state() -> &'static Mutex<HostState> {
    static STATE: OnceLock<Mutex<HostState>> = OnceLock::new();
    STATE.get_or_init(|| Mutex::new(HostState::default()))
}

/// 去掉终端颜色码和控制字符，过长的行截断。行首空白保留（watch 用它缩进）。
pub(crate) fn clean_line(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut chars = raw.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\u{1b}' {
            if chars.peek() == Some(&'[') {
                chars.next();
                for next in chars.by_ref() {
                    if next.is_ascii_alphabetic() {
                        break;
                    }
                }
            }
            continue;
        }
        if c.is_control() && c != '\t' {
            continue;
        }
        out.push(c);
    }
    let trimmed = out.trim_end();
    if trimmed.chars().count() > MAX_LINE_CHARS {
        format!("{}…", trimmed.chars().take(MAX_LINE_CHARS).collect::<String>())
    } else {
        trimmed.to_string()
    }
}

fn push_log(state: &mut HostState, generation: u64, stream: &str, text: &str) {
    if generation != state.generation {
        return;
    }
    let text = clean_line(text);
    if text.trim().is_empty() {
        return;
    }
    state.log.push_back(json!({ "at": agent::chrono_now(), "stream": stream, "text": text }));
    while state.log.len() > MAX_LOG_LINES {
        state.log.pop_front();
    }
}

/// 在后台线程逐行读一个管道，写进日志。读到 EOF 就结束。
fn pump<R: Read + Send + 'static>(reader: R, generation: u64, stream: &'static str) {
    thread::spawn(move || {
        let mut reader = BufReader::new(reader);
        let mut line = Vec::new();
        loop {
            line.clear();
            match reader.read_until(b'\n', &mut line) {
                Ok(0) | Err(_) => break,
                Ok(_) => {
                    let text = String::from_utf8_lossy(&line);
                    push_log(&mut state().lock(), generation, stream, &text);
                }
            }
        }
    });
}

fn record_exit(state: &mut HostState, hosted: &Hosted, code: Option<i32>, requested: bool) {
    let text = if requested {
        "已断开。".to_string()
    } else {
        match code {
            Some(code) => format!("watch 已退出，退出码 {code}。"),
            None => "watch 被系统终止。".to_string(),
        }
    };
    push_log(state, hosted.generation, "app", &text);
    state.last_exit = Some(json!({
        "agent": hosted.agent,
        "code": code,
        "at": agent::chrono_now(),
        "requested": requested,
    }));
}

/// watch 自己退出时（CLI 没装、已有 agent 在线、崩溃），把结果记下来。
fn reap(state: &mut HostState) {
    let exited = match state.hosted.as_mut().map(|hosted| hosted.child.try_wait()) {
        Some(Ok(Some(status))) => Some(status.code()),
        _ => None,
    };
    if let Some(code) = exited {
        if let Some(hosted) = state.hosted.take() {
            proc::release_group(hosted.child.id());
            record_exit(state, &hosted, code, false);
        }
    }
}

pub(crate) fn status() -> Value {
    let (hosted, last_exit, log) = {
        let mut state = state().lock();
        reap(&mut state);
        let skip = state.log.len().saturating_sub(RETURNED_LOG_LINES);
        (
            state.hosted.as_ref().map(|hosted| json!({
                "agent": hosted.agent,
                "pid": hosted.child.id(),
                "startedAt": hosted.started_at,
            })),
            state.last_exit.clone(),
            state.log.iter().skip(skip).cloned().collect::<Vec<_>>(),
        )
    };
    json!({
        "hosted": hosted,
        "lastExit": last_exit,
        "log": log,
        "online": agent::is_agent_online(),
        "info": agent::agent_online(),
    })
}

/// 让 agent 能直接调用 `oneomi say`：在数据目录的 bin 下放一个转发脚本，并放到 PATH 最前面。
/// Windows 不需要：chat.mjs 派活时会把带 `oneomi.cmd` 的 CLI 目录放进 PATH。
#[cfg(unix)]
fn prepend_cli_shim(command: &mut Command, home: &Path, entry: &Path) -> Result<(), String> {
    use std::os::unix::fs::PermissionsExt;
    let directory = home.join("bin");
    fs::create_dir_all(&directory).map_err(|error| format!("创建 {} 失败：{error}", directory.display()))?;
    let shim = directory.join("oneomi");
    let content = format!(
        "#!/bin/sh\n# OneOmi 应用内连接生成：让 agent 可以直接调用 oneomi。\nexec node {} \"$@\"\n",
        onboarding::shell_quote(&entry.to_string_lossy())
    );
    match fs::symlink_metadata(&shim) {
        Ok(metadata) if !metadata.file_type().is_file() => {
            return Err(format!("{} 不是普通文件，已拒绝覆盖。", shim.display()));
        }
        _ => {}
    }
    if fs::read_to_string(&shim).ok().as_deref() != Some(content.as_str()) {
        fs::write(&shim, &content).map_err(|error| format!("写入 {} 失败：{error}", shim.display()))?;
    }
    fs::set_permissions(&shim, fs::Permissions::from_mode(0o755))
        .map_err(|error| format!("设置 {} 权限失败：{error}", shim.display()))?;
    let current = command
        .get_envs()
        .find(|(key, _)| *key == "PATH")
        .and_then(|(_, value)| value.map(|value| value.to_os_string()))
        .or_else(|| std::env::var_os("PATH"))
        .unwrap_or_default();
    let mut entries = vec![directory];
    entries.extend(std::env::split_paths(&current));
    if let Ok(joined) = std::env::join_paths(entries) {
        command.env("PATH", joined);
    }
    Ok(())
}

/// 启动一个已经配好参数的 watch 命令，接管它的输出。
fn launch(mut command: Command, agent_name: &str) -> Result<Value, String> {
    command.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    {
        let mut state = state().lock();
        reap(&mut state);
        if let Some(hosted) = &state.hosted {
            return Err(format!("已经在连接 {}。先断开，再换别的 Agent。", hosted.agent));
        }
        state.generation += 1;
        let generation = state.generation;
        state.log.clear();
        state.last_exit = None;
        push_log(&mut state, generation, "app", &format!("正在启动 {agent_name} 的 watch …"));
        let mut child = match proc::spawn_in_group(&mut command) {
            Ok(child) => child,
            Err(error) => {
                let message = if error.kind() == std::io::ErrorKind::NotFound {
                    "没有找到 Node.js。请安装 Node.js 20 或更新版本后再连接。".to_string()
                } else {
                    format!("启动 watch 失败：{error}")
                };
                push_log(&mut state, generation, "app", &message);
                return Err(message);
            }
        };
        if let Some(stdout) = child.stdout.take() {
            pump(stdout, generation, "out");
        }
        if let Some(stderr) = child.stderr.take() {
            pump(stderr, generation, "err");
        }
        state.hosted = Some(Hosted {
            child,
            agent: agent_name.to_string(),
            started_at: agent::chrono_now(),
            generation,
        });
    }
    Ok(status())
}

/// 进程层面拦不住、两条红线只写在提示词里的 agent。出处同 `AGENT_NAMES`。
pub(crate) const PROMPT_ONLY_AGENTS: [&str; 2] = ["minimax", "hermes"];

/// 启动前的检查。只受提示词约束的 agent 必须带上用户的确认，
/// 这条规则在后端执行：前端任何入口（向导、自动连接）漏了确认都启动不了。
fn check_start(agent_name: &str, acknowledged_prompt_only: bool) -> Result<(), String> {
    if !AGENT_NAMES.contains(&agent_name) {
        return Err("agentName 只支持 claude / codex / minimax / hermes".into());
    }
    if PROMPT_ONLY_AGENTS.contains(&agent_name) && !acknowledged_prompt_only {
        return Err(format!("{agent_name} 只受提示词约束，连接前必须在接入向导里确认"));
    }
    Ok(())
}

pub(crate) fn start(app: &tauri::AppHandle, agent_name: &str, acknowledged_prompt_only: bool) -> Result<Value, String> {
    check_start(agent_name, acknowledged_prompt_only)?;
    {
        let mut state = state().lock();
        reap(&mut state);
        if let Some(hosted) = &state.hosted {
            return Err(format!("已经在连接 {}。先断开，再换别的 Agent。", hosted.agent));
        }
    }
    if agent::is_agent_online() {
        return Err("已有 Agent 在线，通常是终端里运行的 watch。先在那个终端按 Ctrl+C 断开，再在这里连接。".into());
    }
    let entry = onboarding::resolve_cli(app).ok_or("随包 CLI 未找到，请重新安装应用。")?;
    let chat = entry.with_file_name("chat.mjs");
    if !chat.is_file() {
        return Err("随包 CLI 不完整（缺少 chat.mjs），请重新安装应用。".into());
    }
    let home = paths::data_dir()?;
    let mut command = Command::new("node");
    command
        .arg(&chat)
        .args(["watch", "--agent", agent_name])
        .current_dir(&home)
        .env("ONEOMI_DISPATCHER_PID", std::process::id().to_string());
    codex_runner::apply_enhanced_path(&mut command);
    #[cfg(unix)]
    prepend_cli_shim(&mut command, &home, &entry)?;
    launch(command, agent_name)
}

/// 心跳文件只在属于这个 pid 时才删：强制结束的 watch 来不及自己删。
fn remove_online_file_of(pid: u32) {
    let Ok(path) = paths::data_dir().map(|directory| directory.join(agent::ONLINE_FILE)) else { return };
    let owner = fs::read_to_string(&path)
        .ok()
        .and_then(|text| serde_json::from_str::<Value>(&text).ok())
        .and_then(|value| value.get("pid").and_then(Value::as_u64));
    if owner == Some(u64::from(pid)) {
        let _ = fs::remove_file(path);
    }
}

fn terminate(child: &mut Child) {
    #[cfg(unix)]
    {
        if let Ok(pid) = libc::pid_t::try_from(child.id()) {
            // SAFETY: 只向自己启动、尚未回收的子进程发信号。
            unsafe {
                let _ = libc::kill(pid, libc::SIGTERM);
            }
        }
        let deadline = Instant::now() + GRACEFUL_STOP;
        while Instant::now() < deadline {
            if matches!(child.try_wait(), Ok(Some(_))) {
                return;
            }
            thread::sleep(Duration::from_millis(50));
        }
    }
    // Windows 没有 SIGTERM：直接结束整个 Job（watch 和它派出的 agent）。
    proc::kill_process_group(child);
    let _ = child.wait();
}

pub(crate) fn stop() -> Value {
    let hosted = {
        let mut state = state().lock();
        reap(&mut state);
        state.hosted.take()
    };
    if let Some(mut hosted) = hosted {
        let pid = hosted.child.id();
        terminate(&mut hosted.child);
        let code = hosted.child.try_wait().ok().flatten().and_then(|status| status.code());
        proc::release_group(pid);
        remove_online_file_of(pid);
        record_exit(&mut state().lock(), &hosted, code, true);
    }
    status()
}

/// App 退出时调用。不等待：Unix 上 watch 收到 SIGTERM 后自己停掉 agent 再退出。
pub fn shutdown() {
    let hosted = state().lock().hosted.take();
    if let Some(mut hosted) = hosted {
        #[cfg(unix)]
        {
            if let Ok(pid) = libc::pid_t::try_from(hosted.child.id()) {
                // SAFETY: 只向自己启动的子进程发信号。
                unsafe {
                    let _ = libc::kill(pid, libc::SIGTERM);
                }
            }
        }
        #[cfg(not(unix))]
        {
            let pid = hosted.child.id();
            proc::kill_process_group(&mut hosted.child);
            remove_online_file_of(pid);
        }
        let _ = &mut hosted;
    }
}

#[tauri::command]
pub async fn agent_host_start(
    app: tauri::AppHandle,
    agent_name: String,
    acknowledged_prompt_only: Option<bool>,
) -> Result<Value, String> {
    let acknowledged = acknowledged_prompt_only.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || start(&app, &agent_name, acknowledged))
        .await
        .map_err(|error| format!("后台任务失败：{error}"))?
}

#[tauri::command]
pub async fn agent_host_stop() -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(stop)
        .await
        .map_err(|error| format!("后台任务失败：{error}"))
}

#[tauri::command(async)]
pub fn agent_host_status() -> Result<Value, String> {
    Ok(status())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn agent_names_match_the_shared_contract() {
        let contract: Value = serde_json::from_str(include_str!("../resources/agent-contract.json")).unwrap();
        let names: Vec<&str> = contract["agents"]["all"].as_array().unwrap().iter().map(|v| v.as_str().unwrap()).collect();
        assert_eq!(names, AGENT_NAMES);
        let prompt_only: Vec<&str> = contract["agents"]["promptOnly"].as_array().unwrap().iter().map(|v| v.as_str().unwrap()).collect();
        assert_eq!(prompt_only, PROMPT_ONLY_AGENTS);
    }

    #[test]
    fn prompt_only_agents_need_an_acknowledgement_to_start() {
        assert!(check_start("minimax", false).unwrap_err().contains("确认"));
        assert!(check_start("hermes", false).is_err());
        assert!(check_start("hermes", true).is_ok());
        assert!(check_start("codex", false).is_ok());
        assert!(check_start("nobody", true).is_err());
    }

    #[test]
    fn clean_line_strips_colors_and_controls_but_keeps_indent() {
        assert_eq!(clean_line("\u{1b}[31m失败\u{1b}[0m\r\n"), "失败");
        assert_eq!(clean_line("   文件: a.md\n"), "   文件: a.md");
        assert_eq!(clean_line("a\u{7}b"), "ab");
        let long = "字".repeat(MAX_LINE_CHARS + 10);
        assert_eq!(clean_line(&long).chars().count(), MAX_LINE_CHARS + 1);
    }

    /// 一个测试走完整个生命周期：全局状态只有一份，拆成多个测试会互相干扰。
    #[cfg(unix)]
    #[test]
    fn hosted_process_lifecycle() {
        let wait_for = |predicate: &dyn Fn(&Value) -> bool| {
            let deadline = Instant::now() + Duration::from_secs(5);
            loop {
                let current = status();
                if predicate(&current) || Instant::now() > deadline {
                    return current;
                }
                thread::sleep(Duration::from_millis(30));
            }
        };
        let log_has = |value: &Value, needle: &str| {
            value["log"].as_array().is_some_and(|lines| lines.iter().any(|line| line["text"].as_str().is_some_and(|text| text.contains(needle))))
        };

        // 自己退出的进程：记下退出码，不算用户断开。
        let mut quick = Command::new("/bin/sh");
        quick.args(["-c", "echo 已接入; echo 出错了 >&2; exit 3"]);
        launch(quick, "codex").expect("启动");
        let after = wait_for(&|value| value["hosted"].is_null() && !value["lastExit"].is_null());
        assert!(log_has(&after, "已接入"), "{after}");
        assert!(after["log"].as_array().unwrap().iter().any(|line| line["stream"] == "err" && line["text"] == "出错了"), "{after}");
        assert_eq!(after["lastExit"]["code"], 3);
        assert_eq!(after["lastExit"]["requested"], false);

        // 长驻进程：不能重复启动；断开时先 SIGTERM，让它自己收尾。
        let mut long = Command::new("/bin/sh");
        long.args(["-c", "trap 'echo 收到停止; exit 0' TERM; echo 等待中; while :; do sleep 0.05; done"]);
        launch(long, "claude").expect("启动");
        let running = wait_for(&|value| log_has(value, "等待中"));
        assert_eq!(running["hosted"]["agent"], "claude");
        assert!(running["lastExit"].is_null(), "新一轮启动清掉上一轮的退出记录");
        assert!(!log_has(&running, "已接入"), "新一轮启动清掉上一轮的日志");
        let again = launch(Command::new("/bin/sh"), "codex").expect_err("运行中不能重复启动");
        assert!(again.contains("claude"), "{again}");
        let stopped = stop();
        assert!(stopped["hosted"].is_null());
        assert_eq!(stopped["lastExit"]["requested"], true);
        assert_eq!(stopped["lastExit"]["code"], 0, "SIGTERM 后正常退出：{stopped}");
        let settled = wait_for(&|value| log_has(value, "收到停止"));
        assert!(log_has(&settled, "收到停止"), "{settled}");
        assert!(log_has(&settled, "已断开"), "{settled}");

        // 没有在运行的进程时断开不报错。
        assert!(stop()["hosted"].is_null());
    }
}
