//! agent 任务的进度与改动审阅（2.0 E2、E3）。
//!
//! 🔴 与 CLI 侧 `cli/agentTask.mjs` 成对实现：目录结构、文件名、改动判定改了一边必须改另一边。
//!    目录名、版本号、跳过名单、控制动作、任务 id 与控制文件名的规则写在
//!    `resources/agent-contract.json`，两边的测试都读它。
//!    agent 只在审阅副本（`agent-tasks/<id>/work/…`）里改文件；这里对比副本与原目录，
//!    用户接受的改动才写回原位置。写回前把原文件备份到 `agent-tasks/<id>/backup/`。
//!
//!    任务目录在数据目录里，codex 的沙箱为了 `oneomi say` 可以写数据目录，
//!    所以 task.json 不可全信：写回时原目录必须在 App 交来的会话授权目录里，
//!    副本必须在任务自己的 work 目录里，相对路径不得含 `..`。

use serde::Deserialize;
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::UNIX_EPOCH;

const TASKS_DIR: &str = "agent-tasks";
const TASK_VERSION: u64 = 1;
/// 版本库与依赖目录不参与审阅，与 CLI 的 SKIP_NAMES 一致。
const SKIP_NAMES: [&str; 5] = [".git", ".hg", ".svn", "node_modules", ".DS_Store"];
/// 审阅时读取的文本上限：超过的文件只能整份接受或拒绝。
const MAX_TEXT_BYTES: u64 = 1024 * 1024;
/// 一次最多列出的改动。
const MAX_CHANGES: usize = 2_000;
const CONTROL_ACTIONS: [&str; 3] = ["pause", "resume", "cancel"];

fn tasks_root() -> Result<PathBuf, String> {
    Ok(crate::paths::data_dir()?.join(TASKS_DIR))
}

/// 任务 id：`t-<base36 时间>-<8 位十六进制>`，与 CLI 的 TASK_ID_RE 一致。
pub fn check_task_id(id: &str) -> Result<(), String> {
    let rest = id.strip_prefix("t-").ok_or("非法任务 id")?;
    let (stamp, tail) = rest.split_once('-').ok_or("非法任务 id")?;
    let stamp_ok = !stamp.is_empty() && stamp.len() <= 16 && stamp.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit());
    let tail_ok = tail.len() == 8 && tail.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b));
    if stamp_ok && tail_ok { Ok(()) } else { Err("非法任务 id".into()) }
}

fn task_dir(id: &str) -> Result<PathBuf, String> {
    check_task_id(id)?;
    Ok(tasks_root()?.join(id))
}

fn read_json(path: &Path) -> Option<Value> {
    let text = fs::read_to_string(path).ok()?;
    serde_json::from_str(&text).ok()
}

fn read_task(id: &str) -> Result<Value, String> {
    let dir = task_dir(id)?;
    let task = read_json(&dir.join("task.json")).ok_or("任务不存在或已清理")?;
    if task.get("version").and_then(Value::as_u64) != Some(TASK_VERSION) || task.get("id").and_then(Value::as_str) != Some(id) {
        return Err("任务文件格式不对".into());
    }
    Ok(task)
}

fn is_closed(dir: &Path) -> bool {
    dir.join("closed.json").exists()
}

/// 列表里的一项：任务状态、进度摘要与审阅状态。
fn summary(id: &str) -> Option<Value> {
    let dir = task_dir(id).ok()?;
    let mut task = read_task(id).ok()?;
    let progress = read_json(&dir.join("progress.json")).unwrap_or(Value::Null);
    let obj = task.as_object_mut()?;
    obj.insert("closed".into(), json!(is_closed(&dir)));
    obj.insert("review".into(), read_json(&dir.join("review.json")).unwrap_or(Value::Null));
    obj.insert("progress".into(), progress);
    Some(task)
}

fn list_ids() -> Vec<String> {
    let Ok(root) = tasks_root() else { return vec![] };
    let Ok(entries) = fs::read_dir(root) else { return vec![] };
    let mut ids: Vec<String> = entries
        .filter_map(|entry| entry.ok()?.file_name().into_string().ok())
        .filter(|name| check_task_id(name).is_ok())
        .collect();
    ids.sort();
    ids.reverse();
    ids
}

/// 会话的任务，新的在前。不传会话时列出全部（最多 50 个）。
#[tauri::command(async)]
pub fn agent_tasks(session: Option<String>) -> Result<Value, String> {
    if let Some(id) = &session {
        crate::agent::check_session_id(id)?;
    }
    let mut tasks = Vec::new();
    for id in list_ids() {
        let Some(item) = summary(&id) else { continue };
        if let Some(session) = &session {
            if item.get("session").and_then(Value::as_str) != Some(session.as_str()) {
                continue;
            }
        }
        tasks.push(item);
        if tasks.len() >= 50 {
            break;
        }
    }
    Ok(json!({ "tasks": tasks }))
}

