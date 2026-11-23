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
    let mut task = read_json(&dir.join("task.json")).ok_or("任务不存在或已清理")?;
    if task.get("version").and_then(Value::as_u64) != Some(TASK_VERSION) || task.get("id").and_then(Value::as_str) != Some(id) {
        return Err("任务文件格式不对".into());
    }
    settle_orphan(&dir, &mut task, crate::proc::pid_alive, crate::agent::is_agent_online);
    Ok(task)
}

/// 「运行中」的任务已经没有 watch 在跑（App 崩溃、watch 被杀、电脑重启）时，由 App 结算为中断。
///
/// 🔴 以前只有 watch 启动时的 `settleTasks` 会结算，watch 不再启动，任务就永远是「运行中」：
///    取消没人执行，审阅和放弃又都要求任务已结束，用户无路可走。
///    task.json 里有 watchPid 时看这个进程；旧任务没有 watchPid，看有没有 agent 在线。
fn settle_orphan(dir: &Path, task: &mut Value, pid_alive: impl Fn(u32) -> bool, agent_online: impl Fn() -> bool) {
    let state = task.get("state").and_then(Value::as_str).unwrap_or("");
    if state != "running" && state != "paused" {
        return;
    }
    let alive = match task.get("watchPid").and_then(Value::as_u64) {
        Some(pid) => u32::try_from(pid).map(&pid_alive).unwrap_or(false),
        None => agent_online(),
    };
    if alive {
        return;
    }
    let Some(obj) = task.as_object_mut() else { return };
    obj.insert("state".into(), json!("finished"));
    obj.insert("outcome".into(), json!("interrupted"));
    obj.insert("note".into(), json!("运行任务的 watch 已退出，任务中断；副本里的改动仍可审阅"));
    obj.insert("updatedAt".into(), json!(crate::agent::chrono_now()));
    if let Ok(bytes) = serde_json::to_vec_pretty(task) {
        let _ = crate::store::atomic_write(&dir.join("task.json"), &bytes);
    }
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

/// 副本相对原目录的改动，及「还有没列出的未决改动」。
///
/// `decided` 是 review.json 里已经处理过的改动。上限只数未决的改动：已处理的改动
/// 另有自己的上限，不占未决的名额。否则拒绝掉的改动一直留在前 `MAX_CHANGES` 项里，
/// 后面的改动永远列不出来，审阅也会在还有未决改动时提前结束（QA-05）。
pub fn compute_changes(id: &str, decided: &Map<String, Value>) -> Result<(Vec<Change>, Vec<Root>, bool), String> {
    let dir = task_dir(id)?;
    let task = read_task(id)?;
    let roots = write_roots(&task, &dir);
    let base = read_base(&dir, &task);
    let mut changes = Vec::new();
    let (mut open, mut done) = (0usize, 0usize);
    // 收下一项改动；返回 true 表示未决改动超出上限，停止扫描。
    let mut take = |changes: &mut Vec<Change>, change: Change| -> bool {
        if decided.contains_key(&decision_key(change.root, &change.rel)) {
            if done < MAX_CHANGES {
                done += 1;
                changes.push(change);
            }
            return false;
        }
        if open == MAX_CHANGES {
            return true;
        }
        open += 1;
        changes.push(change);
        false
    };
    for root in &roots {
        let before = base.get(&root.index).cloned().unwrap_or_default();
        let now = scan_tree(&root.staged);
        for (rel, staged_stamp) in &now {
            let original = join_rel(&root.original, rel);
            let original_stamp = stamp(&original);
            let change = match before.get(rel) {
                None => Change {
                    root: root.index,
                    rel: rel.clone(),
                    kind: "added",
                    conflict: fs::symlink_metadata(&original).is_ok(),
                    original,
                    staged: join_rel(&root.staged, rel),
                    original_stamp,
                    staged_stamp: Some(*staged_stamp),
                },
                Some(entry) => {
                    if entry.0 == *staged_stamp {
                        continue;
                    }
                    let staged = join_rel(&root.staged, rel);
                    if same_bytes(&staged, &original) {
                        continue;
                    }
                    Change {
                        root: root.index,
                        rel: rel.clone(),
                        kind: "modified",
                        conflict: original_changed(original_stamp, entry),
                        original,
                        staged,
                        original_stamp,
                        staged_stamp: Some(*staged_stamp),
                    }
                }
            };
            if take(&mut changes, change) {
                return Ok((changes, roots, true));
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
            let change = Change {
                root: root.index,
                rel: rel.clone(),
                kind: "deleted",
                conflict: original_changed(original_stamp, entry),
                original,
                staged: join_rel(&root.staged, rel),
                original_stamp,
                staged_stamp: None,
            };
            if take(&mut changes, change) {
                return Ok((changes, roots, true));
            }
        }
    }
    Ok((changes, roots, false))
}

/// 审阅最多列出多少个「原目录里绕过副本的改动」。
const MAX_OUTSIDE_CHANGES: usize = 200;

/// 原目录里不经过审阅副本发生的改动：自建副本以来原文件被改、被删，或多出了新文件，
/// 而副本里对应的文件没变。
///
/// 🔴 审阅副本只对 codex 的沙箱是硬边界。claude 的 Bash、minimax、hermes 都能直接写原目录，
///    这些改动不会出现在「副本 vs 基线」的列表里。这里把它们列出来，界面据此提醒用户：
///    审阅范围之外还有改动。用户自己在任务期间改的文件也会出现在这里。
pub fn outside_changes(id: &str) -> Result<(Vec<Value>, bool), String> {
    let dir = task_dir(id)?;
    let task = read_task(id)?;
    let roots = write_roots(&task, &dir);
    let base = read_base(&dir, &task);
    let mut out = Vec::new();
    let mut push = |root: usize, rel: &str, kind: &str| -> bool {
        if out.len() == MAX_OUTSIDE_CHANGES {
            return true;
        }
        out.push(json!({ "root": root, "rel": rel, "kind": kind }));
        false
    };
    for root in &roots {
        let Some(before) = base.get(&root.index) else { continue };
        let staged_now = scan_tree(&root.staged);
        let original_now = scan_tree(&root.original);
        for (rel, entry) in before {
            // 副本里这个文件也改了：会作为普通改动出现在审阅里，并标冲突。
            if staged_now.get(rel) != Some(&entry.0) {
                continue;
            }
            let kind = match original_now.get(rel) {
                None => "deleted",
                Some(now) if original_changed(Some(*now), entry) => "modified",
                Some(_) => continue,
            };
            if push(root.index, rel, kind) {
                return Ok((out, true));
            }
        }
        for rel in original_now.keys() {
            if !before.contains_key(rel) && !staged_now.contains_key(rel) && push(root.index, rel, "added") {
                return Ok((out, true));
            }
        }
    }
    Ok((out, false))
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
    let decisions = read_review(&dir);
    let (changes, roots, truncated) = compute_changes(&id, &decisions)?;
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
    let (outside, outside_truncated) = outside_changes(&id)?;
    Ok(json!({
        "changes": list,
        "roots": roots,
        "truncated": truncated,
        "closed": is_closed(&dir),
        "outside": outside,
        "outsideTruncated": outside_truncated,
    }))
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
    /// 审阅时看到的副本大小与修改时间（副本已删除时不传）。接受时必须与写回那一刻的副本一致：
    /// 写回的只能是用户看过的那一版，副本在审阅期间又被改过就拒绝。
    pub expected_staged: Option<ExpectedStamp>,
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
    let staged_now = stamp(&change.staged).map(|s| (s.size, s.mtime_ms));
    if staged_now != decision.expected_staged.map(|s| (s.size, s.mtime_ms)) {
        return Err(if decision.expected_staged.is_none() && staged_now.is_some() {
            "缺少审阅时的副本版本，请刷新后重新审阅".into()
        } else {
            "副本在审阅期间又被改过，请刷新后重新审阅".into()
        });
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
    let mut review = read_review(&dir);
    let (changes, _, _) = compute_changes(&id, &review)?;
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
    let (left, _, more) = compute_changes(&id, &review)?;
    let pending = left.iter().filter(|c| !review.contains_key(&decision_key(c.root, &c.rel))).count();
    // 还有没列出的未决改动时不结束，pending 至少是已列出的那些。
    let closed = pending == 0 && !more;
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

    /// 接受副本的当前版本：按审阅界面的做法带上副本状态（副本已删除时为 None）。
    fn accept(f: &Fixture, root: usize, rel: &str) -> Decision {
        let seen = stamp(&join_rel(&f.staged, rel)).map(|s| ExpectedStamp { size: s.size, mtime_ms: s.mtime_ms });
        Decision { root, rel: rel.into(), action: "accept".into(), content: None, expected: None, expected_staged: seen, force: false }
    }

    #[test]
    fn running_tasks_without_a_live_watch_are_settled_by_the_app() {
        let f = fixture();
        let dir = task_dir(&f.id).unwrap();
        let mut task = read_json(&dir.join("task.json")).unwrap();
        task["state"] = json!("running");
        task["watchPid"] = json!(424242);
        // watch 还活着：保持运行中。
        let mut live = task.clone();
        settle_orphan(&dir, &mut live, |_| true, || false);
        assert_eq!(live["state"], "running");
        // watch 不在了：结算为中断并落盘，审阅和放弃都能用。
        settle_orphan(&dir, &mut task, |_| false, || true);
        assert_eq!(task["state"], "finished");
        assert_eq!(task["outcome"], "interrupted");
        assert_eq!(read_json(&dir.join("task.json")).unwrap()["outcome"], "interrupted");
        // 旧任务没有 watchPid：有 agent 在线就不动。
        let mut old = json!({ "state": "paused" });
        settle_orphan(&dir, &mut old, |_| false, || true);
        assert_eq!(old["state"], "paused");
        assert!(agent_task_discard(f.id.clone()).is_ok());
    }

    /// agent 绕过副本直接改原目录时，审阅要能列出来，不能只看副本。
    #[test]
    fn writes_that_bypass_the_review_copy_are_listed() {
        let f = fixture();
        assert!(outside_changes(&f.id).unwrap().0.is_empty());
        std::thread::sleep(std::time::Duration::from_millis(5));
        fs::write(f.docs.join("a.md"), "agent 直接改了原文件\n").unwrap();
        fs::remove_file(f.docs.join("old.md")).unwrap();
        fs::write(f.docs.join("new.md"), "直接新建\n").unwrap();
        // 副本里改了的文件属于普通改动，不重复列。
        fs::write(f.staged.join("sub/b.txt"), "副本里改\n").unwrap();
        fs::write(f.docs.join("sub/b.txt"), "原文件也改\n").unwrap();
        let (outside, truncated) = outside_changes(&f.id).unwrap();
        assert!(!truncated);
        let mut kinds: Vec<(String, String)> = outside
            .iter()
            .map(|item| (item["rel"].as_str().unwrap().to_string(), item["kind"].as_str().unwrap().to_string()))
            .collect();
        kinds.sort();
        assert_eq!(
            kinds,
            vec![
                ("a.md".into(), "modified".into()),
                ("new.md".into(), "added".into()),
                ("old.md".into(), "deleted".into()),
            ]
        );
        let listed = agent_task_changes(f.id.clone()).unwrap();
        assert_eq!(listed["outside"].as_array().unwrap().len(), 3);
    }

    /// QA-05：上限只数未决改动；已处理的改动不挤掉后面的改动，最后一项处理完才结束审阅。
    #[test]
    fn large_reviews_list_the_rest_and_close_only_after_the_last_change() {
        let decide = |f: &Fixture, action: &str, rels: &[String]| -> Vec<Decision> {
            rels.iter()
                .map(|rel| if action == "accept" { accept(f, 0, rel) } else { Decision { action: "reject".into(), ..accept(f, 0, rel) } })
                .collect()
        };
        let open_rels = |id: &str| -> (Vec<String>, bool) {
            let listed = agent_task_changes(id.to_string()).unwrap();
            let rels = listed["changes"].as_array().unwrap().iter()
                .filter(|item| item["decision"].is_null())
                .map(|item| item["rel"].as_str().unwrap().to_string())
                .collect();
            (rels, listed["truncated"].as_bool().unwrap())
        };
        for total in [MAX_CHANGES - 1, MAX_CHANGES, MAX_CHANGES + 1] {
            let f = fixture();
            let authorized = vec![f.docs.to_string_lossy().to_string()];
            for index in 0..total {
                fs::create_dir_all(f.staged.join("bulk")).unwrap();
                fs::write(f.staged.join(format!("bulk/f{index:05}.txt")), format!("{index}\n")).unwrap();
            }
            let (first, truncated) = open_rels(&f.id);
            assert_eq!(first.len(), total.min(MAX_CHANGES), "{total}");
            assert_eq!(truncated, total > MAX_CHANGES, "{total}：正好 {MAX_CHANGES} 项时不算截断");

            // 混合的一批：拒绝 1000 项、接受 500 项，其余留着不决定。
            let mut batch = decide(&f, "reject", &first[..1000]);
            batch.extend(decide(&f, "accept", &first[1000..1500]));
            let result = agent_task_apply(f.id.clone(), batch, authorized.clone()).unwrap();
            assert_eq!(result["failed"].as_array().unwrap().len(), 0, "{total}");
            assert_eq!(result["pending"], json!(total - 1500), "{total}");
            assert_eq!(result["closed"], json!(false), "{total}");

            // 已处理的改动不占名额：剩下的（包括第一次没列出的）全部列出来。
            let (rest, truncated) = open_rels(&f.id);
            assert_eq!(rest.len(), total - 1500, "{total}");
            assert!(!truncated, "{total}");
            if total > MAX_CHANGES {
                assert!(rest.iter().any(|rel| !first.contains(rel)), "第一次没列出的改动出现了");
            }
            let result = agent_task_apply(f.id.clone(), decide(&f, "reject", &rest), authorized).unwrap();
            assert_eq!(result["pending"], json!(0), "{total}");
            assert_eq!(result["closed"], json!(true), "{total}：最后一项处理完才结束");
            assert!(f.docs.join("bulk/f01200.txt").exists(), "{total}：接受的文件写回了");
            assert!(!f.docs.join("bulk/f00000.txt").exists(), "{total}：拒绝的文件没有写回");
        }
    }

    /// 只拒绝前 2000 项时，第 2001 项还在：不得结束审阅（报告里的复现）。
    #[test]
    fn rejecting_the_first_window_does_not_close_a_larger_review() {
        let f = fixture();
        fs::create_dir_all(f.staged.join("bulk")).unwrap();
        for index in 0..=MAX_CHANGES {
            fs::write(f.staged.join(format!("bulk/f{index:05}.txt")), "x\n").unwrap();
        }
        let listed = agent_task_changes(f.id.clone()).unwrap();
        let rejects: Vec<Decision> = listed["changes"].as_array().unwrap().iter()
            .map(|item| Decision { action: "reject".into(), ..accept(&f, 0, item["rel"].as_str().unwrap()) })
            .collect();
        assert_eq!(rejects.len(), MAX_CHANGES);
        let result = agent_task_apply(f.id.clone(), rejects, vec![]).unwrap();
        assert_eq!((result["pending"].clone(), result["closed"].clone()), (json!(1), json!(false)), "{}", result["pending"]);
        let next = agent_task_changes(f.id.clone()).unwrap();
        let open: Vec<&Value> = next["changes"].as_array().unwrap().iter().filter(|item| item["decision"].is_null()).collect();
        assert_eq!(open.len(), 1);
        assert_eq!(open[0]["rel"], json!(format!("bulk/f{MAX_CHANGES:05}.txt")));
    }

    /// QA-01：写回的只能是审阅时看到的那一版副本。
    #[test]
    fn staged_copy_changed_after_review_is_not_written() {
        let f = fixture();
        let authorized = vec![f.docs.to_string_lossy().to_string()];
        write(&f.staged.join("late.txt"), "displayed during review\n");
        write(&f.staged.join("a.md"), "审阅时的版本\n");
        let late = accept(&f, 0, "late.txt");
        let modified = accept(&f, 0, "a.md");
        let merged = Decision { content: Some("合成的内容\n".into()), ..accept(&f, 0, "a.md") };
        std::thread::sleep(std::time::Duration::from_millis(5));
        write(&f.staged.join("late.txt"), "different bytes after review\n");
        write(&f.staged.join("a.md"), "审阅之后又改的版本\n");
        let result = agent_task_apply(f.id.clone(), vec![late, modified], authorized.clone()).unwrap();
        let errors: Vec<&str> = result["failed"].as_array().unwrap().iter().map(|item| item["error"].as_str().unwrap()).collect();
        assert_eq!(errors.len(), 2, "{result}");
        assert!(errors.iter().all(|error| error.contains("副本在审阅期间又被改过")), "{result}");
        let partial = agent_task_apply(f.id.clone(), vec![merged], authorized.clone()).unwrap();
        assert!(partial["failed"][0]["error"].as_str().unwrap().contains("副本在审阅期间又被改过"), "逐块接受同样核对：{partial}");
        assert!(!f.docs.join("late.txt").exists(), "新增文件没有写入");
        assert_eq!(fs::read_to_string(f.docs.join("a.md")).unwrap(), "第一行\n第二行\n", "修改的文件没有写入");
        let missing = Decision { expected_staged: None, ..accept(&f, 0, "a.md") };
        let missing = agent_task_apply(f.id.clone(), vec![missing], authorized.clone()).unwrap();
        assert!(missing["failed"][0]["error"].as_str().unwrap().contains("缺少审阅时的副本版本"));
        // 刷新后看到新版本再接受：写回的就是这一版。
        let result = agent_task_apply(f.id.clone(), vec![accept(&f, 0, "late.txt"), accept(&f, 0, "a.md")], authorized).unwrap();
        assert_eq!(result["failed"].as_array().unwrap().len(), 0, "{result}");
        assert_eq!(fs::read_to_string(f.docs.join("late.txt")).unwrap(), "different bytes after review\n");
        assert_eq!(fs::read_to_string(f.docs.join("a.md")).unwrap(), "审阅之后又改的版本\n");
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
        assert!(compute_changes(&f.id, &Map::new()).unwrap().0.is_empty(), "刚建好的副本没有改动");
        write(&f.staged.join("a.md"), "第一行\n改过的第二行\n");
        write(&f.staged.join("new.md"), "新文件\n");
        fs::remove_file(f.staged.join("old.md")).unwrap();
        // 改了修改时间但内容没变：不算改动。
        let same = f.staged.join("sub/b.txt");
        fs::File::options().write(true).open(&same).unwrap().set_modified(std::time::SystemTime::now()).unwrap();
        let (changes, _, _) = compute_changes(&f.id, &Map::new()).unwrap();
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
        let reject = Decision { action: "reject".into(), ..accept(&f, 0, "new.md") };
        let result = agent_task_apply(f.id.clone(), vec![accept(&f, 0, "a.md"), reject, accept(&f, 0, "old.md")], authorized).unwrap();
        assert_eq!(result["failed"].as_array().unwrap().len(), 0, "{result}");
        assert_eq!(fs::read_to_string(f.docs.join("a.md")).unwrap(), "第一行\n改过的第二行\n");
        assert!(!f.docs.join("new.md").exists(), "拒绝的新文件不写回");
        assert!(!f.docs.join("old.md").exists(), "接受的删除生效");
        let backup = tasks_root().unwrap().join(&f.id).join("backup/0");
        assert_eq!(fs::read_to_string(backup.join("a.md")).unwrap(), "第一行\n第二行\n", "写回前备份原文件");
        assert_eq!(fs::read_to_string(backup.join("old.md")).unwrap(), "要删\n", "删除的文件可以从备份找回");
        assert_eq!(result["closed"], json!(true), "全部改动处理完后结束审阅");
        let again = agent_task_apply(f.id.clone(), vec![accept(&f, 0, "new.md")], vec![]).unwrap_err();
        assert!(again.contains("已经结束审阅"));
    }

    #[test]
    fn partial_accept_writes_merged_content() {
        let f = fixture();
        write(&f.staged.join("a.md"), "改过的第一行\n改过的第二行\n");
        let merged = Decision { content: Some("改过的第一行\n第二行\n".into()), ..accept(&f, 0, "a.md") };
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
        let (changes, _, _) = compute_changes(&f.id, &Map::new()).unwrap();
        assert!(changes.iter().any(|c| c.rel == "a.md" && c.conflict), "原文件被改过时标为冲突");
        let authorized = vec![f.docs.to_string_lossy().to_string()];
        let result = agent_task_apply(f.id.clone(), vec![accept(&f, 0, "a.md")], authorized.clone()).unwrap();
        assert!(result["failed"][0]["error"].as_str().unwrap().contains("确认覆盖"));
        assert_eq!(fs::read_to_string(f.docs.join("a.md")).unwrap(), "用户在任务期间改的版本\n");
        let unauthorized = agent_task_apply(f.id.clone(), vec![Decision { force: true, ..accept(&f, 0, "a.md") }], vec![]).unwrap();
        assert!(unauthorized["failed"][0]["error"].as_str().unwrap().contains("授权目录"));
        let stale = Decision { force: true, expected: Some(ExpectedStamp { size: 1, mtime_ms: 1 }), ..accept(&f, 0, "a.md") };
        let stale = agent_task_apply(f.id.clone(), vec![stale], authorized.clone()).unwrap();
        assert!(stale["failed"][0]["error"].as_str().unwrap().contains("审阅期间又被改过"));
        let forced = agent_task_apply(f.id.clone(), vec![Decision { force: true, ..accept(&f, 0, "a.md") }], authorized).unwrap();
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
        assert!(compute_changes(&f.id, &Map::new()).unwrap().1.is_empty(), "副本不在任务的 work 目录里时不认");
    }

    #[test]
    fn control_requests_are_written_for_running_tasks_only() {
        let f = fixture();
        let dir = tasks_root().unwrap().join(&f.id);
        assert!(agent_task_control(f.id.clone(), "pause".into()).unwrap_err().contains("已经结束"));
        let mut task = read_task(&f.id).unwrap();
        task["state"] = json!("running");
        // 运行它的 watch 还活着（用本进程代替），否则 App 会把它结算为中断。
        task["watchPid"] = json!(std::process::id());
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
