//! Recoverable storage for deleted Agent conversations.
//!
//! `commands::delete_session` moves the two append-only JSONL files into
//! `.trash-sessions` instead of removing them. This module keeps the recovery
//! operation separate from the command wiring so the command can be registered
//! by the host without exposing filesystem paths to the webview.

use crate::{agent, paths, store};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, PartialEq, Eq)]
struct TrashFile {
    prefix: &'static str,
    id: String,
    stamp: String,
}

fn parse_trash_filename(name: &str) -> Option<TrashFile> {
    let (prefix, rest) = if let Some(rest) = name.strip_prefix(agent::USER_PREFIX) {
        (agent::USER_PREFIX, rest)
    } else if let Some(rest) = name.strip_prefix(agent::AGENT_PREFIX) {
        (agent::AGENT_PREFIX, rest)
    } else {
        return None;
    };
    let rest = rest.strip_suffix(".jsonl")?;
    let (id, stamp) = rest.rsplit_once('.')?;
    if id.is_empty() || stamp.is_empty() || !stamp.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    agent::check_session_id(id).ok()?;
    Some(TrashFile { prefix, id: id.to_string(), stamp: stamp.to_string() })
}

fn trash_dir() -> Result<PathBuf, String> {
    Ok(paths::data_dir()?.join(".trash-sessions"))
}

/// List deleted sessions without returning the underlying absolute paths.
pub fn list() -> Result<Value, String> {
    let dir = trash_dir()?;
    if !dir.exists() {
        return Ok(json!({ "sessions": [] }));
    }
    let mut grouped: BTreeMap<(String, String), Vec<String>> = BTreeMap::new();
    for entry in fs::read_dir(&dir).map_err(|error| format!("读取会话回收站失败：{error}"))? {
        let entry = entry.map_err(|error| format!("读取会话回收站条目失败：{error}"))?;
        let name = entry.file_name().to_string_lossy().into_owned();
        let Some(file) = parse_trash_filename(&name) else { continue };
        if !entry.file_type().map_err(|error| format!("检查回收站条目失败：{error}"))?.is_file() {
            continue;
        }
        grouped.entry((file.id, file.stamp)).or_default().push(file.prefix.to_string());
    }
    let mut sessions: Vec<Value> = grouped.into_iter().map(|((id, stamp), prefixes)| {
        json!({ "id": id, "stamp": stamp, "files": prefixes })
    }).collect();
    // `stamp` is produced by SystemTime::as_millis(), so numeric string order
    // is chronological as long as we compare by length first.
    sessions.sort_by(|left, right| compare_stamp(&right["stamp"], &left["stamp"]));
    Ok(json!({ "sessions": sessions }))
}

/// Tauri IPC wrapper for the renderer's optional recovery panel.
#[tauri::command(async)]
pub fn list_deleted_sessions() -> Result<Value, String> {
    list()
}

fn compare_stamp(left: &Value, right: &Value) -> std::cmp::Ordering {
    let left = left.as_str().unwrap_or_default();
    let right = right.as_str().unwrap_or_default();
    left.len().cmp(&right.len()).then_with(|| left.cmp(right))
}

fn validate_stamp(stamp: &str) -> Result<(), String> {
    if stamp.is_empty() || stamp.len() > 32 || !stamp.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err("非法会话删除批次".into());
    }
    Ok(())
}

fn source_path(dir: &Path, prefix: &str, id: &str, stamp: &str) -> PathBuf {
    dir.join(format!("{prefix}{id}.{stamp}.jsonl"))
}

fn target_path(dir: &Path, prefix: &str, id: &str) -> PathBuf {
    dir.join(format!("{prefix}{id}.jsonl"))
}

fn regular_file(path: &Path) -> bool {
    fs::symlink_metadata(path)
        .map(|metadata| metadata.file_type().is_file())
        .unwrap_or(false)
}

fn same_file(left: &Path, right: &Path) -> bool {
    let Ok(left_meta) = fs::symlink_metadata(left) else { return false };
    let Ok(right_meta) = fs::symlink_metadata(right) else { return false };
    if !left_meta.file_type().is_file() || !right_meta.file_type().is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        return left_meta.dev() == right_meta.dev() && left_meta.ino() == right_meta.ino();
    }
    #[cfg(not(unix))]
    {
        left_meta.len() == right_meta.len() && left_meta.modified().ok() == right_meta.modified().ok()
    }
}

