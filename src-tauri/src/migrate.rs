//! 数据版本与迁移。
//!
//! `~/.oneomi/data-version.json` 记录数据目录的版本。应用启动时：
//! - 版本等于当前版本：什么都不做；
//! - 版本更旧：先把顶层的 JSON 数据文件备份到 `backups/pre-v<目标>-<时间>/`，
//!   再按顺序执行迁移，全部成功后才写入新版本号；任何一步失败都停下，
//!   不写版本号，下次启动重试（每个迁移必须可以重复执行）；
//! - 版本比应用新（用新版写过的数据又打开旧版）：不迁移、不降级，只报告。
//!
//! 1.x 的数据目录没有版本文件，按版本 1 处理。全新安装直接写当前版本，不备份。
//! `knowledge.sqlite3` 等索引文件不在备份范围内：它们可以从原文件重建，
//! 迁移也不得修改它们；需要修改时必须先扩展备份范围。

use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::{SystemTime, UNIX_EPOCH};

pub const DATA_VERSION_FILE: &str = "data-version.json";
pub const CURRENT_DATA_VERSION: u32 = 2;
const BACKUP_DIR: &str = "backups";
const MAX_BACKUP_BYTES: u64 = 256 * 1024 * 1024;

/// 通道与锁文件是瞬时状态，不备份。
/// 通道文件前缀，不算用户数据。唯一出处是 resources/agent-channel.json 的 transientPrefixes，agent.rs 的测试核对。
pub(crate) const TRANSIENT_PREFIXES: &[&str] = &["agent-control-", "app-request", "app-result", "agent-online", "agent-busy", "agent-cursor"];

struct Migration {
    from: u32,
    describe: &'static str,
    run: fn(&Path) -> Result<(), String>,
}

/// 版本 1 → 2：2.0 起新增 `model-settings.json`。文件缺省时所有任务使用 Codex，
/// 与 1.x 行为一致，所以这一步不改写任何已有文件，只确立版本号与备份机制。
fn migrate_1_to_2(_dir: &Path) -> Result<(), String> {
    Ok(())
}

const MIGRATIONS: &[Migration] = &[Migration {
    from: 1,
    describe: "确立 2.0 数据版本；新增模型配置文件 model-settings.json（缺省即沿用 Codex）",
    run: migrate_1_to_2,
}];

#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct VersionFile {
    version: u32,
    #[serde(default)]
    history: Vec<VersionStep>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct VersionStep {
    from: u32,
    to: u32,
    at: u64,
    backup: Option<String>,
}

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MigrationStatus {
    /// 迁移后（或失败时仍然是）的数据版本。
    pub version: u32,
    pub app_version: u32,
    /// 本次启动执行了哪些迁移，按顺序。
    pub applied: Vec<String>,
    /// 备份目录（相对数据目录）。
    pub backup: Option<String>,
    pub error: Option<String>,
    /// 数据由更新版本的应用写过。
    pub newer_than_app: bool,
}

static STATUS: OnceLock<MigrationStatus> = OnceLock::new();

/// 启动时调用一次。结果缓存下来供前端查询。
pub fn run_startup() -> MigrationStatus {
    STATUS
        .get_or_init(|| match crate::paths::data_dir() {
            Ok(dir) => run_in(&dir, now_secs()),
            Err(error) => MigrationStatus {
                version: 0,
                app_version: CURRENT_DATA_VERSION,
                applied: Vec::new(),
                backup: None,
                error: Some(error),
                newer_than_app: false,
            },
        })
        .clone()
}

#[tauri::command(async)]
pub fn data_migration_status() -> MigrationStatus {
    run_startup()
}

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs())
        .unwrap_or(0)
}

fn status(version: u32) -> MigrationStatus {
    MigrationStatus {
        version,
        app_version: CURRENT_DATA_VERSION,
        applied: Vec::new(),
        backup: None,
        error: None,
        newer_than_app: false,
    }
}