static CONTROL_SEQ: AtomicU64 = AtomicU64::new(0);

/// 控制请求的文件名。CLI 只取匹配 `control-[A-Za-z0-9-]{1,64}.json` 的文件。
fn control_file_name(ms: i64, pid: u32, seq: u64) -> String {
    format!("control-{ms}-{pid}-{seq}.json")
}

/// 暂停、继续或取消正在运行的任务。watch 每 400ms 取一次。
#[tauri::command(async)]
pub fn agent_task_control(id: String, action: String) -> Result<Value, String> {
    if !CONTROL_ACTIONS.contains(&action.as_str()) {
        return Err("不认识的控制动作".into());
    }
    let dir = task_dir(&id)?;
    let task = read_task(&id)?;
    let state = task.get("state").and_then(Value::as_str).unwrap_or("");
    if state == "finished" {
        return Err("任务已经结束".into());
    }
    let seq = CONTROL_SEQ.fetch_add(1, Ordering::Relaxed);
    let name = control_file_name(crate::agent::now_ms(), std::process::id(), seq);
    let body = json!({ "action": action, "at": crate::agent::chrono_now() });
    crate::store::atomic_write(&dir.join(name), body.to_string().as_bytes())?;
    Ok(json!({ "ok": true }))
}

// ── 改动 ──

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct FileStamp {
    pub size: u64,
    pub mtime_ms: i64,
}

fn stamp(path: &Path) -> Option<FileStamp> {
    let meta = fs::symlink_metadata(path).ok()?;
    if !meta.file_type().is_file() {
        return None;
    }
    let mtime_ms = meta
        .modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    Some(FileStamp { size: meta.len(), mtime_ms })
}

/// 与 CLI 的 scanTree 一致：普通文件，相对路径用「/」，跳过符号链接与 SKIP_NAMES。
pub fn scan_tree(root: &Path) -> BTreeMap<String, FileStamp> {
    let mut files = BTreeMap::new();
    let mut stack = vec![String::new()];
    while let Some(rel) = stack.pop() {
        let dir = if rel.is_empty() { root.to_path_buf() } else { root.join(&rel) };
        let Ok(entries) = fs::read_dir(&dir) else { continue };
        for entry in entries.flatten() {
            let Ok(name) = entry.file_name().into_string() else { continue };
            if SKIP_NAMES.contains(&name.as_str()) {
                continue;
            }
            let child = if rel.is_empty() { name.clone() } else { format!("{rel}/{name}") };
            let Ok(meta) = fs::symlink_metadata(entry.path()) else { continue };
            if meta.file_type().is_symlink() {
                continue;
            }
            if meta.is_dir() {
                stack.push(child);
            } else if meta.is_file() {
                if let Some(s) = stamp(&entry.path()) {
                    files.insert(child, s);
                }
            }
        }
    }
    files
}

/// 相对路径只能由普通组件组成，用「/」分隔。
pub fn check_rel(rel: &str) -> Result<(), String> {
    if rel.is_empty() || rel.len() > 4096 || rel.contains('\\') || rel.contains('\0') || rel.starts_with('/') {
        return Err("非法相对路径".into());
    }
    for part in rel.split('/') {
        if part.is_empty() || part == "." || part == ".." || SKIP_NAMES.contains(&part) {
            return Err("非法相对路径".into());
        }
    }
    let joined = Path::new(rel);
    if joined.components().any(|c| !matches!(c, Component::Normal(_))) {
        return Err("非法相对路径".into());
    }
    Ok(())
}

fn join_rel(base: &Path, rel: &str) -> PathBuf {
    rel.split('/').fold(base.to_path_buf(), |acc, part| acc.join(part))
}

#[derive(Clone, Debug)]
pub struct Root {
    pub index: usize,
    pub original: PathBuf,
    pub staged: PathBuf,
}

/// task.json 里的可写目录。副本必须在任务自己的 work 目录里。
fn write_roots(task: &Value, dir: &Path) -> Vec<Root> {
    let work = dir.join("work");
    let work_real = work.canonicalize().unwrap_or(work);
    task.get("roots")
        .and_then(Value::as_array)
        .map(|roots| {
            roots
                .iter()
                .enumerate()
                .filter_map(|(index, root)| {
                    if root.get("mode").and_then(Value::as_str) != Some("write") {
                        return None;
                    }
                    let original = PathBuf::from(root.get("original")?.as_str()?);
                    let staged = PathBuf::from(root.get("staged")?.as_str()?);
                    if !original.is_absolute() || !staged.is_absolute() {
                        return None;
                    }
                    let staged_real = staged.canonicalize().ok()?;
                    if !staged_real.starts_with(&work_real) || staged_real == work_real {
                        return None;
                    }
                    Some(Root { index, original, staged: staged_real })
                })
                .collect()
        })
        .unwrap_or_default()
}