fn restore_in_dirs(dir: &Path, trash: &Path, id: &str, stamp: &str) -> Result<Value, String> {
    let pairs = [agent::USER_PREFIX, agent::AGENT_PREFIX].map(|prefix| (
        source_path(trash, prefix, id, stamp),
        target_path(dir, prefix, id),
        prefix,
    ));
    let existing_sources: Vec<_> = pairs.iter().filter(|(source, _, _)| regular_file(source)).collect();
    if existing_sources.is_empty() {
        return Err("回收站中找不到这条会话".into());
    }
    for (_, target, _) in &pairs {
        if fs::symlink_metadata(target).is_ok() {
            return Err("同一会话已存在，拒绝覆盖现有对话".into());
        }
    }

    // Hard-link first. It is a create-if-absent operation, so a live session
    // created after the preflight check can never be overwritten.
    let mut linked: Vec<(PathBuf, PathBuf)> = Vec::new();
    for (source, target, _) in pairs.iter().filter(|(source, _, _)| regular_file(source)) {
        if let Err(error) = fs::hard_link(source, target) {
            let rollback = rollback_links(&linked);
            return Err(match rollback {
                Ok(()) => format!("恢复会话失败：{error}"),
                Err(details) => format!("恢复会话失败：{error}；回滚失败：{details}"),
            });
        }
        linked.push((source.clone(), target.clone()));
        if !regular_file(target) || !same_file(source, target) {
            let rollback = rollback_links(&linked);
            return Err(match rollback {
                Ok(()) => "恢复会话失败：恢复目标在操作过程中发生变化".into(),
                Err(details) => format!("恢复会话失败：恢复目标在操作过程中发生变化；回滚失败：{details}"),
            });
        }
    }

    let mut removed_sources: Vec<(PathBuf, PathBuf)> = Vec::new();
    for (source, target) in &linked {
        if !regular_file(source) {
            let rollback = rollback_removed_sources(&linked, &removed_sources);
            return Err(match rollback {
                Ok(()) => "恢复会话失败：回收站源文件在恢复过程中发生变化".into(),
                Err(details) => format!("恢复会话失败：回收站源文件在恢复过程中发生变化；回滚失败：{details}"),
            });
        }
        if let Err(error) = fs::remove_file(source) {
            let rollback = rollback_removed_sources(&linked, &removed_sources);
            return Err(match rollback {
                Ok(()) => format!("恢复会话失败：{error}"),
                Err(details) => format!("恢复会话失败：{error}；回滚失败：{details}"),
            });
        }
        removed_sources.push((source.clone(), target.clone()));
    }
    Ok(json!({ "id": id, "stamp": stamp, "restored": linked.len() }))
}

fn rollback_links(linked: &[(PathBuf, PathBuf)]) -> Result<(), String> {
    let mut errors = Vec::new();
    for (source, target) in linked.iter().rev() {
        if !same_file(source, target) {
            errors.push(format!("保留未确认的恢复目标 {}", target.display()));
            continue;
        }
        if let Err(error) = fs::remove_file(target) {
            errors.push(format!("删除 {} 失败：{error}", target.display()));
        }
    }
    if errors.is_empty() { Ok(()) } else { Err(errors.join("；")) }
}

fn rollback_removed_sources(
    linked: &[(PathBuf, PathBuf)],
    _removed_sources: &[(PathBuf, PathBuf)],
) -> Result<(), String> {
    let mut errors = Vec::new();
    let mut safe_targets = Vec::new();
    // Consider every linked target. A later source may disappear before its
    // remove step, and leaving that target behind would otherwise orphan the
    // only remaining copy.
    for (source, target) in linked.iter().rev() {
        if !regular_file(source) {
            if let Err(error) = fs::hard_link(target, source) {
                errors.push(format!("恢复 {} 失败：{error}", source.display()));
            } else if same_file(source, target) {
                safe_targets.push(target);
            }
        } else if same_file(source, target) {
            safe_targets.push(target);
        } else {
            errors.push(format!("无法确认 {} 与 {} 属于同一恢复文件", source.display(), target.display()));
        }
    }
    for (_, target) in linked.iter().rev() {
        if !safe_targets.iter().any(|candidate| *candidate == target) {
            continue;
        }
        if let Err(error) = fs::remove_file(target) {
            errors.push(format!("删除 {} 失败：{error}", target.display()));
        }
    }
    if errors.is_empty() { Ok(()) } else { Err(errors.join("；")) }
}

