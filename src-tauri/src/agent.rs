// Agent 文件通道 —— OneOmi 与外部 agent 的唯一接口。
//
// 🔴 设计照搬并强化了原版的原则：**走文件系统，不走网络**。
//    文件是所有 agent 的公约数（Hermes / Codex / Claude Code 未必支持
//    MCP，但都能读文件）。代价是延迟，换来的是零依赖、零端口、零攻击面。
//
// 三条通道：
//   1. 对话流   chat-user-<id>.jsonl   只有 app 写
//              chat-agent-<id>.jsonl  只有 agent 写
//   2. 控制通道 agent-control-request.json → agent-control-result-<id>.json
//   3. 应用请求 app-request.json       → app-result.json
//
// 🔴 为什么对话流要分两个文件：`write` 是覆盖写。双方写同一文件时，
//    "读全部→加一行→写回"的瞬间会抹掉对方刚追加的那句——偶发、难查。
//    各写各的，物理上不可能互相覆盖，也就不需要锁。

use crate::paths;
use serde_json::{json, Value};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

/// 可接入的 agent 名单。来源是 agent-contract.json，供接入向导和宿主共用。
pub(crate) const AGENT_NAMES: [&str; 4] = ["claude", "codex", "minimax", "hermes"];
/// 只受提示词约束的 agent，接入前必须经过用户确认。
pub(crate) const PROMPT_ONLY_AGENTS: [&str; 2] = ["minimax", "hermes"];

pub const USER_PREFIX: &str = "chat-user-";
pub const AGENT_PREFIX: &str = "chat-agent-";
pub const ONLINE_FILE: &str = "agent-online.json";
/// watch 在线槽位（mkdir 原子锁），CLI 独占；App 只在契约里核对名字。
pub const ONLINE_LOCK: &str = "agent-online.lock";
/// watch 的消费位点，CLI 独占。
pub const CURSOR_FILE: &str = "agent-cursor.json";
/// 心跳超过这个时长没刷新就算离线。CLI 的 STALE_MS 与它相同。
pub const ONLINE_STALE_MS: i64 = 15_000;
/// CLI 写心跳的间隔，App 不用，只在契约里核对。
pub const HEARTBEAT_MS: i64 = 5_000;
pub const BUSY_FILE: &str = "agent-busy.json";
pub const CONTROL_REQUEST: &str = "agent-control-request.json";
pub const CONTROL_LOCK: &str = "agent-control.lock";
pub const CONTROL_RESULT_PREFIX: &str = "agent-control-result-";
pub const APP_REQUEST: &str = "app-request.json";
pub const APP_RESULT: &str = "app-result.json";
pub const APP_REQUEST_PREFIX: &str = "app-request-";
pub const APP_RESULT_PREFIX: &str = "app-result-";
const REQUEST_MAX_AGE_MS: u64 = 5 * 60 * 1000;
static CLAIM_SEQUENCE: AtomicU64 = AtomicU64::new(0);
pub const SIDEBAR_FILE: &str = "sidebar.json";
pub const TAGS_FILE: &str = "tags.json";

/// 校验会话 id：允许字母数字、点、下划线、连字符。
pub fn check_session_id(id: &str) -> Result<(), String> {
    if id.is_empty() || id.len() > 96 {
        return Err("会话 id 长度必须在 1..=96 之间".into());
    }
    if !id
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'_' || b == b'-')
    {
        return Err(format!("非法会话 id：{id}"));
    }
    Ok(())
}

fn user_file(id: &str) -> Result<PathBuf, String> {
    check_session_id(id)?;
    Ok(paths::data_dir()?.join(format!("{USER_PREFIX}{id}.jsonl")))
}

fn agent_file(id: &str) -> Result<PathBuf, String> {
    check_session_id(id)?;
    Ok(paths::data_dir()?.join(format!("{AGENT_PREFIX}{id}.jsonl")))
}