/// base.json：副本路径 → { 相对路径 → { size, mtimeMs, origMtimeMs? } }。
fn read_base(dir: &Path, task: &Value) -> HashMap<usize, BTreeMap<String, (FileStamp, Option<i64>)>> {
    let base = read_json(&dir.join("base.json")).unwrap_or(Value::Null);
    let roots = base.get("roots").and_then(Value::as_object).cloned().unwrap_or_default();
    let mut out = HashMap::new();
    if let Some(list) = task.get("roots").and_then(Value::as_array) {
        for (index, root) in list.iter().enumerate() {
            let Some(staged) = root.get("staged").and_then(Value::as_str) else { continue };
            let Some(files) = roots.get(staged).and_then(Value::as_object) else { continue };
            let mut map = BTreeMap::new();
            for (rel, info) in files {
                let size = info.get("size").and_then(Value::as_u64).unwrap_or(0);
                let mtime_ms = info.get("mtimeMs").and_then(Value::as_i64).unwrap_or(0);
                let orig = info.get("origMtimeMs").and_then(Value::as_i64);
                map.insert(rel.clone(), (FileStamp { size, mtime_ms }, orig));
            }
            out.insert(index, map);
        }
    }
    out
}

fn same_bytes(a: &Path, b: &Path) -> bool {
    let (Ok(mut fa), Ok(mut fb)) = (fs::File::open(a), fs::File::open(b)) else { return false };
    let mut ba = [0u8; 64 * 1024];
    let mut bb = [0u8; 64 * 1024];
    loop {
        let Ok(na) = read_full(&mut fa, &mut ba) else { return false };
        let Ok(nb) = read_full(&mut fb, &mut bb) else { return false };
        if na != nb || ba[..na] != bb[..nb] {
            return false;
        }
        if na == 0 {
            return true;
        }
    }
}

fn read_full(file: &mut fs::File, buf: &mut [u8]) -> std::io::Result<usize> {
    let mut filled = 0;
    while filled < buf.len() {
        let n = file.read(&mut buf[filled..])?;
        if n == 0 {
            break;
        }
        filled += n;
    }
    Ok(filled)
}

/// 原文件自建副本以来是否被改过（用户在任务期间改了，或 agent 绕过副本直接改了原文件）。
fn original_changed(original: Option<FileStamp>, base: &(FileStamp, Option<i64>)) -> bool {
    let (stamp, orig_mtime) = base;
    match original {
        None => true,
        Some(now) => {
            let reference = orig_mtime.unwrap_or(stamp.mtime_ms);
            // 复制保留修改时间时可能有 1ms 的取整差。
            now.size != stamp.size || (now.mtime_ms - reference).abs() > 1
        }
    }
}

#[derive(Clone, Debug)]
pub struct Change {
    pub root: usize,
    pub rel: String,
    pub kind: &'static str,
    pub original: PathBuf,
    pub staged: PathBuf,
    pub conflict: bool,
    pub original_stamp: Option<FileStamp>,
    pub staged_stamp: Option<FileStamp>,
}

/// 副本相对原目录的全部改动。
pub fn compute_changes(id: &str) -> Result<(Vec<Change>, Vec<Root>), String> {
    let dir = task_dir(id)?;
    let task = read_task(id)?;
    let roots = write_roots(&task, &dir);
    let base = read_base(&dir, &task);
    let mut changes = Vec::new();
    for root in &roots {
        let before = base.get(&root.index).cloned().unwrap_or_default();
        let now = scan_tree(&root.staged);
        for (rel, staged_stamp) in &now {
            let original = join_rel(&root.original, rel);
            let original_stamp = stamp(&original);
            match before.get(rel) {
                None => changes.push(Change {
                    root: root.index,
                    rel: rel.clone(),
                    kind: "added",
                    conflict: fs::symlink_metadata(&original).is_ok(),
                    original,
                    staged: join_rel(&root.staged, rel),
                    original_stamp,
                    staged_stamp: Some(*staged_stamp),
                }),
                Some(entry) => {
                    if entry.0 == *staged_stamp {
                        continue;
                    }
                    let staged = join_rel(&root.staged, rel);
                    if same_bytes(&staged, &original) {
                        continue;
                    }
                    changes.push(Change {
                        root: root.index,
                        rel: rel.clone(),
                        kind: "modified",
                        conflict: original_changed(original_stamp, entry),
                        original,
                        staged,
                        original_stamp,
                        staged_stamp: Some(*staged_stamp),
                    });
                }
            }
            if changes.len() >= MAX_CHANGES {
                return Ok((changes, roots));
            }
        }
        for (rel, entry) in &before {
            if now.contains_key(rel) {
                continue;
            }
            let original = join_rel(&root.original, rel);
            let original_stamp = stamp(&original);
            if original_stamp.is_none() {
                // 原文件也已经不在了：没有可写回的东西。
                continue;
            }
            changes.push(Change {
                root: root.index,
                rel: rel.clone(),
                kind: "deleted",
                conflict: original_changed(original_stamp, entry),
                original,
                staged: join_rel(&root.staged, rel),
                original_stamp,
                staged_stamp: None,
            });
            if changes.len() >= MAX_CHANGES {
                return Ok((changes, roots));
            }
        }
    }
    Ok((changes, roots))
}