/// Restore one deleted session. Existing live files are never overwritten.
pub fn restore(id: String, stamp: String) -> Result<Value, String> {
    agent::check_session_id(&id)?;
    validate_stamp(&stamp)?;
    let dir = paths::data_dir()?;
    let trash = trash_dir()?;
    let lock_path = dir.join("session-trash.lock-data");
    let _data_lock = store::lock_app_data(&lock_path)?;
    store::with_write_lock(|| restore_in_dirs(&dir, &trash, &id, &stamp))
}

/// Tauri IPC wrapper for restoring one deleted conversation batch.
#[tauri::command(async)]
pub fn restore_deleted_session(id: String, stamp: String) -> Result<Value, String> {
    restore(id, stamp)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_only_expected_trash_names() {
        assert_eq!(
            parse_trash_filename("chat-user-session-a.123.jsonl"),
            Some(TrashFile { prefix: agent::USER_PREFIX, id: "session-a".into(), stamp: "123".into() }),
        );
        assert!(parse_trash_filename("chat-agent-session-a.bad.jsonl").is_none());
        assert!(parse_trash_filename("chat-user-../../x.123.jsonl").is_none());
        assert!(parse_trash_filename("other-session-a.123.jsonl").is_none());
    }

    #[test]
    fn compares_numeric_timestamp_strings() {
        assert_eq!(compare_stamp(&json!("99"), &json!("100")), std::cmp::Ordering::Less);
        assert_eq!(compare_stamp(&json!("100"), &json!("99")), std::cmp::Ordering::Greater);
    }

    #[test]
    fn restores_real_files_and_rejects_existing_target() {
        let root = std::env::temp_dir().join(format!("oneomi-session-trash-{}", std::process::id()));
        let data = root.join("data");
        let trash = data.join(".trash-sessions");
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&trash).unwrap();
        fs::write(trash.join("chat-user-session-a.123.jsonl"), b"user").unwrap();
        fs::write(trash.join("chat-agent-session-a.123.jsonl"), b"agent").unwrap();
        restore_in_dirs(&data, &trash, "session-a", "123").unwrap();
        assert_eq!(fs::read(data.join("chat-user-session-a.jsonl")).unwrap(), b"user");
        assert_eq!(fs::read(data.join("chat-agent-session-a.jsonl")).unwrap(), b"agent");
        assert!(!trash.join("chat-user-session-a.123.jsonl").exists());

        fs::write(trash.join("chat-user-session-b.456.jsonl"), b"old").unwrap();
        fs::write(data.join("chat-user-session-b.jsonl"), b"live").unwrap();
        assert!(restore_in_dirs(&data, &trash, "session-b", "456").is_err());
        assert_eq!(fs::read(data.join("chat-user-session-b.jsonl")).unwrap(), b"live");
        assert_eq!(fs::read(trash.join("chat-user-session-b.456.jsonl")).unwrap(), b"old");
        let _ = fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[test]
    fn rejects_symlink_sources() {
        use std::os::unix::fs::symlink;
        let root = std::env::temp_dir().join(format!("oneomi-session-trash-symlink-{}", std::process::id()));
        let data = root.join("data");
        let trash = data.join(".trash-sessions");
        let outside = root.join("outside.jsonl");
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&trash).unwrap();
        fs::write(&outside, b"outside").unwrap();
        symlink(&outside, trash.join("chat-user-session-link.123.jsonl")).unwrap();
        assert!(restore_in_dirs(&data, &trash, "session-link", "123").is_err());
        assert!(!data.join("chat-user-session-link.jsonl").exists());
        assert_eq!(fs::read(&outside).unwrap(), b"outside");
        let _ = fs::remove_dir_all(&root);
    }
}