fn run_in(dir: &Path, now: u64) -> MigrationStatus {
    let version_path = dir.join(DATA_VERSION_FILE);
    let existing = match read_version(&version_path) {
        Ok(existing) => existing,
        Err(error) => {
            let mut out = status(0);
            out.error = Some(error);
            return out;
        }
    };
    let mut file = match existing {
        Some(file) => file,
        None if !has_user_data(dir) => {
            let file = VersionFile { version: CURRENT_DATA_VERSION, history: Vec::new() };
            let mut out = status(CURRENT_DATA_VERSION);
            if let Err(error) = write_version(&version_path, &file) {
                out.error = Some(error);
            }
            return out;
        }
        None => VersionFile { version: 1, history: Vec::new() },
    };
    let mut out = status(file.version);
    if file.version == CURRENT_DATA_VERSION {
        return out;
    }
    if file.version > CURRENT_DATA_VERSION {
        out.newer_than_app = true;
        return out;
    }
    let backup = match backup(dir, file.version, now) {
        Ok(backup) => backup,
        Err(error) => {
            out.error = Some(format!("迁移前备份失败，未做任何修改：{error}"));
            return out;
        }
    };
    out.backup = Some(backup.clone());
    let start = file.version;
    let mut version = file.version;
    while version < CURRENT_DATA_VERSION {
        let Some(step) = MIGRATIONS.iter().find(|step| step.from == version) else {
            out.error = Some(format!("缺少从版本 {version} 开始的迁移"));
            return out;
        };
        if let Err(error) = (step.run)(dir) {
            out.error = Some(format!("迁移 {version} → {} 失败：{error}；备份在 {backup}", version + 1));
            return out;
        }
        out.applied.push(step.describe.to_owned());
        version += 1;
    }
    file.version = CURRENT_DATA_VERSION;
    file.history.push(VersionStep { from: start, to: CURRENT_DATA_VERSION, at: now, backup: Some(backup) });
    match write_version(&version_path, &file) {
        Ok(()) => out.version = CURRENT_DATA_VERSION,
        Err(error) => out.error = Some(error),
    }
    out
}

fn read_version(path: &Path) -> Result<Option<VersionFile>, String> {
    match std::fs::read(path) {
        Ok(raw) => serde_json::from_slice(&raw)
            .map(Some)
            .map_err(|_| format!("{DATA_VERSION_FILE} 格式无效；为避免误迁移，已停止。请检查该文件")),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(format!("读取 {DATA_VERSION_FILE} 失败：{error}")),
    }
}

fn write_version(path: &Path, file: &VersionFile) -> Result<(), String> {
    let bytes = serde_json::to_vec_pretty(file).map_err(|_| "序列化数据版本失败".to_string())?;
    crate::store::atomic_write(path, &bytes)
}

fn is_lock_or_marker(name: &str) -> bool {
    name == DATA_VERSION_FILE || name == "oneomi-instance.lock" || name == BACKUP_DIR
}

/// 顶层文件名是否属于用户数据：JSON / JSONL，且不是通道、锁、版本标记或隐藏的临时文件
/// （例如通道认领时的 `.claim-*.json`）。迁移备份与数据导出（`data_backup`）共用这条规则。
pub(crate) fn is_user_data_name(name: &str) -> bool {
    !name.starts_with('.')
        && (name.ends_with(".json") || name.ends_with(".jsonl"))
        && !TRANSIENT_PREFIXES.iter().any(|prefix| name.starts_with(prefix))
        && !is_lock_or_marker(name)
}

/// 数据目录实际的数据版本，规则与启动迁移相同：没有版本文件时，有数据算 1，空目录算当前版本。
/// 版本文件读不出来时返回错误，调用方不得猜一个版本。
pub(crate) fn data_version_of(dir: &Path) -> Result<u32, String> {
    match read_version(&dir.join(DATA_VERSION_FILE))? {
        Some(file) => Ok(file.version),
        None if has_user_data(dir) => Ok(1),
        None => Ok(CURRENT_DATA_VERSION),
    }
}

/// 恢复了旧数据版本的导出之后调用：版本号退回到备份的版本，
/// 下次启动按正常流程先备份、再迁移。迁移必须可以重复执行，所以退回是安全的。
pub(crate) fn rewind_version(dir: &Path, version: u32) -> Result<(), String> {
    let path = dir.join(DATA_VERSION_FILE);
    let mut file = read_version(&path)?.unwrap_or(VersionFile { version, history: Vec::new() });
    file.version = version;
    write_version(&path, &file)
}

/// 数据目录里除了实例锁之外还有任何东西，就视为 1.x 留下的数据。
fn has_user_data(dir: &Path) -> bool {
    std::fs::read_dir(dir)
        .map(|entries| {
            entries
                .flatten()
                .any(|entry| !is_lock_or_marker(&entry.file_name().to_string_lossy()))
        })
        .unwrap_or(false)
}

fn backup_candidates(dir: &Path) -> Result<Vec<PathBuf>, String> {
    let mut out = Vec::new();
    for entry in std::fs::read_dir(dir).map_err(|error| format!("读取数据目录失败：{error}"))?.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        let is_file = entry.file_type().map(|kind| kind.is_file()).unwrap_or(false);
        if is_file && is_user_data_name(&name) {
            out.push(entry.path());
        }
    }
    out.sort();
    Ok(out)
}