fn stamp_json(stamp: Option<FileStamp>) -> Value {
    stamp.map(|s| json!({ "size": s.size, "mtimeMs": s.mtime_ms })).unwrap_or(Value::Null)
}

fn decision_key(root: usize, rel: &str) -> String {
    format!("{root}:{rel}")
}

fn read_review(dir: &Path) -> Map<String, Value> {
    read_json(&dir.join("review.json"))
        .and_then(|value| value.get("decisions").and_then(Value::as_object).cloned())
        .unwrap_or_default()
}

/// 改动列表。已经接受或拒绝过的改动带上 decision。
#[tauri::command(async)]
pub fn agent_task_changes(id: String) -> Result<Value, String> {
    let dir = task_dir(&id)?;
    let (changes, roots) = compute_changes(&id)?;
    let decisions = read_review(&dir);
    let list: Vec<Value> = changes
        .iter()
        .map(|change| {
            json!({
                "root": change.root,
                "rel": change.rel,
                "kind": change.kind,
                "original": change.original.to_string_lossy(),
                "staged": change.staged.to_string_lossy(),
                "conflict": change.conflict,
                "originalStamp": stamp_json(change.original_stamp),
                "stagedStamp": stamp_json(change.staged_stamp),
                "decision": decisions.get(&decision_key(change.root, &change.rel)).cloned().unwrap_or(Value::Null),
            })
        })
        .collect();
    let roots: Vec<Value> = roots
        .iter()
        .map(|root| json!({ "index": root.index, "original": root.original.to_string_lossy(), "staged": root.staged.to_string_lossy() }))
        .collect();
    Ok(json!({ "changes": list, "roots": roots, "truncated": changes.len() >= MAX_CHANGES, "closed": is_closed(&dir) }))
}

fn read_side(path: &Path) -> Value {
    let Some(file_stamp) = stamp(path) else { return json!({ "exists": false }) };
    if file_stamp.size > MAX_TEXT_BYTES {
        return json!({ "exists": true, "size": file_stamp.size, "tooLarge": true });
    }
    let Ok(bytes) = fs::read(path) else { return json!({ "exists": true, "size": file_stamp.size, "unreadable": true }) };
    let binary = bytes.iter().take(8192).any(|b| *b == 0);
    match (binary, String::from_utf8(bytes)) {
        (false, Ok(text)) => json!({ "exists": true, "size": file_stamp.size, "text": text, "stamp": stamp_json(Some(file_stamp)) }),
        _ => json!({ "exists": true, "size": file_stamp.size, "binary": true }),
    }
}

/// 一个改动两边的内容。文本超过 1MB 或不是 UTF-8 时只给大小。
#[tauri::command(async)]
pub fn agent_task_file(id: String, root: usize, rel: String) -> Result<Value, String> {
    check_rel(&rel)?;
    let dir = task_dir(&id)?;
    let task = read_task(&id)?;
    let roots = write_roots(&task, &dir);
    let root = roots.iter().find(|r| r.index == root).ok_or("任务里没有这个目录")?;
    Ok(json!({
        "original": read_side(&join_rel(&root.original, &rel)),
        "staged": read_side(&join_rel(&root.staged, &rel)),
    }))
}

#[derive(Deserialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Decision {
    pub root: usize,
    pub rel: String,
    /// accept | reject
    pub action: String,
    /// 逐块接受时由前端合成的新内容；不传时整份采用副本。
    pub content: Option<String>,
    /// 审阅时看到的原文件大小与修改时间；写回前核对，原文件又变了就不写。
    pub expected: Option<ExpectedStamp>,
    /// 原文件在任务期间被改过（冲突）时，用户确认仍然覆盖。
    #[serde(default)]
    pub force: bool,
}

#[derive(Deserialize, Debug, Clone, Copy)]
#[serde(rename_all = "camelCase")]
pub struct ExpectedStamp {
    pub size: u64,
    pub mtime_ms: i64,
}

/// 原路径的父目录解析后必须仍在授权目录里：防止任务期间有人把中间目录换成指向别处的符号链接。
fn check_target(original_root: &Path, target: &Path) -> Result<(), String> {
    let root_real = original_root.canonicalize().map_err(|_| "原目录已不存在".to_string())?;
    let mut parent = target.parent().ok_or("目标没有父目录")?.to_path_buf();
    // 新增文件的父目录可能还不存在：往上找到第一个存在的祖先再比较。
    while !parent.exists() {
        parent = parent.parent().ok_or("目标没有父目录")?.to_path_buf();
    }
    let parent_real = parent.canonicalize().map_err(|e| format!("读取目录失败：{e}"))?;
    if !parent_real.starts_with(&root_real) {
        return Err("目标路径不在授权目录里".into());
    }
    if let Ok(meta) = fs::symlink_metadata(target) {
        if meta.file_type().is_symlink() {
            return Err("目标是符号链接，不写回".into());
        }
    }
    Ok(())
}

