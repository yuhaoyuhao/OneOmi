//! First-run sample and environment checks that must stay inside the app's
//! path boundary. The sample is compiled in, so release builds do not depend
//! on the repository or a separate resource lookup.

use crate::{agent, codex_runner, paths};
use serde_json::{json, Value};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};
use tauri::Manager;

const SAMPLE: &str = include_str!("../../examples/阅读与思考.md");
const SAMPLE_NAME: &str = "oneomi-tour.md";
const PROBE_TIMEOUT: Duration = Duration::from_secs(3);

pub(crate) fn prepare_sample() -> Result<Value, String> {
    let path = paths::data_path(SAMPLE_NAME)?;
    let reused = match fs::symlink_metadata(&path) {
        Ok(metadata) => {
            if !metadata.file_type().is_file() {
                return Err(format!("引导示例路径不是普通文件，已拒绝覆盖：{}", path.display()));
            }
            true
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            let mut file = fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&path)
                .map_err(|error| format!("创建引导示例失败：{error}"))?;
            file.write_all(SAMPLE.as_bytes())
                .map_err(|error| format!("写入引导示例失败：{error}"))?;
            false
        }
        Err(error) => return Err(format!("读取引导示例状态失败：{error}")),
    };
    Ok(json!({ "path": path.to_string_lossy(), "name": "从阅读到思考.md", "reused": reused }))
}

fn probe_version(command: &str, args: &[&str]) -> Option<String> {
    let mut probe = Command::new(command);
    codex_runner::apply_enhanced_path(&mut probe);
    let mut child = probe
        .args(args)
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let started = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(status)) if status.success() => {
                let output = child.wait_with_output().ok()?;
                return Some(String::from_utf8_lossy(&output.stdout).trim().to_string());
            }
            Ok(Some(_)) => return None,
            Ok(None) if started.elapsed() < PROBE_TIMEOUT => {
                std::thread::sleep(Duration::from_millis(20));
            }
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
}

fn shell_quote(value: &str) -> String {
    if !value.is_empty()
        && value.bytes().all(|byte| {
            byte.is_ascii_alphanumeric() || matches!(byte, b'/' | b'.' | b'_' | b'-' | b':')
        })
    {
        return value.to_string();
    }
    format!("'{}'", value.replace('\'', "'\\''"))
}

fn resolve_cli(app: &tauri::AppHandle) -> Option<PathBuf> {
    let resource = app
        .path()
        .resource_dir()
        .ok()
        .map(|directory| directory.join("cli").join("oneomi.mjs"))
        .filter(|path| path.is_file());
    resource.or_else(|| {
        Path::new(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .map(|directory| directory.join("cli").join("oneomi.mjs"))
            .filter(|path| path.is_file())
    })
}

pub(crate) fn setup_status(app: &tauri::AppHandle, agent_name: Option<String>) -> Result<Value, String> {
    let agent_name = agent_name.unwrap_or_else(|| "codex".into());
    if !matches!(agent_name.as_str(), "claude" | "codex" | "minimax" | "hermes") {
        return Err("agentName 只支持 claude / codex / minimax / hermes".into());
    }
    let node = probe_version("node", &["--version"]);
    let node_major = node
        .as_deref()
        .and_then(|value| value.trim_start_matches('v').split('.').next())
        .and_then(|value| value.parse::<u32>().ok());
    let cli = resolve_cli(app);
    let command = cli.as_ref().map(|path| {
        format!("node {} watch --agent {}", shell_quote(&path.to_string_lossy()), agent_name)
    });
    let codex = matches!(codex_runner::probe_codex(), Some(_));
    // 🔴 agentCliAvailable 说的必须是"当前这个 agent 的 CLI 在不在"，
    //    拿 codex 的探测结果去回答 minimax 的问题就是名实不符。
    let agent_cli = match agent_name.as_str() {
        "claude" => probe_version("claude", &["--version"]).is_some(),
        "codex" => codex,
        "minimax" => probe_version("mcode", &["--version"]).is_some(),
        "hermes" => probe_version("hermes", &["--version"]).is_some(),
        _ => false,
    };
    Ok(json!({
        "agentName": agent_name,
        "nodeAvailable": node.is_some(),
        "nodeVersion": node,
        "nodeSupported": node_major.map(|major| major >= 20).unwrap_or(false),
        "cliAvailable": cli.is_some(),
        "cliPath": cli.map(|path| path.to_string_lossy().to_string()),
        "command": command,
        "online": agent::is_agent_online(),
        "info": agent::agent_online(),
        "codexCliAvailable": codex,
        "agentCliAvailable": agent_cli,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn bundled_sample_is_present() {
        assert!(!SAMPLE.trim().is_empty());
        assert!(SAMPLE.contains("留下第一条标注"));
        let sample_path = paths::data_path(SAMPLE_NAME).expect("sample name passes the data-path gate");
        assert!(sample_path.starts_with(paths::data_dir().unwrap()));
        assert_ne!(SAMPLE_NAME, "..");
    }

    #[test]
    fn shell_quote_keeps_safe_paths_and_escapes_spaces_and_quotes() {
        assert_eq!(shell_quote("/Applications/OneOmi.app/cli/oneomi.mjs"), "/Applications/OneOmi.app/cli/oneomi.mjs");
        assert_eq!(shell_quote("/tmp/a b.mjs"), "'/tmp/a b.mjs'");
        assert_eq!(shell_quote("/tmp/it's.mjs"), "'/tmp/it'\\''s.mjs'");
    }
}