/// 读 jsonl，坏行跳过 —— 一行脏数据不该毁掉整条会话。
fn read_lines(path: &PathBuf) -> Vec<Value> {
    fs::read_to_string(path)
        .unwrap_or_default()
        .lines()
        .filter(|l| !l.trim().is_empty())
        .filter_map(|l| serde_json::from_str::<Value>(l).ok())
        .collect()
}

/// 按最近活动排序的会话 id 列表。
pub fn sessions() -> Vec<String> {
    let dir = match paths::data_dir() {
        Ok(d) => d,
        Err(_) => return vec![],
    };
    let mut out: Vec<(std::time::SystemTime, String)> = Vec::new();
    for e in fs::read_dir(&dir).into_iter().flatten().flatten() {
        let name = e.file_name().to_string_lossy().into_owned();
        if name.starts_with(USER_PREFIX) && name.ends_with(".jsonl") {
            let id = name[USER_PREFIX.len()..name.len() - ".jsonl".len()].to_string();
            let m = e
                .metadata()
                .and_then(|m| m.modified())
                .unwrap_or(std::time::UNIX_EPOCH);
            out.push((m, id));
        }
    }
    out.sort_by(|a, b| b.0.cmp(&a.0));
    out.into_iter().map(|(_, id)| id).collect()
}

pub fn current_session() -> Option<String> {
    sessions().into_iter().next()
}

/// agent 追加一句回复。**只写 agent 那一份**，永不碰用户文件。
pub fn say(text: &str, opened: Option<&str>, id: Option<&str>) -> Result<Value, String> {
    let id = id
        .map(|s| s.to_string())
        .or_else(|| std::env::var("ONEOMI_SESSION_ID").ok())
        .or_else(current_session)
        .ok_or("还没有会话可回 —— 用户得先在 OneOmi 里说第一句")?;
    let mut msg = json!({
        "role": "agent",
        "at": chrono_now(),
        "text": text,
    });
    if let Some(o) = opened {
        msg["opened"] = json!(o);
    }
    let path = agent_file(&id)?;
    let mut f = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
        .map_err(|e| format!("打开会话文件失败：{e}"))?;
    writeln!(f, "{}", serde_json::to_string(&msg).map_err(|e| e.to_string())?)
        .map_err(|e| format!("写入失败：{e}"))?;
    Ok(json!({ "id": id, "file": path.to_string_lossy(), "message": msg }))
}

/// 用户消息 + agent 回复，合成完整会话（前端渲染用）。
///
/// 🔴 两个 jsonl 合并后**必须按 `at` 重排**。前端是每秒轮询本命令并整体
///    覆盖渲染的，所以数组顺序就是用户看到的顺序：按文件拼接的话，
///    每一条用户消息都会排到所有 agent 回复之前 —— 对话变成
///    「用户问了 5 句 / agent 答了 5 句」两块，而不是一来一回。
pub fn read_conversation(id: &str) -> Result<Vec<Value>, String> {
    let user = read_lines(&user_file(id)?);
    let agent = read_lines(&agent_file(id)?);
    Ok(merge_conversation(user, agent))
}

/// 合并两侧会话并按 `at` 升序排列。
///
/// `at` 是 UTC 的 ISO-8601 定长字符串（毫秒 + `Z`），字典序即时间序，
/// 不需要解析。排序是**稳定**的：同一毫秒内的两条（罕见，但用户连按
/// 发送就会）保持「先 user 后 agent」的写入顺序，不抖动。
fn merge_conversation(user: Vec<Value>, agent: Vec<Value>) -> Vec<Value> {
    let mut out = user;
    out.extend(agent);
    out.sort_by(|a, b| {
        let (ka, kb) = (
            a["at"].as_str().unwrap_or_default(),
            b["at"].as_str().unwrap_or_default(),
        );
        // 缺 `at` 的脏行排在最后，而不是被当成"时间最早"糊在最前面。
        match (ka.is_empty(), kb.is_empty()) {
            (true, true) => std::cmp::Ordering::Equal,
            (true, false) => std::cmp::Ordering::Greater,
            (false, true) => std::cmp::Ordering::Less,
            (false, false) => ka.cmp(kb),
        }
    });
    out
}