/// 把原文件移进任务的备份目录，作为写回前的可恢复副本。
fn backup(dir: &Path, change: &Change) -> Result<PathBuf, String> {
    let target = join_rel(&dir.join("backup").join(change.root.to_string()), &change.rel);
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("建备份目录失败：{e}"))?;
    }
    let _ = fs::remove_file(&target);
    fs::copy(&change.original, &target).map_err(|e| format!("备份原文件失败：{e}"))?;
    Ok(target)
}

fn apply_one(dir: &Path, change: &Change, decision: &Decision) -> Result<&'static str, String> {
    if decision.action == "reject" {
        return Ok("rejected");
    }
    if decision.action != "accept" {
        return Err("不认识的审阅动作".into());
    }
    if change.conflict && !decision.force {
        return Err("原文件在任务期间被改过，确认覆盖后才能接受".into());
    }
    if let Some(expected) = decision.expected {
        let now = stamp(&change.original);
        if now.map(|s| (s.size, s.mtime_ms)) != Some((expected.size, expected.mtime_ms)) {
            return Err("原文件在审阅期间又被改过，请刷新后重新审阅".into());
        }
    }
    let root_path = change.original.ancestors().nth(change.rel.split('/').count()).ok_or("目标路径不对")?.to_path_buf();
    check_target(&root_path, &change.original)?;
    match change.kind {
        "modified" => {
            let bytes = match &decision.content {
                Some(text) => text.clone().into_bytes(),
                None => fs::read(&change.staged).map_err(|e| format!("读取副本失败：{e}"))?,
            };
            backup(dir, change)?;
            crate::store::atomic_write(&change.original, &bytes)?;
            Ok(if decision.content.is_some() { "partial" } else { "accepted" })
        }
        "added" => {
            let bytes = match &decision.content {
                Some(text) => text.clone().into_bytes(),
                None => fs::read(&change.staged).map_err(|e| format!("读取副本失败：{e}"))?,
            };
            let parent = change.original.parent().ok_or("目标没有父目录")?;
            fs::create_dir_all(parent).map_err(|e| format!("建目录失败：{e}"))?;
            if fs::symlink_metadata(&change.original).is_ok() {
                if !decision.force {
                    return Err("原位置已有同名文件，确认覆盖后才能接受".into());
                }
                backup(dir, change)?;
                crate::store::atomic_write(&change.original, &bytes)?;
            } else {
                crate::store::atomic_create_new(&change.original, &bytes)?;
            }
            Ok("accepted")
        }
        "deleted" => {
            // 删除不直接删：原文件移进任务的备份目录，可以从那里找回。
            backup(dir, change)?;
            fs::remove_file(&change.original).map_err(|e| format!("删除原文件失败：{e}"))?;
            Ok("accepted")
        }
        _ => Err("不认识的改动类型".into()),
    }
}

fn canonical_set(paths: &[String]) -> Vec<PathBuf> {
    paths.iter().filter_map(|p| Path::new(p).canonicalize().ok()).collect()
}

/// 写回审阅结果。authorized 是 App 记录的会话授权目录：原目录不在其中的改动一律不写。
#[tauri::command(async)]
pub fn agent_task_apply(id: String, decisions: Vec<Decision>, authorized: Vec<String>) -> Result<Value, String> {
    let dir = task_dir(&id)?;
    let task = read_task(&id)?;
    if task.get("state").and_then(Value::as_str) != Some("finished") {
        return Err("任务还在运行，结束后才能审阅".into());
    }
    if is_closed(&dir) {
        return Err("这个任务已经结束审阅".into());
    }
    let allowed = canonical_set(&authorized);
    let (changes, _) = compute_changes(&id)?;
    let mut review = read_review(&dir);
    let mut applied = Vec::new();
    let mut failed = Vec::new();
    for decision in &decisions {
        if let Err(error) = check_rel(&decision.rel) {
            failed.push(json!({ "root": decision.root, "rel": decision.rel, "error": error }));
            continue;
        }
        let Some(change) = changes.iter().find(|c| c.root == decision.root && c.rel == decision.rel) else {
            failed.push(json!({ "root": decision.root, "rel": decision.rel, "error": "这处改动已经不存在，请刷新" }));
            continue;
        };
        if decision.action == "accept" {
            let root_path = change.original.ancestors().nth(change.rel.split('/').count()).map(Path::to_path_buf);
            let ok = root_path
                .and_then(|p| p.canonicalize().ok())
                .map(|p| allowed.iter().any(|a| a == &p))
                .unwrap_or(false);
            if !ok {
                failed.push(json!({ "root": decision.root, "rel": decision.rel, "error": "这个目录已不在会话的授权目录里" }));
                continue;
            }
        }
        match apply_one(&dir, change, decision) {
            Ok(result) => {
                review.insert(decision_key(change.root, &change.rel), json!({ "action": result, "at": crate::agent::chrono_now() }));
                applied.push(json!({ "root": change.root, "rel": change.rel, "result": result }));
            }
            Err(error) => failed.push(json!({ "root": change.root, "rel": change.rel, "error": error })),
        }
    }
    let body = json!({ "version": 1, "decisions": review });
    crate::store::atomic_write(&dir.join("review.json"), serde_json::to_string_pretty(&body).unwrap_or_default().as_bytes())?;
    // 接受后副本与原文件一致，不再算改动；拒绝的改动按记录算已处理。
    let (left, _) = compute_changes(&id)?;
    let pending = left.iter().filter(|c| !review.contains_key(&decision_key(c.root, &c.rel))).count();
    let closed = pending == 0;
    if closed {
        let note = json!({ "at": crate::agent::chrono_now(), "by": "app", "reason": "reviewed" });
        crate::store::atomic_write(&dir.join("closed.json"), note.to_string().as_bytes())?;
    }
    Ok(json!({ "applied": applied, "failed": failed, "pending": pending, "closed": closed }))
}