/// 复制到新目录；复制完逐个比对字节数。返回相对数据目录的备份路径。
fn backup(dir: &Path, from: u32, now: u64) -> Result<String, String> {
    let files = backup_candidates(dir)?;
    let mut total = 0u64;
    for file in &files {
        total += std::fs::metadata(file).map(|meta| meta.len()).unwrap_or(0);
    }
    if total > MAX_BACKUP_BYTES {
        return Err(format!("待备份数据 {} MB 超过 {} MB 上限", total / 1024 / 1024, MAX_BACKUP_BYTES / 1024 / 1024));
    }
    let relative = format!("{BACKUP_DIR}/pre-v{CURRENT_DATA_VERSION}-from-v{from}-{now}");
    let target = dir.join(&relative);
    std::fs::create_dir_all(&target).map_err(|error| format!("创建备份目录失败：{error}"))?;
    for file in &files {
        let name = file.file_name().ok_or("备份文件名无效")?;
        let copied = std::fs::copy(file, target.join(name)).map_err(|error| format!("备份 {name:?} 失败：{error}"))?;
        let original = std::fs::metadata(file).map(|meta| meta.len()).unwrap_or(u64::MAX);
        if copied != original {
            return Err(format!("备份 {name:?} 的大小不一致"));
        }
    }
    Ok(relative)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("oneomi-migrate-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn fresh_install_writes_current_version_without_backup() {
        let dir = temp_dir("fresh");
        std::fs::write(dir.join("oneomi-instance.lock"), "").unwrap();
        let out = run_in(&dir, 100);
        assert_eq!(out.version, CURRENT_DATA_VERSION);
        assert!(out.backup.is_none() && out.error.is_none());
        assert!(!dir.join(BACKUP_DIR).exists());
        assert_eq!(read_version(&dir.join(DATA_VERSION_FILE)).unwrap().unwrap().version, CURRENT_DATA_VERSION);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn v1_data_is_backed_up_then_migrated_and_files_untouched() {
        let dir = temp_dir("v1");
        std::fs::write(dir.join("annotations.json"), r#"{"version":1,"items":["划线"]}"#).unwrap();
        std::fs::write(dir.join("chat-user-a.jsonl"), "{\"text\":\"你好\"}\n").unwrap();
        std::fs::write(dir.join("agent-control-request.json"), "{}").unwrap();
        std::fs::write(dir.join("knowledge.sqlite3"), "db").unwrap();
        let out = run_in(&dir, 1234);
        assert_eq!(out.version, CURRENT_DATA_VERSION);
        assert_eq!(out.error, None);
        assert_eq!(out.applied.len(), 1);
        let backup = dir.join(out.backup.as_ref().unwrap());
        assert_eq!(
            std::fs::read_to_string(backup.join("annotations.json")).unwrap(),
            r#"{"version":1,"items":["划线"]}"#
        );
        assert!(backup.join("chat-user-a.jsonl").exists());
        assert!(!backup.join("agent-control-request.json").exists(), "通道文件不备份");
        assert!(!backup.join("knowledge.sqlite3").exists(), "索引不在备份范围");
        // 原文件不变。
        assert_eq!(
            std::fs::read_to_string(dir.join("annotations.json")).unwrap(),
            r#"{"version":1,"items":["划线"]}"#
        );
        let file = read_version(&dir.join(DATA_VERSION_FILE)).unwrap().unwrap();
        assert_eq!(file.history, vec![VersionStep { from: 1, to: 2, at: 1234, backup: out.backup.clone() }]);
        // 再次启动不重复迁移、不重复备份。
        let again = run_in(&dir, 9999);
        assert!(again.applied.is_empty() && again.backup.is_none());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn newer_data_is_not_downgraded() {
        let dir = temp_dir("newer");
        std::fs::write(dir.join(DATA_VERSION_FILE), r#"{"version":99,"history":[]}"#).unwrap();
        let out = run_in(&dir, 1);
        assert!(out.newer_than_app);
        assert_eq!(out.version, 99);
        assert_eq!(read_version(&dir.join(DATA_VERSION_FILE)).unwrap().unwrap().version, 99);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn corrupt_version_file_stops_without_changes() {
        let dir = temp_dir("corrupt");
        std::fs::write(dir.join(DATA_VERSION_FILE), "not json").unwrap();
        std::fs::write(dir.join("annotations.json"), "{}").unwrap();
        let out = run_in(&dir, 1);
        assert!(out.error.unwrap().contains("格式无效"));
        assert!(!dir.join(BACKUP_DIR).exists());
        assert_eq!(std::fs::read_to_string(dir.join(DATA_VERSION_FILE)).unwrap(), "not json");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn every_old_version_has_a_migration_path() {
        for version in 1..CURRENT_DATA_VERSION {
            assert!(MIGRATIONS.iter().any(|step| step.from == version), "缺少从 {version} 开始的迁移");
        }
    }
}