/// 心跳是否新鲜。
///
/// 🔴 时间戳必须**写进内容**而不能只刷 mtime —— 前端走文件读取命令
/// 只拿到内容，拿不到 mtime。只刷 mtime 的话 app 侧永远判不出在线。
pub fn agent_online() -> Option<Value> {
    let path = paths::data_dir().ok()?.join(ONLINE_FILE);
    let raw = fs::read_to_string(path).ok()?;
    serde_json::from_str(&raw).ok()
}

pub fn is_agent_online() -> bool {
    match agent_online().and_then(|v| v["at"].as_str().map(|s| s.to_string())) {
        Some(at) => chrono_parse_ms(&at).map(|ms| now_ms() - ms < ONLINE_STALE_MS).unwrap_or(false),
        None => false,
    }
}

/// 原子认领请求：先把请求文件 rename 到唯一 claim 名，再补回一个空请求。
/// 两个 App 进程同时轮询时，`rename` 只有一个能成功，不会重复执行 click/convert。
fn claim_json_request(path: &Path, recreate_empty: bool) -> Result<Option<Value>, String> {
    let raw = match fs::read_to_string(path) {
        Ok(raw) => raw,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(format!("读取请求失败：{error}")),
    };
    let value: Value = match serde_json::from_str(&raw) {
        Ok(value) => value,
        Err(_) => return Ok(None),
    };
    if value.as_object().map(|object| object.is_empty()).unwrap_or(true) {
        return Ok(None);
    }
    let parent = path.parent().ok_or("请求文件没有父目录")?;
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_nanos())
        .unwrap_or(0);
    let sequence = CLAIM_SEQUENCE.fetch_add(1, Ordering::Relaxed);
    let claim = parent.join(format!(".claim-{}-{stamp}-{sequence}.json", std::process::id()));
    match fs::rename(path, &claim) {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(format!("认领请求失败：{error}")),
    }
    // 补回空请求，但绝不能覆盖 CLI 在 rename 之后刚写入的新请求。
    if recreate_empty {
        if let Ok(mut empty) = fs::OpenOptions::new().write(true).create_new(true).open(path) {
            let _ = empty.write_all(b"{}");
        }
    }
    // 以 rename 实际移走的内容为准：预读值可能已被另一进程认领，照搬会重复执行。
    let claimed = fs::read_to_string(&claim)
        .ok()
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
        .filter(|value| value.as_object().map(|object| !object.is_empty()).unwrap_or(false));
    let _ = fs::remove_file(claim);
    Ok(claimed)
}

fn request_is_fresh(value: &Value) -> bool {
    let Some(at) = value.get("atUnix").and_then(Value::as_u64) else {
        return true;
    };
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0);
    at <= now.saturating_add(60_000) && now.saturating_sub(at) <= REQUEST_MAX_AGE_MS
}

fn valid_request_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 96
        && id.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
}

/// 取控制通道的待处理请求（agent 写，app 读）。
///
/// 🔴 **认领即清空** —— 这是必须的，不是可选的优化。
///    前端每 700ms 轮询一次，而这里原来是「只读不清空」：同一个
///    `open` 请求会被连续取出 2–3 次，用户看到的就是「文件被打开了三次」。
///    更糟的是 `fill`/`press` 这类写操作会被重复执行。
///
///    做法：先读出来，**立刻把请求文件写成 `{}`**，再返回。
///    这样即便前端处理中途崩溃，请求也不会被无限重放 ——
///    agent 会超时（它有 15s 超时），不会看到"点了没反应又不敢重试"。
pub fn take_control_request() -> Result<Option<Value>, String> {
    let path = paths::data_dir()?.join(CONTROL_REQUEST);
    let Some(value) = claim_json_request(&path, true)? else {
        return Ok(None);
    };
    if !request_is_fresh(&value) {
        return Ok(None);
    }
    let id = value["id"].as_str().ok_or("控制请求缺 id")?.to_string();
    if !valid_request_id(&id) {
        return Err("非法请求 id".into());
    }
    Ok(Some(json!({ "request": value, "resultPath": format!("{CONTROL_RESULT_PREFIX}{id}.json") })))
}

