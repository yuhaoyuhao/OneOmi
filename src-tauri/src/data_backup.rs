//! 数据导出与恢复（2.0 F10）。
//!
//! 导出：把数据目录顶层的用户数据文件（标注、卡片、复习记录、会话、文档信息、
//! 设置；规则与迁移备份相同，见 `migrate::is_user_data_name`）复制到用户选的目录下
//! 一个新建的子目录，最后写 `manifest.json`，记下每个文件的字节数与 SHA-256。
//! manifest 最后写：没有 manifest 的目录是没有完成的导出，恢复时拒绝。
//!
//! 恢复：先完整校验（格式版本、文件名、大小、SHA-256、数据版本），全部通过才改数据目录。
//! 改之前把当前数据按同一格式导出到 `backups/pre-restore-<时间>/`，所以恢复本身也可以撤销：
//! 在同一个界面里选那个目录再恢复一次。只覆盖备份里有的文件；数据目录里备份没有的文件不动。
//! 例外是恢复会**新建**的文件：恢复前的副本在清单的 `removes` 里记下它们，撤销时删除，
//! 数据目录（包括数据版本）因此回到恢复前的样子。
//!
//! 知识库的用户配置（库目录、排除规则、来源标签）在 `knowledge-libraries.json` 里，
//! 随备份导出；恢复后由 `knowledge::import_config_after_restore` 补回到索引。
//!
//! 不在范围内：`knowledge.sqlite3`（知识库索引，可以从原文件重建）、翻译与 OCR 缓存
//! （`pdf-ocr-*`）、agent 任务目录与审阅副本。

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