/// 放弃任务：全部改动不写回，结束审阅。副本保留到清理期满。
#[tauri::command(async)]
pub fn agent_task_discard(id: String) -> Result<Value, String> {
    let dir = task_dir(&id)?;
    let task = read_task(&id)?;
    if task.get("state").and_then(Value::as_str) != Some("finished") {
        return Err("任务还在运行，先取消再放弃".into());
    }
    let note = json!({ "at": crate::agent::chrono_now(), "by": "app", "reason": "discarded" });
    crate::store::atomic_write(&dir.join("closed.json"), note.to_string().as_bytes())?;
    Ok(json!({ "closed": true }))
}

#[cfg(test)]
mod tests {
    use super::*;

    // 不改 ONEOMI_HOME：其他模块的测试并行运行，共用本进程的临时数据目录。
    // 每个夹具用自己的任务 id、会话与原目录，互不干扰。
    static NEXT: AtomicU64 = AtomicU64::new(0);

    struct Fixture {
        user: PathBuf,
        docs: PathBuf,
        id: String,
        session: String,
        staged: PathBuf,
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.user);
            if let Ok(dir) = task_dir(&self.id) {
                let _ = fs::remove_dir_all(dir);
            }
        }
    }

    fn write(path: &Path, text: &str) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, text).unwrap();
    }

    fn copy_tree(from: &Path, to: &Path) {
        fs::create_dir_all(to).unwrap();
        for entry in fs::read_dir(from).unwrap().flatten() {
            let dest = to.join(entry.file_name());
            if entry.file_type().unwrap().is_dir() {
                copy_tree(&entry.path(), &dest);
            } else {
                fs::copy(entry.path(), &dest).unwrap();
                let mtime = fs::metadata(entry.path()).unwrap().modified().unwrap();
                fs::File::options().write(true).open(&dest).unwrap().set_modified(mtime).unwrap();
            }
        }
    }

    /// 按 CLI 的格式手工搭一个任务：原目录 docs，副本 work/0-docs，base 取自副本。
    fn fixture() -> Fixture {
        let n = NEXT.fetch_add(1, Ordering::Relaxed);
        let user = std::env::temp_dir().join(format!("oneomi-agent-task-user-{}-{n}", std::process::id()));
        let _ = fs::remove_dir_all(&user);
        let docs = user.join("docs");
        write(&docs.join("a.md"), "第一行\n第二行\n");
        write(&docs.join("old.md"), "要删\n");
        write(&docs.join("sub/b.txt"), "B\n");
        let id = format!("t-{n}x{}-0123abcd", std::process::id()).replace('x', "z");
        let session = format!("session-{n}");
        let dir = tasks_root().unwrap().join(&id);
        let _ = fs::remove_dir_all(&dir);
        let staged = dir.join("work").join("0-docs");
        copy_tree(&docs, &staged);
        let staged = staged.canonicalize().unwrap();
        let docs = docs.canonicalize().unwrap();
        let mut files = Map::new();
        for (rel, s) in scan_tree(&staged) {
            files.insert(rel, json!({ "size": s.size, "mtimeMs": s.mtime_ms }));
        }
        let base = json!({ "version": 1, "roots": { staged.to_string_lossy(): files } });
        fs::write(dir.join("base.json"), base.to_string()).unwrap();
        let task = json!({
            "version": 1, "id": id, "session": session, "agent": "codex", "state": "finished", "outcome": "ok",
            "roots": [{ "original": docs.to_string_lossy(), "staged": staged.to_string_lossy(), "mode": "write", "active": true }],
            "runs": [],
        });
        fs::write(dir.join("task.json"), task.to_string()).unwrap();
        Fixture { user, docs, id, session, staged }
    }

    fn accept(root: usize, rel: &str) -> Decision {
        Decision { root, rel: rel.into(), action: "accept".into(), content: None, expected: None, force: false }
    }

    /// 规则的唯一出处是 resources/agent-contract.json；CLI 侧由
    /// scripts/agent-contract-test.mjs 读同一份文件。
    #[test]
    fn task_rules_match_the_shared_contract() {
        let contract: Value = serde_json::from_str(include_str!("../resources/agent-contract.json")).unwrap();
        let spec = &contract["agentTasks"];
        let strings = |value: &Value| -> Vec<String> {
            value.as_array().unwrap().iter().map(|item| item.as_str().unwrap().to_string()).collect()
        };
        assert_eq!(spec["dir"].as_str(), Some(TASKS_DIR));
        assert_eq!(spec["version"].as_u64(), Some(TASK_VERSION));
        assert_eq!(strings(&spec["skipNames"]), SKIP_NAMES);
        assert_eq!(strings(&spec["controlActions"]), CONTROL_ACTIONS);
        for id in strings(&spec["taskIds"]["valid"]) {
            assert!(check_task_id(&id).is_ok(), "契约里合法的任务 id 被拒绝：{id}");
        }
        for id in strings(&spec["taskIds"]["invalid"]) {
            assert!(check_task_id(&id).is_err(), "契约里非法的任务 id 被接受：{id}");
        }
        let writes = &spec["controlFiles"]["appWrites"];
        let name = control_file_name(
            writes["ms"].as_i64().unwrap(),
            writes["pid"].as_u64().unwrap() as u32,
            writes["seq"].as_u64().unwrap(),
        );
        assert_eq!(Some(name.as_str()), writes["name"].as_str());
    }

    #[test]
    fn relative_paths_are_strict() {
        assert!(check_rel("a/b.md").is_ok());
        for bad in ["", "/etc/passwd", "../x", "a/../b", "a//b", "a\\b", ".git/HEAD", "a/./b"] {
            assert!(check_rel(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn changes_list_added_modified_deleted_and_skip_untouched() {
        let f = fixture();
        assert!(compute_changes(&f.id).unwrap().0.is_empty(), "刚建好的副本没有改动");
        write(&f.staged.join("a.md"), "第一行\n改过的第二行\n");
        write(&f.staged.join("new.md"), "新文件\n");
        fs::remove_file(f.staged.join("old.md")).unwrap();
        // 改了修改时间但内容没变：不算改动。
        let same = f.staged.join("sub/b.txt");
        fs::File::options().write(true).open(&same).unwrap().set_modified(std::time::SystemTime::now()).unwrap();
        let (changes, _) = compute_changes(&f.id).unwrap();
        let mut kinds: Vec<(String, &str, bool)> = changes.iter().map(|c| (c.rel.clone(), c.kind, c.conflict)).collect();
        kinds.sort();
        assert_eq!(kinds, vec![
            ("a.md".to_string(), "modified", false),
            ("new.md".to_string(), "added", false),
            ("old.md".to_string(), "deleted", false),
        ]);
    }

    #[test]
    fn apply_writes_back_only_accepted_changes_with_backup() {
        let f = fixture();
        write(&f.staged.join("a.md"), "第一行\n改过的第二行\n");
        write(&f.staged.join("new.md"), "新文件\n");
        fs::remove_file(f.staged.join("old.md")).unwrap();
        let authorized = vec![f.docs.to_string_lossy().to_string()];
        let reject = Decision { action: "reject".into(), ..accept(0, "new.md") };
        let result = agent_task_apply(f.id.clone(), vec![accept(0, "a.md"), reject, accept(0, "old.md")], authorized).unwrap();
        assert_eq!(result["failed"].as_array().unwrap().len(), 0, "{result}");
        assert_eq!(fs::read_to_string(f.docs.join("a.md")).unwrap(), "第一行\n改过的第二行\n");
        assert!(!f.docs.join("new.md").exists(), "拒绝的新文件不写回");
        assert!(!f.docs.join("old.md").exists(), "接受的删除生效");
        let backup = tasks_root().unwrap().join(&f.id).join("backup/0");
        assert_eq!(fs::read_to_string(backup.join("a.md")).unwrap(), "第一行\n第二行\n", "写回前备份原文件");
        assert_eq!(fs::read_to_string(backup.join("old.md")).unwrap(), "要删\n", "删除的文件可以从备份找回");
        assert_eq!(result["closed"], json!(true), "全部改动处理完后结束审阅");
        let again = agent_task_apply(f.id.clone(), vec![accept(0, "new.md")], vec![]).unwrap_err();
        assert!(again.contains("已经结束审阅"));
    }

    #[test]
    fn partial_accept_writes_merged_content() {
        let f = fixture();
        write(&f.staged.join("a.md"), "改过的第一行\n改过的第二行\n");
        let merged = Decision { content: Some("改过的第一行\n第二行\n".into()), ..accept(0, "a.md") };
        let result = agent_task_apply(f.id.clone(), vec![merged], vec![f.docs.to_string_lossy().to_string()]).unwrap();
        assert_eq!(result["applied"][0]["result"], json!("partial"));
        assert_eq!(fs::read_to_string(f.docs.join("a.md")).unwrap(), "改过的第一行\n第二行\n");
        assert_eq!(result["closed"], json!(true), "逐块接受也算处理过");
    }

    #[test]
    fn conflicts_and_unauthorized_roots_are_not_written() {
        let f = fixture();
        write(&f.staged.join("a.md"), "agent 的版本\n");
        std::thread::sleep(std::time::Duration::from_millis(5));
        write(&f.docs.join("a.md"), "用户在任务期间改的版本\n");
        let (changes, _) = compute_changes(&f.id).unwrap();
        assert!(changes.iter().any(|c| c.rel == "a.md" && c.conflict), "原文件被改过时标为冲突");
        let authorized = vec![f.docs.to_string_lossy().to_string()];
        let result = agent_task_apply(f.id.clone(), vec![accept(0, "a.md")], authorized.clone()).unwrap();
        assert!(result["failed"][0]["error"].as_str().unwrap().contains("确认覆盖"));
        assert_eq!(fs::read_to_string(f.docs.join("a.md")).unwrap(), "用户在任务期间改的版本\n");
        let unauthorized = agent_task_apply(f.id.clone(), vec![Decision { force: true, ..accept(0, "a.md") }], vec![]).unwrap();
        assert!(unauthorized["failed"][0]["error"].as_str().unwrap().contains("授权目录"));
        let stale = Decision { force: true, expected: Some(ExpectedStamp { size: 1, mtime_ms: 1 }), ..accept(0, "a.md") };
        let stale = agent_task_apply(f.id.clone(), vec![stale], authorized.clone()).unwrap();
        assert!(stale["failed"][0]["error"].as_str().unwrap().contains("审阅期间又被改过"));
        let forced = agent_task_apply(f.id.clone(), vec![Decision { force: true, ..accept(0, "a.md") }], authorized).unwrap();
        assert_eq!(forced["applied"].as_array().unwrap().len(), 1, "{forced}");
        assert_eq!(fs::read_to_string(f.docs.join("a.md")).unwrap(), "agent 的版本\n");
    }

    #[test]
    fn staged_root_outside_the_task_work_dir_is_ignored() {
        let f = fixture();
        let dir = tasks_root().unwrap().join(&f.id);
        let task = json!({
            "version": 1, "id": f.id, "session": f.session, "agent": "codex", "state": "finished",
            "roots": [{ "original": f.docs.to_string_lossy(), "staged": f.docs.to_string_lossy(), "mode": "write", "active": true }],
        });
        fs::write(dir.join("task.json"), task.to_string()).unwrap();
        assert!(compute_changes(&f.id).unwrap().1.is_empty(), "副本不在任务的 work 目录里时不认");
    }

    #[test]
    fn control_requests_are_written_for_running_tasks_only() {
        let f = fixture();
        let dir = tasks_root().unwrap().join(&f.id);
        assert!(agent_task_control(f.id.clone(), "pause".into()).unwrap_err().contains("已经结束"));
        let mut task = read_task(&f.id).unwrap();
        task["state"] = json!("running");
        fs::write(dir.join("task.json"), task.to_string()).unwrap();
        assert!(agent_task_control(f.id.clone(), "rm".into()).is_err());
        agent_task_control(f.id.clone(), "cancel".into()).unwrap();
        let names: Vec<String> = fs::read_dir(&dir).unwrap().flatten().map(|e| e.file_name().to_string_lossy().to_string()).collect();
        let control = names.iter().find(|n| n.starts_with("control-")).expect("写了控制请求");
        let body = read_json(&dir.join(control)).unwrap();
        assert_eq!(body["action"], json!("cancel"));
        assert!(agent_task_apply(f.id.clone(), vec![], vec![]).unwrap_err().contains("还在运行"));
    }

    #[test]
    fn listing_filters_by_session() {
        let f = fixture();
        let mine = agent_tasks(Some(f.session.clone())).unwrap();
        assert_eq!(mine["tasks"].as_array().unwrap().len(), 1);
        assert_eq!(mine["tasks"][0]["closed"], json!(false));
        assert!(agent_tasks(Some("nobody-has-this-session".into())).unwrap()["tasks"].as_array().unwrap().is_empty());
        assert!(agent_tasks(Some("../x".into())).is_err(), "会话 id 照样校验");
        agent_task_discard(f.id.clone()).unwrap();
        assert_eq!(agent_tasks(Some(f.session.clone())).unwrap()["tasks"][0]["closed"], json!(true));
    }
}