/// 回写控制请求的结果。
pub fn reply_control(result: Value) -> Result<(), String> {
    let id = result["id"].as_str().ok_or("结果缺 id")?;
    let path = control_result_path(&paths::data_dir()?, id)?;
    crate::store::atomic_write(
        &path,
        serde_json::to_string_pretty(&result)
            .map_err(|e| e.to_string())?
            .as_bytes(),
    )
}

/// 由请求 id 算出结果文件路径。
///
/// 🔴 `id` 来自**前端回传的请求体**，不是我们自己生成的。字符集必须与
///    `take_control_request` 一致地卡住：`../../foo` 里的 `/` 能让写入
///    跳出数据目录，把任意 .json 覆盖掉。规范化后再复核一次是否仍在
///    数据目录内，作为纵深防御。
fn control_result_path(data_dir: &std::path::Path, id: &str) -> Result<PathBuf, String> {
    if id.is_empty() || id.len() > 96 {
        return Err("非法请求 id".into());
    }
    if !id
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'-')
    {
        return Err(format!("非法请求 id：{id}"));
    }
    // 先把基准目录 canonicalize（macOS 上 HOME / tmp 常是链接），否则
    // is_within 两边比较的是不同的字面量，合法的 id 也会被判成越界。
    let base = data_dir
        .canonicalize()
        .unwrap_or_else(|_| data_dir.to_path_buf());
    let path = base.join(format!("{CONTROL_RESULT_PREFIX}{id}.json"));
    if !paths::is_within(&base, &path) {
        return Err("路径越界：结果文件不在数据目录内".into());
    }
    Ok(path)
}

// 🔴 这里**故意没有** release_control_lock ——
//    agent-control.lock 的所有权在 CLI（agent）侧，App 不该碰它。
//    曾经 App 在 reply_control 里删锁，导致 CLI 持有的锁被提前释放，
//    两个 agent 能并发进入同一通道，回执与请求 id 对不上，
//    表现为「第 1 次正常、第 2 次起永久无响应」。
//    需要放锁请让 CLI 在自己的 finally 里做。

/// 应用请求（convert / goto）。
/// 应用请求（convert / goto）。
///
/// 🔴 与控制通道同一个坑：**认领即清空**。
///    `convert` 会被重复执行并重复写盘；`goto` 会反复跳页。
pub fn take_app_request() -> Result<Option<Value>, String> {
    let dir = paths::data_dir()?;
    let mut candidates = fs::read_dir(&dir)
        .map_err(|error| format!("读取应用请求目录失败：{error}"))?
        .flatten()
        .filter_map(|entry| {
            let name = entry.file_name();
            let name = name.to_str()?;
            if !name.starts_with(APP_REQUEST_PREFIX) || !name.ends_with(".json") {
                return None;
            }
            let modified = entry.metadata().ok()?.modified().ok()?;
            Some((modified, entry.path()))
        })
        .collect::<Vec<_>>();
    candidates.sort_by(|left, right| right.0.cmp(&left.0));
    for (_, path) in candidates {
        if let Some(value) = claim_json_request(&path, false)? {
            if request_is_fresh(&value) {
                return Ok(Some(value));
            }
        }
    }
    claim_json_request(&dir.join(APP_REQUEST), true)
}

pub fn reply_app(result: Value) -> Result<(), String> {
    let dir = paths::data_dir()?;
    let path = if let Some(id) = result.get("id").and_then(Value::as_str) {
        if !valid_request_id(id) {
            return Err(format!("非法请求 id：{id}"));
        }
        dir.join(format!("{APP_RESULT_PREFIX}{id}.json"))
    } else {
        dir.join(APP_RESULT)
    };
    crate::store::atomic_write(
        &path,
        serde_json::to_string_pretty(&result)
            .map_err(|e| e.to_string())?
            .as_bytes(),
    )
}