pub const MANIFEST_FILE: &str = "manifest.json";
const FORMAT: &str = "oneomi-backup";
const FORMAT_VERSION: u32 = 1;
const EXPORT_PREFIX: &str = "OneOmi-备份-";
const PRE_RESTORE_PREFIX: &str = "pre-restore-";
const BACKUPS_DIR: &str = "backups";
/// 恢复前自动保存的副本只留最近几份。
const KEEP_PRE_RESTORE: usize = 5;
const MAX_TOTAL_BYTES: u64 = 256 * 1024 * 1024;
const MAX_MANIFEST_BYTES: u64 = 8 * 1024 * 1024;
const MAX_FILES: usize = 20_000;
static BACKUP_WRITE_LOCK: parking_lot::Mutex<()> = parking_lot::Mutex::new(());
/// 可以重新生成的缓存，不导出。
const CACHE_PREFIXES: &[&str] = &["pdf-ocr-"];

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ManifestFile {
    pub name: String,
    pub bytes: u64,
    pub sha256: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Manifest {
    pub format: String,
    pub format_version: u32,
    pub app_version: String,
    /// 导出时数据目录**实际**的数据版本（不是应用支持的版本）。
    pub data_version: u32,
    pub created_at: u64,
    pub files: Vec<ManifestFile>,
    /// 只出现在恢复前自动保存的副本里：这些文件在恢复前不存在、是恢复新建的。
    /// 用这份副本撤销恢复时删除它们，数据目录才回到恢复前的样子。
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub removes: Vec<String>,
    /// 恢复前的知识库配置代表完整状态，可撤销导入对数据库的改动。
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub restore_knowledge_exactly: bool,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ExportResult {
    pub dir: String,
    pub files: usize,
    pub bytes: u64,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BackupEntry {
    pub name: String,
    pub bytes: u64,
    /// 数据目录里已经有同名文件，恢复会覆盖它。
    pub exists: bool,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BackupInfo {
    pub dir: String,
    pub created_at: u64,
    pub app_version: String,
    pub data_version: u32,
    pub current_data_version: u32,
    pub bytes: u64,
    pub files: Vec<BackupEntry>,
    /// 撤销恢复时要删除的文件里，数据目录现在确实有的那些。
    pub removes: Vec<String>,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RestoreResult {
    pub restored: usize,
    /// 删除的文件数（撤销恢复时删除恢复新建的文件）。
    pub removed: usize,
    /// 恢复前的数据另存在这里（绝对路径），选它再恢复一次即可撤销。
    pub backup: String,
    /// 备份的数据版本比当前旧：版本号已退回，重启后迁移。
    pub rewound_to: Option<u32>,
}

struct KnowledgeRollback {
    config: Option<Vec<u8>>,
}

#[tauri::command(async)]
pub fn data_export(dir: String, stamp: Option<String>) -> Result<ExportResult, String> {
    let _lock = BACKUP_WRITE_LOCK.lock();
    let data = crate::paths::data_dir()?;
    export_to(&data, Path::new(&dir), stamp.as_deref(), now_secs())
}

#[tauri::command(async)]
pub fn data_backup_inspect(dir: String) -> Result<BackupInfo, String> {
    let data = crate::paths::data_dir()?;
    inspect(&data, &absolute(&dir)?)
}

#[tauri::command(async)]
pub fn data_restore(dir: String) -> Result<RestoreResult, String> {
    let _lock = BACKUP_WRITE_LOCK.lock();
    let data = crate::paths::data_dir()?;
    let (manifest, files) = read_backup(&absolute(&dir)?)?;
    let config = crate::knowledge::CONFIG_FILE;
    let removes_config = manifest.removes.iter().any(|name| name == config);
    if !removes_config && !files.iter().any(|(name, _)| name == config) {
        return restore_validated(&data, manifest, files, now_secs(), None);
    }
    let exact = manifest.restore_knowledge_exactly || removes_config;
    crate::knowledge::with_global_db(|db| {
        let rollback = KnowledgeRollback { config: db.config_snapshot_for_restore(&data)? };
        let result = restore_validated(&data, manifest, files, now_secs(), Some(rollback))?;
        let skipped = db.restore_config_file(&data, exact).map_err(|error| format!(
            "数据文件已恢复，更新知识库配置失败：{error}。恢复前的数据在 {}", result.backup
        ))?;
        for item in skipped {
            eprintln!("[backup] 备份里的知识库没有补回：{item}");
        }
        Ok(result)
    })
}

fn now_secs() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

fn absolute(dir: &str) -> Result<PathBuf, String> {
    let path = PathBuf::from(dir);
    if !path.is_absolute() {
        return Err("目录必须是绝对路径".into());
    }
    Ok(path)
}

fn sha256_hex(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

/// 这个文件名是否可以导出、可以恢复。恢复时清单里的每个名字都要过这一关，
/// 所以它同时是防止路径穿越与覆盖锁、通道、版本文件的边界。
fn is_exportable(name: &str) -> bool {
    crate::paths::check_data_name(name).is_ok()
        && !name.starts_with('.')
        && name != MANIFEST_FILE
        && crate::migrate::is_user_data_name(name)
        && !CACHE_PREFIXES.iter().any(|prefix| name.starts_with(prefix))
}

fn candidates(data: &Path) -> Result<Vec<String>, String> {
    let mut out = Vec::new();
    for entry in std::fs::read_dir(data).map_err(|e| format!("读取数据目录失败：{e}"))?.flatten() {
        let Ok(name) = entry.file_name().into_string() else { continue };
        // file_type 不跟随符号链接：链接不导出。
        let is_file = entry.file_type().map(|kind| kind.is_file()).unwrap_or(false);
        if is_file && is_exportable(&name) {
            out.push(name);
        }
    }
    out.sort();
    Ok(out)
}

/// 把数据目录的当前数据写进一个**新建**的目录。任何一步失败都删掉这个目录：
/// 半份导出没有 manifest，留着只会让人误以为备份成功。
///
/// 清单记下数据目录实际的数据版本。比应用新的数据拒绝导出：标成当前版本会让旧版应用
/// 把新格式的数据当成自己的格式恢复。`removes` 见 [`Manifest::removes`]。
fn write_snapshot(data: &Path, target: &Path, now: u64, removes: Vec<String>, knowledge: Option<KnowledgeRollback>) -> Result<Manifest, String> {
    let data_version = crate::migrate::data_version_of(data).map_err(|e| format!("无法确认数据版本：{e}"))?;
    let current = crate::migrate::CURRENT_DATA_VERSION;
    if data_version > current {
        return Err(format!(
            "数据目录来自更新版本的 OneOmi（数据版本 {data_version}），当前版本只支持到 {current}；请用更新的 OneOmi 导出"
        ));
    }
    std::fs::create_dir(target).map_err(|e| format!("创建导出目录失败：{e}"))?;
    let result = (|| {
        let mut names = candidates(data)?;
        let restore_knowledge_exactly = knowledge.is_some();
        let mut knowledge_config = knowledge.and_then(|rollback| rollback.config);
        let config_name = crate::knowledge::CONFIG_FILE;
        if knowledge_config.is_some() {
            if let Err(index) = names.binary_search_by(|name| name.as_str().cmp(config_name)) {
                names.insert(index, config_name.to_string());
            }
        }
        if names.len() > MAX_FILES {
            return Err(format!("待备份的数据文件超过 {MAX_FILES} 个"));
        }
        let mut files = Vec::new();
        let mut total = 0u64;
        for name in names {
            let source = data.join(&name);
            let saved_config = if name == config_name { knowledge_config.take() } else { None };
            let bytes = if let Some(bytes) = saved_config { bytes } else {
                // 与 App、CLI 的写入共用同一把锁，读到的是完整的一版。
                let _lock = crate::store::lock_app_data(&source)?;
                match std::fs::read(&source) {
                    Ok(bytes) => bytes,
                    // 列目录与读取之间被删掉了：跳过。
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
                    Err(e) => return Err(format!("读取 {name} 失败：{e}")),
                }
            };
            total += bytes.len() as u64;
            if total > MAX_TOTAL_BYTES {
                return Err(format!("待导出数据超过 {} MB 上限", MAX_TOTAL_BYTES / 1024 / 1024));
            }
            if name == config_name {
                crate::knowledge::validate_config_file(&bytes)?;
            }
            std::fs::write(target.join(&name), &bytes).map_err(|e| format!("写入 {name} 失败：{e}"))?;
            files.push(ManifestFile { name, bytes: bytes.len() as u64, sha256: sha256_hex(&bytes) });
        }
        let manifest = Manifest {
            format: FORMAT.into(),
            format_version: FORMAT_VERSION,
            app_version: env!("CARGO_PKG_VERSION").into(),
            data_version,
            created_at: now,
            files,
            removes,
            restore_knowledge_exactly,
        };
        let raw = serde_json::to_vec_pretty(&manifest).map_err(|_| "序列化 manifest 失败".to_string())?;
        crate::store::atomic_write(&target.join(MANIFEST_FILE), &raw)?;
        Ok(manifest)
    })();
    if result.is_err() {
        let _ = std::fs::remove_dir_all(target);
    }
    result
}

/// 时间戳由前端按本地时间给出（`YYYYMMDD-HHMMSS`）；格式不对时用秒数。
fn export_name(stamp: Option<&str>, now: u64) -> String {
    let valid = stamp.filter(|s| {
        s.len() == 15 && s.bytes().enumerate().all(|(i, b)| if i == 8 { b == b'-' } else { b.is_ascii_digit() })
    });
    match valid {
        Some(stamp) => format!("{EXPORT_PREFIX}{stamp}"),
        None => format!("{EXPORT_PREFIX}{now}"),
    }
}

/// 在 `parent` 下找一个还不存在的名字：同一秒导出两次时加序号。
fn unused_dir(parent: &Path, base: &str) -> Result<PathBuf, String> {
    for index in 1..100 {
        let name = if index == 1 { base.to_string() } else { format!("{base}-{index}") };
        let path = parent.join(name);
        if std::fs::symlink_metadata(&path).is_err() {
            return Ok(path);
        }
    }
    Err("目标目录里同名的导出太多，请换一个目录".into())
}

fn export_to(data: &Path, parent: &Path, stamp: Option<&str>, now: u64) -> Result<ExportResult, String> {
    if !parent.is_absolute() {
        return Err("目录必须是绝对路径".into());
    }
    if !parent.is_dir() {
        return Err(format!("目录不存在：{}", parent.display()));
    }
    // 导出到数据目录里，下次导出会把上一份也算进去，恢复时还可能覆盖自己。
    if crate::paths::is_within(data, parent) {
        return Err("不能导出到 OneOmi 的数据目录里，请选择其他目录".into());
    }
    let target = unused_dir(parent, &export_name(stamp, now))?;
    let manifest = write_snapshot(data, &target, now, Vec::new(), None)?;
    Ok(ExportResult {
        dir: target.display().to_string(),
        files: manifest.files.len(),
        bytes: manifest.files.iter().map(|file| file.bytes).sum(),
    })
}

/// 读清单并逐个校验文件。全部通过才返回内容；任何一项不对都整体拒绝。
fn read_backup(source: &Path) -> Result<(Manifest, Vec<(String, Vec<u8>)>), String> {
    let manifest_path = source.join(MANIFEST_FILE);
    let meta = match std::fs::symlink_metadata(&manifest_path) {
        Ok(meta) => meta,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Err("这个目录里没有 manifest.json：它不是 OneOmi 导出的备份，或者导出没有完成".into())
        }
        Err(e) => return Err(format!("读取 manifest.json 失败：{e}")),
    };
    if !meta.is_file() || meta.len() > MAX_MANIFEST_BYTES {
        return Err("manifest.json 无效".into());
    }
    let raw = std::fs::read(&manifest_path).map_err(|e| format!("读取 manifest.json 失败：{e}"))?;
    let manifest: Manifest = serde_json::from_slice(&raw).map_err(|_| "manifest.json 格式无效".to_string())?;
    if manifest.format != FORMAT {
        return Err("manifest.json 不是 OneOmi 的备份清单".into());
    }
    if manifest.format_version != FORMAT_VERSION {
        return Err(format!("备份格式版本 {} 不受支持，请用导出它的 OneOmi 版本恢复", manifest.format_version));
    }
    let current = crate::migrate::CURRENT_DATA_VERSION;
    if manifest.data_version == 0 || manifest.data_version > current {
        return Err(format!(
            "备份来自更新版本的 OneOmi（数据版本 {}），当前版本只支持到 {current}；请先升级 OneOmi",
            manifest.data_version
        ));
    }
    if manifest.files.len() > MAX_FILES {
        return Err("备份清单里的文件太多".into());
    }
    let mut seen = HashSet::new();
    let mut total = 0u64;
    let mut out = Vec::with_capacity(manifest.files.len());
    for file in &manifest.files {
        if !is_exportable(&file.name) {
            return Err(format!("备份清单里有不允许恢复的文件名：{}", file.name));
        }
        if !seen.insert(file.name.as_str()) {
            return Err(format!("备份清单里有重复的文件：{}", file.name));
        }
        if file.sha256.len() != 64 || !file.sha256.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) {
            return Err(format!("{} 的校验值格式无效", file.name));
        }
        total = total.saturating_add(file.bytes);
        if total > MAX_TOTAL_BYTES {
            return Err(format!("备份超过 {} MB 上限", MAX_TOTAL_BYTES / 1024 / 1024));
        }
        let path = source.join(&file.name);
        let meta = std::fs::symlink_metadata(&path).map_err(|_| format!("备份缺少文件：{}", file.name))?;
        if !meta.is_file() {
            return Err(format!("{} 不是普通文件", file.name));
        }
        if meta.len() != file.bytes {
            return Err(format!("{} 的大小与清单不符，文件可能已损坏或被修改", file.name));
        }
        let bytes = std::fs::read(&path).map_err(|e| format!("读取 {} 失败：{e}", file.name))?;
        if bytes.len() as u64 != file.bytes || sha256_hex(&bytes) != file.sha256 {
            return Err(format!("{} 的校验值与清单不符，文件可能已损坏或被修改", file.name));
        }
        if file.name == crate::knowledge::CONFIG_FILE {
            crate::knowledge::validate_config_file(&bytes)?;
        }
        out.push((file.name.clone(), bytes));
    }
    if manifest.removes.len() > MAX_FILES {
        return Err("备份清单里要删除的文件太多".into());
    }
    for name in &manifest.removes {
        if !is_exportable(name) {
            return Err(format!("备份清单里有不允许删除的文件名：{name}"));
        }
        if !seen.insert(name.as_str()) {
            return Err(format!("备份清单里有重复的文件：{name}"));
        }
    }
    Ok((manifest, out))
}

/// 撤销恢复时要删除的文件里，数据目录现在确实有的那些。
fn present_removes(data: &Path, manifest: &Manifest) -> Vec<String> {
    manifest.removes.iter().filter(|name| std::fs::symlink_metadata(data.join(name)).is_ok()).cloned().collect()
}

fn inspect(data: &Path, source: &Path) -> Result<BackupInfo, String> {
    let (manifest, _) = read_backup(source)?;
    let files = manifest
        .files
        .iter()
        .map(|file| BackupEntry {
            name: file.name.clone(),
            bytes: file.bytes,
            exists: std::fs::symlink_metadata(data.join(&file.name)).is_ok(),
        })
        .collect();
    Ok(BackupInfo {
        dir: source.display().to_string(),
        created_at: manifest.created_at,
        app_version: manifest.app_version.clone(),
        data_version: manifest.data_version,
        current_data_version: crate::migrate::CURRENT_DATA_VERSION,
        bytes: manifest.files.iter().map(|file| file.bytes).sum(),
        files,
        removes: present_removes(data, &manifest),
    })
}

#[cfg(test)]
fn restore(data: &Path, source: &Path, now: u64) -> Result<RestoreResult, String> {
    let (manifest, files) = read_backup(source)?;
    restore_validated(data, manifest, files, now, None)
}

fn restore_validated(
    data: &Path,
    manifest: Manifest,
    files: Vec<(String, Vec<u8>)>,
    now: u64,
    knowledge: Option<KnowledgeRollback>,
) -> Result<RestoreResult, String> {
    // 撤销「恢复到空数据目录」的那份副本没有文件、只有要删除的文件，照样可以恢复。
    if files.is_empty() && manifest.removes.is_empty() {
        return Err("备份里没有数据文件，未做任何修改".into());
    }
    let backups = data.join(BACKUPS_DIR);
    std::fs::create_dir_all(&backups).map_err(|e| format!("创建备份目录失败：{e}"))?;
    let sequence = pre_restore_dirs(&backups)?.into_iter()
        .filter(|(stamp, _, _)| *stamp == now)
        .map(|(_, sequence, _)| sequence)
        .max().unwrap_or(0).checked_add(1).ok_or("恢复副本序号用尽")?;
    let pre = backups.join(if sequence == 1 {
        format!("{PRE_RESTORE_PREFIX}{now}")
    } else {
        format!("{PRE_RESTORE_PREFIX}{now}-{sequence}")
    });
    // 恢复会新建的文件记进副本的 removes：用副本撤销时删掉它们。
    let config = crate::knowledge::CONFIG_FILE;
    let saved_config = knowledge.as_ref().is_some_and(|rollback| rollback.config.is_some());
    let created: Vec<String> = files
        .iter()
        .filter(|(name, _)| !(name == config && saved_config))
        .map(|(name, _)| name.clone())
        .filter(|name| std::fs::symlink_metadata(data.join(name)).is_err())
        .collect();
    let before_version = crate::migrate::data_version_of(data).map_err(|e| format!("无法确认数据版本，未做任何修改：{e}"))?;
    write_snapshot(data, &pre, now, created, knowledge).map_err(|e| format!("恢复前保存当前数据失败，未做任何修改：{e}"))?;
    let pre_text = pre.display().to_string();
    // 版本号先改成备份的版本：后面写文件失败时，下次启动按备份的版本迁移，
    // 不会把旧格式当新格式读。撤销一次旧版本恢复时，版本号也随之改回。
    if manifest.data_version != before_version {
        crate::migrate::rewind_version(data, manifest.data_version)
            .map_err(|e| format!("修改数据版本失败，未恢复任何文件：{e}；当前数据另存在 {pre_text}"))?;
    }
    let rewound_to = (manifest.data_version < crate::migrate::CURRENT_DATA_VERSION).then_some(manifest.data_version);
    for (index, (name, bytes)) in files.iter().enumerate() {
        let path = data.join(name);
        let written = crate::store::lock_app_data(&path).and_then(|_lock| crate::store::atomic_write(&path, bytes));
        if let Err(e) = written {
            return Err(format!(
                "恢复 {name} 失败：{e}。已恢复 {index} 个文件；恢复前的数据在 {pre_text}，选它再恢复一次即可回到恢复前"
            ));
        }
    }
    let mut removed = 0;
    for name in &manifest.removes {
        let path = data.join(name);
        let deleted = crate::store::lock_app_data(&path).and_then(|_lock| match std::fs::remove_file(&path) {
            Ok(()) => Ok(true),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
            Err(e) => Err(e.to_string()),
        });
        match deleted {
            Ok(true) => removed += 1,
            Ok(false) => {}
            Err(e) => {
                return Err(format!(
                    "删除 {name} 失败：{e}。文件已全部恢复；恢复前的数据在 {pre_text}，选它再恢复一次即可回到恢复前"
                ))
            }
        }
    }
    prune_pre_restore(&backups, KEEP_PRE_RESTORE, &pre);
    Ok(RestoreResult { restored: files.len(), removed, backup: pre_text, rewound_to })
}

fn pre_restore_dirs(backups: &Path) -> Result<Vec<(u64, u64, PathBuf)>, String> {
    let entries = std::fs::read_dir(backups).map_err(|error| format!("读取恢复副本目录失败：{error}"))?;
    Ok(entries
        .flatten()
        .filter(|entry| entry.file_type().map(|kind| kind.is_dir()).unwrap_or(false))
        .filter_map(|entry| {
            let name = entry.file_name().into_string().ok()?;
            let mut parts = name.strip_prefix(PRE_RESTORE_PREFIX)?.splitn(2, '-');
            let stamp = parts.next()?.parse().ok()?;
            let sequence = parts.next().unwrap_or("1").parse().ok()?;
            Some((stamp, sequence, entry.path()))
        })
        .collect())
}

/// 恢复副本按时间与数字序号排序，只留最近 `keep` 份。
fn prune_pre_restore(backups: &Path, keep: usize, latest: &Path) {
    let Ok(mut dirs) = pre_restore_dirs(backups) else { return };
    if dirs.len() <= keep {
        return;
    }
    dirs.sort_by(|a, b| (a.2 == latest).cmp(&(b.2 == latest)).then_with(|| a.cmp(b)));
    let remove = dirs.len() - keep;
    for (_, _, path) in dirs.into_iter().take(remove) {
        let _ = std::fs::remove_dir_all(path);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("oneomi-data-backup-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn seed(data: &Path) {
        std::fs::write(data.join("annotations.json"), r#"{"version":1,"items":[1]}"#).unwrap();
        std::fs::write(data.join("cards.json"), "[]").unwrap();
        std::fs::write(data.join("reviews.json"), r#"{"r":1}"#).unwrap();
        std::fs::write(data.join("chat-user-s1.jsonl"), "{\"a\":1}\n").unwrap();
        // 下面这些不导出。
        std::fs::write(data.join("data-version.json"), r#"{"version":2,"history":[]}"#).unwrap();
        std::fs::write(data.join("agent-online.json"), "{}").unwrap();
        std::fs::write(data.join("app-request.json"), "{}").unwrap();
        std::fs::write(data.join("pdf-ocr-abc-1.json"), "{}").unwrap();
        std::fs::write(data.join("knowledge.sqlite3"), "db").unwrap();
        std::fs::write(data.join(".hidden.json"), "{}").unwrap();
        std::fs::create_dir_all(data.join("backups")).unwrap();
        std::fs::create_dir_all(data.join("agent-tasks/t-1")).unwrap();
    }

    fn names(dir: &Path) -> Vec<String> {
        let mut out: Vec<String> =
            std::fs::read_dir(dir).unwrap().flatten().map(|e| e.file_name().into_string().unwrap()).collect();
        out.sort();
        out
    }

    #[test]
    fn export_copies_user_data_and_writes_manifest_last() {
        let root = temp("export");
        let data = root.join("data");
        let out = root.join("out");
        std::fs::create_dir_all(&data).unwrap();
        std::fs::create_dir_all(&out).unwrap();
        seed(&data);
        let result = export_to(&data, &out, Some("20261118-201500"), 1_000).unwrap();
        assert!(result.dir.ends_with("OneOmi-备份-20261118-201500"));
        assert_eq!(result.files, 4);
        let target = PathBuf::from(&result.dir);
        assert_eq!(
            names(&target),
            ["annotations.json", "cards.json", "chat-user-s1.jsonl", "manifest.json", "reviews.json"]
        );
        let manifest: Manifest = serde_json::from_slice(&std::fs::read(target.join(MANIFEST_FILE)).unwrap()).unwrap();
        assert_eq!(manifest.format, FORMAT);
        assert_eq!(manifest.data_version, crate::migrate::CURRENT_DATA_VERSION);
        assert_eq!(manifest.created_at, 1_000);
        let cards = manifest.files.iter().find(|f| f.name == "cards.json").unwrap();
        assert_eq!(cards.bytes, 2);
        assert_eq!(cards.sha256, sha256_hex(b"[]"));
        // 锁目录在导出后被释放。
        assert!(!data.join(".cards.json.lock").exists());
        // 同一秒再导出一次，不覆盖上一份。
        let second = export_to(&data, &out, Some("20261118-201500"), 1_000).unwrap();
        assert!(second.dir.ends_with("OneOmi-备份-20261118-201500-2"));
        // 时间戳格式不对时用秒数。
        let third = export_to(&data, &out, Some("../x"), 1_234).unwrap();
        assert!(third.dir.ends_with("OneOmi-备份-1234"));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn export_rejects_targets_inside_data_dir_or_missing() {
        let root = temp("export-guard");
        let data = root.join("data");
        std::fs::create_dir_all(data.join("backups")).unwrap();
        seed(&data);
        assert!(export_to(&data, &data, None, 1).unwrap_err().contains("数据目录"));
        assert!(export_to(&data, &data.join("backups"), None, 1).unwrap_err().contains("数据目录"));
        assert!(export_to(&data, &root.join("missing"), None, 1).unwrap_err().contains("不存在"));
        assert!(export_to(&data, Path::new("relative"), None, 1).unwrap_err().contains("绝对路径"));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn restore_round_trip_keeps_a_pre_restore_copy() {
        let root = temp("restore");
        let data = root.join("data");
        let out = root.join("out");
        std::fs::create_dir_all(&data).unwrap();
        std::fs::create_dir_all(&out).unwrap();
        seed(&data);
        let exported = PathBuf::from(export_to(&data, &out, None, 10).unwrap().dir);
        // 导出之后数据变了，还多了一个备份里没有的会话。
        std::fs::write(data.join("annotations.json"), r#"{"version":1,"items":[]}"#).unwrap();
        std::fs::write(data.join("chat-agent-s2.jsonl"), "{}\n").unwrap();
        std::fs::remove_file(data.join("reviews.json")).unwrap();

        let info = inspect(&data, &exported).unwrap();
        assert_eq!(info.files.len(), 4);
        assert!(info.files.iter().find(|f| f.name == "annotations.json").unwrap().exists);
        assert!(!info.files.iter().find(|f| f.name == "reviews.json").unwrap().exists);

        let result = restore(&data, &exported, 20).unwrap();
        assert_eq!(result.restored, 4);
        assert_eq!(result.rewound_to, None);
        assert_eq!(std::fs::read_to_string(data.join("annotations.json")).unwrap(), r#"{"version":1,"items":[1]}"#);
        assert_eq!(std::fs::read_to_string(data.join("reviews.json")).unwrap(), r#"{"r":1}"#);
        // 备份里没有的文件不动。
        assert!(data.join("chat-agent-s2.jsonl").exists());
        // 恢复前的数据完整另存，可以再恢复回去。
        let pre = PathBuf::from(&result.backup);
        assert!(pre.starts_with(data.join("backups")));
        assert_eq!(std::fs::read_to_string(pre.join("annotations.json")).unwrap(), r#"{"version":1,"items":[]}"#);
        assert!(pre.join("chat-agent-s2.jsonl").exists());
        restore(&data, &pre, 30).unwrap();
        assert_eq!(std::fs::read_to_string(data.join("annotations.json")).unwrap(), r#"{"version":1,"items":[]}"#);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn restore_rejects_tampered_or_unsafe_backups_without_writing() {
        let root = temp("restore-guard");
        let data = root.join("data");
        let out = root.join("out");
        std::fs::create_dir_all(&data).unwrap();
        std::fs::create_dir_all(&out).unwrap();
        seed(&data);
        let exported = PathBuf::from(export_to(&data, &out, None, 10).unwrap().dir);
        let manifest_path = exported.join(MANIFEST_FILE);
        let original: Manifest = serde_json::from_slice(&std::fs::read(&manifest_path).unwrap()).unwrap();
        let before = std::fs::read(data.join("annotations.json")).unwrap();
        let backups_before = names(&data.join("backups"));

        let write = |manifest: &Manifest| {
            std::fs::write(&manifest_path, serde_json::to_vec(manifest).unwrap()).unwrap();
        };
        let expect_rejected = |needle: &str| {
            let error = restore(&data, &exported, 99).unwrap_err();
            assert!(error.contains(needle), "{error}");
            assert_eq!(std::fs::read(data.join("annotations.json")).unwrap(), before);
            assert_eq!(names(&data.join("backups")), backups_before);
        };

        // 文件内容被改过。
        std::fs::write(exported.join("cards.json"), "[1]").unwrap();
        expect_rejected("cards.json");
        std::fs::write(exported.join("cards.json"), "[]").unwrap();

        for bad in ["../annotations.json", "sub/a.json", "data-version.json", "agent-online.json", "notes.txt", "pdf-ocr-x.json"] {
            let mut manifest = original.clone();
            manifest.files[0].name = bad.into();
            write(&manifest);
            expect_rejected("不允许恢复的文件名");
        }

        let mut manifest = original.clone();
        manifest.files.push(manifest.files[0].clone());
        write(&manifest);
        expect_rejected("重复");

        let mut manifest = original.clone();
        manifest.data_version = crate::migrate::CURRENT_DATA_VERSION + 1;
        write(&manifest);
        expect_rejected("更新版本");

        let mut manifest = original.clone();
        manifest.format_version = 9;
        write(&manifest);
        expect_rejected("不受支持");

        let mut manifest = original.clone();
        manifest.files.push(ManifestFile { name: "tags.json".into(), bytes: 2, sha256: sha256_hex(b"{}") });
        write(&manifest);
        expect_rejected("缺少文件");

        std::fs::remove_file(&manifest_path).unwrap();
        expect_rejected("没有 manifest.json");
        let _ = std::fs::remove_dir_all(&root);
    }

    /// 用户数据文件的「名字 → SHA-256」：比较撤销前后的数据目录。
    fn state(data: &Path) -> std::collections::BTreeMap<String, String> {
        candidates(data)
            .unwrap()
            .into_iter()
            .map(|name| {
                let hash = sha256_hex(&std::fs::read(data.join(&name)).unwrap());
                (name, hash)
            })
            .collect()
    }

    fn version_of(data: &Path) -> u64 {
        let raw: serde_json::Value = serde_json::from_slice(&std::fs::read(data.join("data-version.json")).unwrap()).unwrap();
        raw["version"].as_u64().unwrap()
    }

    /// QA-02：撤销恢复后，文件集合与内容和恢复前完全一致，包括恢复新建的文件。
    #[test]
    fn undoing_a_restore_removes_files_the_restore_created() {
        let root = temp("undo");
        let (source, data, out) = (root.join("source"), root.join("data"), root.join("out"));
        for dir in [&source, &data, &out] {
            std::fs::create_dir_all(dir).unwrap();
        }
        std::fs::write(source.join("annotations.json"), r#"{"items":["来自备份"]}"#).unwrap();
        std::fs::write(source.join("cards.json"), r#"["备份的卡片"]"#).unwrap();
        let exported = PathBuf::from(export_to(&source, &out, None, 10).unwrap().dir);

        // 非空目录：只有 cards.json。
        std::fs::write(data.join("data-version.json"), r#"{"version":2,"history":[]}"#).unwrap();
        std::fs::write(data.join("cards.json"), r#"["我的卡片"]"#).unwrap();
        let before = state(&data);
        let result = restore(&data, &exported, 20).unwrap();
        assert_eq!((result.restored, result.removed), (2, 0));
        assert!(data.join("annotations.json").exists());
        let pre = PathBuf::from(&result.backup);
        let info = inspect(&data, &pre).unwrap();
        assert_eq!(info.removes, ["annotations.json"], "撤销前的检查列出要删除的文件");
        let undo = restore(&data, &pre, 30).unwrap();
        assert_eq!((undo.restored, undo.removed), (1, 1));
        assert_eq!(state(&data), before, "撤销后与恢复前一致");
        // 撤销本身也能撤销：回到恢复后的状态。
        restore(&data, &PathBuf::from(&undo.backup), 40).unwrap();
        assert_eq!(state(&data), state(&source));

        // 空目录：恢复前什么数据都没有。
        let empty = root.join("empty");
        std::fs::create_dir_all(&empty).unwrap();
        std::fs::write(empty.join("data-version.json"), r#"{"version":2,"history":[]}"#).unwrap();
        let result = restore(&empty, &exported, 50).unwrap();
        assert_eq!(state(&empty), state(&source));
        let undo = restore(&empty, &PathBuf::from(&result.backup), 60).unwrap();
        assert_eq!((undo.restored, undo.removed), (0, 2));
        assert!(state(&empty).is_empty(), "撤销后回到空目录");

        // 普通备份覆盖已有文件的恢复照常进行，不删除任何文件。
        let result = restore(&data, &exported, 70).unwrap();
        assert_eq!(result.removed, 0);
        assert_eq!(state(&data), state(&source));
        let _ = std::fs::remove_dir_all(&root);
    }

    /// removes 里的文件名同样校验，不能借它删除数据目录以外或不归备份管的文件。
    #[test]
    fn removes_list_is_validated() {
        let root = temp("removes-guard");
        let (data, out) = (root.join("data"), root.join("out"));
        std::fs::create_dir_all(&data).unwrap();
        std::fs::create_dir_all(&out).unwrap();
        seed(&data);
        let exported = PathBuf::from(export_to(&data, &out, None, 10).unwrap().dir);
        let manifest_path = exported.join(MANIFEST_FILE);
        let original: Manifest = serde_json::from_slice(&std::fs::read(&manifest_path).unwrap()).unwrap();
        for (bad, needle) in [
            ("../x.json", "不允许删除"),
            ("knowledge.sqlite3", "不允许删除"),
            ("data-version.json", "不允许删除"),
            ("cards.json", "重复"),
        ] {
            let mut manifest = original.clone();
            manifest.removes = vec![bad.into()];
            std::fs::write(&manifest_path, serde_json::to_vec(&manifest).unwrap()).unwrap();
            let error = restore(&data, &exported, 20).unwrap_err();
            assert!(error.contains(needle), "{bad}: {error}");
        }
        assert!(data.join("knowledge.sqlite3").exists() && data.join("data-version.json").exists());
        let _ = std::fs::remove_dir_all(&root);
    }

    /// QA-06：清单记下数据目录实际的数据版本；比应用新、或读不出来时拒绝导出。
    #[test]
    fn export_records_the_actual_data_version() {
        let root = temp("export-version");
        let (data, out) = (root.join("data"), root.join("out"));
        std::fs::create_dir_all(&data).unwrap();
        std::fs::create_dir_all(&out).unwrap();
        seed(&data);
        let manifest_of = |dir: &str| -> Manifest {
            serde_json::from_slice(&std::fs::read(PathBuf::from(dir).join(MANIFEST_FILE)).unwrap()).unwrap()
        };
        let current = crate::migrate::CURRENT_DATA_VERSION;
        assert_eq!(manifest_of(&export_to(&data, &out, None, 1).unwrap().dir).data_version, current);

        std::fs::write(data.join("data-version.json"), r#"{"version":1,"history":[]}"#).unwrap();
        let old = export_to(&data, &out, None, 2).unwrap();
        assert_eq!(manifest_of(&old.dir).data_version, 1, "旧版本的数据标成旧版本");

        std::fs::remove_file(data.join("data-version.json")).unwrap();
        assert_eq!(manifest_of(&export_to(&data, &out, None, 3).unwrap().dir).data_version, 1, "没有版本文件的数据按 1.x 处理");

        let exports_before = names(&out);
        std::fs::write(data.join("data-version.json"), r#"{"version":99,"history":[]}"#).unwrap();
        let error = export_to(&data, &out, None, 4).unwrap_err();
        assert!(error.contains("更新版本") && error.contains("99"), "{error}");
        std::fs::write(data.join("data-version.json"), "不是 JSON").unwrap();
        assert!(export_to(&data, &out, None, 5).unwrap_err().contains("无法确认数据版本"));
        assert_eq!(names(&out), exports_before, "拒绝时不留下半份导出");
        // 新版数据也不能借恢复前的副本混进来。
        assert!(restore(&data, &PathBuf::from(&old.dir), 6).unwrap_err().contains("无法确认数据版本"));
        let _ = std::fs::remove_dir_all(&root);
    }

    /// 撤销一次旧版本恢复时，数据版本也改回恢复前的版本。
    #[test]
    fn undoing_an_older_version_restore_restores_the_version_too() {
        let root = temp("undo-version");
        let (data, out) = (root.join("data"), root.join("out"));
        std::fs::create_dir_all(&data).unwrap();
        std::fs::create_dir_all(&out).unwrap();
        seed(&data);
        std::fs::write(data.join("data-version.json"), r#"{"version":1,"history":[]}"#).unwrap();
        let old = PathBuf::from(export_to(&data, &out, None, 1).unwrap().dir);
        std::fs::write(data.join("data-version.json"), r#"{"version":2,"history":[]}"#).unwrap();
        let result = restore(&data, &old, 2).unwrap();
        assert_eq!((result.rewound_to, version_of(&data)), (Some(1), 1));
        let undo = restore(&data, &PathBuf::from(&result.backup), 3).unwrap();
        assert_eq!((undo.rewound_to, version_of(&data)), (None, 2));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn restoring_an_older_data_version_rewinds_the_version_file() {
        let root = temp("restore-old");
        let data = root.join("data");
        let out = root.join("out");
        std::fs::create_dir_all(&data).unwrap();
        std::fs::create_dir_all(&out).unwrap();
        seed(&data);
        let exported = PathBuf::from(export_to(&data, &out, None, 10).unwrap().dir);
        let manifest_path = exported.join(MANIFEST_FILE);
        let mut manifest: Manifest = serde_json::from_slice(&std::fs::read(&manifest_path).unwrap()).unwrap();
        manifest.data_version = 1;
        std::fs::write(&manifest_path, serde_json::to_vec(&manifest).unwrap()).unwrap();
        let result = restore(&data, &exported, 20).unwrap();
        assert_eq!(result.rewound_to, Some(1));
        let version: serde_json::Value =
            serde_json::from_slice(&std::fs::read(data.join("data-version.json")).unwrap()).unwrap();
        assert_eq!(version["version"], 1);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn prune_keeps_the_newest_pre_restore_copies() {
        let root = temp("prune");
        for stamp in [5, 1, 4, 2, 3, 6] {
            std::fs::create_dir_all(root.join(format!("pre-restore-{stamp}"))).unwrap();
        }
        std::fs::create_dir_all(root.join("pre-v2-from-v1-0")).unwrap();
        prune_pre_restore(&root, 3, &root.join("pre-restore-6"));
        assert_eq!(names(&root), ["pre-restore-4", "pre-restore-5", "pre-restore-6", "pre-v2-from-v1-0"]);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn same_second_restores_keep_the_undo_copy_just_returned() {
        let root = temp("same-second");
        let (source, data, out) = (root.join("source"), root.join("data"), root.join("out"));
        for dir in [&source, &data, &out] {
            std::fs::create_dir_all(dir).unwrap();
        }
        std::fs::write(source.join("cards.json"), "[]").unwrap();
        let exported = PathBuf::from(export_to(&source, &out, None, 100).unwrap().dir);
        let mut retained = Vec::new();
        for i in 0..12 {
            let content = format!("[{i}]");
            std::fs::write(data.join("cards.json"), &content).unwrap();
            let result = restore(&data, &exported, 101).unwrap();
            let backup = PathBuf::from(result.backup);
            assert_eq!(std::fs::read_to_string(backup.join("cards.json")).unwrap(), content);
            retained.push(backup);
        }
        assert!(retained[..7].iter().all(|path| !path.exists()));
        assert!(retained[7..].iter().all(|path| path.exists()));
        let earlier_stamp = restore(&data, &exported, 100).unwrap();
        assert!(Path::new(&earlier_stamp.backup).is_dir());
        assert_eq!(names(&data.join(BACKUPS_DIR)).len(), KEEP_PRE_RESTORE);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn export_rejects_more_files_than_can_be_restored() {
        let root = temp("file-count");
        let (data, out) = (root.join("data"), root.join("out"));
        std::fs::create_dir(&data).unwrap();
        std::fs::create_dir(&out).unwrap();
        for index in 0..=MAX_FILES {
            std::fs::File::create(data.join(format!("chat-user-s{index}.jsonl"))).unwrap();
        }
        let error = export_to(&data, &out, None, 10).unwrap_err();
        assert!(error.contains(&MAX_FILES.to_string()), "{error}");
        assert!(names(&out).is_empty(), "不能留下不可恢复的备份目录");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn undo_snapshot_uses_the_live_knowledge_config_when_its_file_is_missing() {
        let root = temp("live-knowledge");
        let (source, data, out) = (root.join("source"), root.join("data"), root.join("out"));
        for dir in [&source, &data, &out] {
            std::fs::create_dir_all(dir).unwrap();
        }
        let name = crate::knowledge::CONFIG_FILE;
        std::fs::write(source.join(name), br#"{"version":1,"libraries":[],"sourceKinds":[]}"#).unwrap();
        let exported = PathBuf::from(export_to(&source, &out, None, 10).unwrap().dir);
        let (manifest, files) = read_backup(&exported).unwrap();
        assert!(!manifest.restore_knowledge_exactly, "普通备份使用合并恢复");
        let before = br#"{"version":1,"libraries":[{"root":"/old","name":"Old","exclusions":[],"paused":false}],"sourceKinds":[]}"#;
        let rollback = KnowledgeRollback { config: Some(before.to_vec()) };
        let result = restore_validated(&data, manifest, files, 20, Some(rollback)).unwrap();
        let (undo, undo_files) = read_backup(Path::new(&result.backup)).unwrap();
        assert!(undo.restore_knowledge_exactly);
        assert!(undo.removes.is_empty());
        assert_eq!(undo_files, [(name.to_string(), before.to_vec())]);
        let _ = std::fs::remove_dir_all(&root);
    }
}