/// ISO-8601 时间戳（UTC，毫秒精度）。
pub fn chrono_now() -> String {
    let ms = now_ms();
    let secs = (ms / 1000) as i64;
    let (y, mo, d, h, mi, s) = civil_from_unix(secs);
    format!("{y:04}-{mo:02}-{d:02}T{h:02}:{mi:02}:{s:02}.{:03}Z", ms % 1000)
}

pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// 解析 ISO-8601 → 毫秒。够用即可，不引 chrono 依赖。
pub fn chrono_parse_ms(s: &str) -> Option<i64> {
    let b = s.as_bytes();
    if b.len() < 19 {
        return None;
    }
    let n = |a: usize, z: usize| -> Option<i64> { s.get(a..z)?.parse::<i64>().ok() };
    let y = n(0, 4)?;
    let mo = n(5, 7)?;
    let d = n(8, 10)?;
    let h = n(11, 13)?;
    let mi = n(14, 16)?;
    let sec = n(17, 19)?;
    let milli = if b.len() >= 23 { n(20, 23).unwrap_or(0) } else { 0 };
    let days = days_from_civil(y, mo as u32, d as u32);
    Some(((days * 86400 + h * 3600 + mi * 60 + sec) * 1000) + milli)
}

/// Howard Hinnant 的 civil_from_days 逆算法。
fn civil_from_unix(secs: i64) -> (i64, u32, u32, u32, u32, u32) {
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    let (y, mo, d) = civil_from_days(days);
    (
        y,
        mo,
        d,
        (rem / 3600) as u32,
        ((rem % 3600) / 60) as u32,
        (rem % 60) as u32,
    )
}

fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if m <= 2 { y + 1 } else { y }, m, d)
}

fn days_from_civil(y: i64, m: u32, d: u32) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = if m > 2 { m - 3 } else { m + 9 } as i64;
    let doy = (153 * mp + 2) / 5 + d as i64 - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 会话 id 规则的唯一出处是 resources/agent-contract.json；Node 侧由
    /// scripts/agent-contract-test.mjs 读同一份文件。
    #[test]
    fn session_ids_match_the_shared_contract() {
        let contract: Value = serde_json::from_str(include_str!("../resources/agent-contract.json")).unwrap();
        let spec = &contract["sessionIds"];
        let max = spec["maxLength"].as_u64().unwrap() as usize;
        assert!(check_session_id(&"a".repeat(max)).is_ok());
        assert!(check_session_id(&"a".repeat(max + 1)).is_err());
        for id in spec["valid"].as_array().unwrap() {
            assert!(check_session_id(id.as_str().unwrap()).is_ok(), "契约里合法的会话 id 被拒绝：{id}");
        }
        for id in spec["invalid"].as_array().unwrap() {
            assert!(check_session_id(id.as_str().unwrap()).is_err(), "契约里非法的会话 id 被接受：{id}");
        }
    }

    /// 文件名约定的唯一定义在 resources/agent-channel.json；Node 侧由
    /// scripts/cli-selftest-test.mjs 对同一份文件做同样的核对。
    #[test]
    fn channel_names_match_the_shared_spec() {
        let spec: Value = serde_json::from_str(include_str!("../resources/agent-channel.json")).unwrap();
        let expected = [
            ("userPrefix", USER_PREFIX),
            ("agentPrefix", AGENT_PREFIX),
            ("onlineFile", ONLINE_FILE),
            ("busyFile", BUSY_FILE),
            ("controlRequest", CONTROL_REQUEST),
            ("controlLock", CONTROL_LOCK),
            ("controlResultPrefix", CONTROL_RESULT_PREFIX),
            ("appRequest", APP_REQUEST),
            ("appResult", APP_RESULT),
            ("appRequestPrefix", APP_REQUEST_PREFIX),
            ("appResultPrefix", APP_RESULT_PREFIX),
        ];
        for (key, actual) in expected {
            assert_eq!(spec[key].as_str(), Some(actual), "agent-channel.json 的 {key} 与 agent.rs 不一致");
        }
        assert_eq!(spec["onlineLock"].as_str(), Some(ONLINE_LOCK));
        assert_eq!(spec["cursorFile"].as_str(), Some(CURSOR_FILE));
        assert_eq!(spec["onlineStaleMs"].as_i64(), Some(ONLINE_STALE_MS));
        assert_eq!(spec["heartbeatMs"].as_i64(), Some(HEARTBEAT_MS));
        assert_eq!(spec["lockStaleMs"].as_u64(), Some(crate::store::LOCK_STALE.as_millis() as u64));
        let transient: Vec<&str> = spec["transientPrefixes"].as_array().unwrap().iter().map(|v| v.as_str().unwrap()).collect();
        assert_eq!(transient, crate::migrate::TRANSIENT_PREFIXES);
        // 每个通道文件都必须被「不是用户数据」的规则排除，否则会进备份。
        for name in [ONLINE_FILE, BUSY_FILE, CURSOR_FILE, CONTROL_REQUEST, APP_REQUEST, APP_RESULT] {
            assert!(!crate::migrate::is_user_data_name(name), "{name} 会被当成用户数据导出");
        }
    }

    /// 🔴 合并后必须按 `at` 交错排列，否则前端每秒轮询覆盖出来的顺序是
    ///    「所有用户消息」+「所有 agent 回复」两块。
    #[test]
    fn conversation_is_merged_in_time_order_not_by_file() {
        let msg = |role: &str, at: &str, text: &str| {
            json!({ "role": role, "at": at, "text": text })
        };
        let user = vec![
            msg("user", "2026-01-01T00:00:00.000Z", "u1"),
            msg("user", "2026-01-01T00:00:02.000Z", "u2"),
        ];
        let agent = vec![
            msg("agent", "2026-01-01T00:00:01.000Z", "a1"),
            msg("agent", "2026-01-01T00:00:03.000Z", "a2"),
        ];

        let merged = merge_conversation(user.clone(), agent.clone());
        let order: Vec<&str> = merged.iter().map(|m| m["text"].as_str().unwrap()).collect();
        assert_eq!(order, ["u1", "a1", "u2", "a2"]);

        // 两侧在同一毫秒时保持写入顺序，不抖动。
        let same = merge_conversation(
            vec![msg("user", "2026-01-01T00:00:00.000Z", "u")],
            vec![msg("agent", "2026-01-01T00:00:00.000Z", "a")],
        );
        let order: Vec<&str> = same.iter().map(|m| m["text"].as_str().unwrap()).collect();
        assert_eq!(order, ["u", "a"]);

        // 缺 `at` 的脏行排最后，不能被当成"最早"糊在最前面。
        let dirty = merge_conversation(
            vec![json!({ "role": "user", "text": "no-at" })],
            vec![msg("agent", "2026-01-01T00:00:00.000Z", "a1")],
        );
        assert_eq!(dirty.last().unwrap()["text"], "no-at");
    }

    /// 回写结果的 id 来自前端，不是我们自己生成的 —— 路径穿越必须挡住。
    #[test]
    fn reply_control_rejects_ids_that_escape_the_data_dir() {
        let dir = std::env::temp_dir().join(format!("oneomi-control-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();

        assert!(control_result_path(&dir, "abc-123").is_ok());
        for bad in [
            "",
            "..",
            "../../evil",
            "a/b",
            "a\\b",
            "..%2fevil",
            "with space",
            &"x".repeat(200),
        ] {
            assert!(
                control_result_path(&dir, bad).is_err(),
                "本该拒绝：{bad:?}"
            );
        }

        std::fs::remove_dir_all(&dir).unwrap();
    }

    fn scratch(label: &str) -> std::path::PathBuf {
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "oneomi-agent-{label}-{}-{stamp}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// 认领必须原子地移走原文件：轮询方不能在「读到」和「清空」之间
    /// 再次拿到同一个请求。
    #[test]
    fn claim_json_request_moves_the_source_so_polling_cannot_replay_it() {
        let dir = scratch("claim");
        let path = dir.join("app-request-abc.json");
        std::fs::write(&path, r#"{"id":"abc","atUnix":1}"#).unwrap();

        let first = claim_json_request(&path, false).unwrap().expect("第一次认领应成功");
        assert_eq!(first["id"], "abc");
        assert!(!path.exists(), "认领后原请求文件应被移走");
        assert!(claim_json_request(&path, false).unwrap().is_none(), "第二次认领必须拿不到");
        assert_eq!(std::fs::read_dir(&dir).unwrap().flatten().count(), 0, "认领后不应残留临时文件");

        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// 控制请求要补回一个空文件，但只能用 create_new：
    /// CLI 在 rename 之后写入的新请求不能被空文件覆盖。
    #[test]
    fn claim_json_request_recreates_control_request_without_overwriting_a_new_one() {
        let dir = scratch("recreate");
        let path = dir.join("agent-control-request.json");
        std::fs::write(&path, r#"{"id":"old"}"#).unwrap();

        assert_eq!(claim_json_request(&path, true).unwrap().unwrap()["id"], "old");
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "{}");

        std::fs::write(&path, r#"{"id":"new"}"#).unwrap();
        assert_eq!(claim_json_request(&path, true).unwrap().unwrap()["id"], "new");
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "{}");

        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn request_freshness_accepts_recent_but_rejects_stale_and_far_future() {
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis() as u64;
        assert!(request_is_fresh(&json!({ "id": "legacy-without-timestamp" })));
        assert!(request_is_fresh(&json!({ "atUnix": now.saturating_sub(1_000) })));
        assert!(!request_is_fresh(&json!({ "atUnix": now.saturating_sub(REQUEST_MAX_AGE_MS + 1_000) })));
        assert!(!request_is_fresh(&json!({ "atUnix": now + 120_000 })));
    }

    /// 两个认领者并发抢同一请求时，每个请求最多被交出一次。旧实现返回
    /// rename 前预读的值：A 认领后补 {}，B rename 走 {} 却仍交出预读的旧请求。
    #[test]
    fn claim_json_request_never_hands_the_same_request_to_two_claimers() {
        use std::sync::atomic::{AtomicBool, Ordering};
        use std::sync::{Arc, Mutex};
        use std::thread;
        use std::time::Duration;

        let dir = scratch("claim-race");
        let path = dir.join("app-request.json");
        let returned: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
        let stop = Arc::new(AtomicBool::new(false));

        let writer = {
            let path = path.clone();
            let stop = Arc::clone(&stop);
            thread::spawn(move || {
                let mut id = 0u64;
                while !stop.load(Ordering::Relaxed) {
                    let _ = std::fs::write(&path, format!(r#"{{"id":"r{id}","atUnix":1}}"#));
                    id += 1;
                }
            })
        };

        let mut claimers = Vec::new();
        for _ in 0..2 {
            let path = path.clone();
            let returned = Arc::clone(&returned);
            let stop = Arc::clone(&stop);
            claimers.push(thread::spawn(move || {
                while !stop.load(Ordering::Relaxed) {
                    if let Ok(Some(value)) = claim_json_request(&path, true) {
                        returned.lock().unwrap().push(value["id"].as_str().unwrap().to_string());
                    }
                }
            }));
        }

        thread::sleep(Duration::from_millis(400));
        stop.store(true, Ordering::Relaxed);
        for claimer in claimers {
            claimer.join().unwrap();
        }
        writer.join().unwrap();

        let mut ids = returned.lock().unwrap().clone();
        let total = ids.len();
        ids.sort();
        ids.dedup();
        assert_eq!(total, ids.len(), "同一请求被认领了多次");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
