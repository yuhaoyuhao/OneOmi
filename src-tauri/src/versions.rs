// 文件版本快照 —— 对应原版的 version_folder / list_file_versions /
// read_file_version / delete_file_version / prune_versions / stamps。
//
// 🔴 设计要点：**用户手改过的文件不能被静默覆盖**。
//    写入前先存一份快照，恢复时给出可读时间。
//
// 布局：`<数据目录>/.snapshots/<父目录指纹>-<文件名>/<毫秒时间戳>-<指纹>`
//（目录键由 store::snapshot_dir 生成，带父目录指纹，避免不同目录下的
//  同名文件共用一个快照池）

use crate::paths;
use serde_json::{json, Value};
use std::path::PathBuf;

/// 全局快照清理器的单文件硬上限（与 store::SNAPSHOT_CAP_PER_FILE 一致）。
const MAX_KEEP: usize = crate::store::SNAPSHOT_CAP_PER_FILE;

#[derive(serde::Serialize)]
pub struct VersionList {
    versions: Vec<crate::store::Snapshot>,
}

/// 单个文件的所有快照（新到旧）。
#[tauri::command(async)]
pub fn list_versions(name: String) -> Result<VersionList, String> {
    paths::check_data_name(&name)?;
    Ok(VersionList { versions: crate::store::list_snapshots(&paths::data_path(&name)?)? })
}

/// 读某个快照的完整内容。
#[tauri::command(async)]
pub fn read_version(name: String, id: String) -> Result<Value, String> {
    Ok(json!({ "content": crate::store::read_snapshot(&paths::data_path(&name)?, &id)? }))
}

/// 删一个快照。
///
/// 🔴 只动快照副本，**永远不动当前文件**。副本移进可恢复区保留 30 天，
///    与 `oneomi versions rm` 的行为一致：同一个操作在应用里和命令行里
///    不应该一个能找回、一个找不回。
#[tauri::command(async)]
pub fn delete_version(name: String, id: String) -> Result<Value, String> {
    paths::check_data_name(&name)?;
    validate_id(&id)?;
    let path = version_path(&name, &id)?;
    if !path.exists() {
        return Err("快照不存在（可能已被清理）".into());
    }
    trash_version(&paths::data_dir()?, &name, &id, &path)?;
    Ok(json!({ "deleted": id, "name": name }))
}

/// 把当前内容存成快照（用户在动手改之前先存一份）。
#[tauri::command(async)]
pub fn snapshot_now(name: String) -> Result<Value, String> {
    paths::check_data_name(&name)?;
    let path = paths::data_path(&name)?;
    let _data_lock = crate::store::lock_app_data(&path)?;
    // 🔴 读 → 查重 → 写 必须整段持写锁，否则并发的保存/恢复可能在
    //    「查重通过」与「落盘」之间插进来，写出重复快照或覆盖别人的。
    crate::store::with_write_lock(|| {
        let bytes = std::fs::read(&path).map_err(|e| format!("读当前文件失败：{e}"))?;
        if bytes.is_empty() {
            return Err("文件是空的，没有可存的版本".into());
        }
        let fp = crate::store::fingerprint(&bytes);
        let dir = version_dir(&name)?;
        std::fs::create_dir_all(&dir).map_err(|e| format!("建目录失败：{e}"))?;

        // 同一内容不重复存 —— 快照列表要能当"改了什么"看，不是当备份仓库
        for v in crate::store::list_snapshots(&path)? {
            if crate::store::is_snapshot_id_shape(&v.id) && v.fingerprint == fp {
                return Ok(json!({ "skipped": true, "reason": "内容与现有快照相同", "id": v.id }));
            }
        }

        let (id, snapshot) = crate::store::unique_snapshot_path(&dir, now_ms(), &fp, true)?;
        // 🔴 原子写：直接 fs::write 的话，崩溃或并发清理可能留下**半截快照**，
        //    而历史版本一旦损坏，用户就永远回不去了。
        crate::store::atomic_write(&snapshot, &bytes)?;
        Ok(json!({ "id": id, "fingerprint": fp, "bytes": bytes.len() }))
    })
}

/// 用某个快照覆盖当前内容。
///
/// 🔴 覆盖前**先把当前内容存成新快照** —— 恢复本身也是一次修改，
///    不留退路的话用户点错一次就两头空。
///
/// 🔴 「读当前 → 存备份 → 写回」三步整段持写锁，且读失败必须报错：
///    `unwrap_or_default()` 会把权限/IO 错误吞成空内容，于是
///    「内容为空，不相同，备份一个空文件」—— 恢复完真正内容直接没了。
#[tauri::command(async)]
pub fn restore_version(name: String, id: String) -> Result<Value, String> {
    paths::check_data_name(&name)?;
    validate_id(&id)?;
    let target = paths::data_path(&name)?;
    let snap = version_path(&name, &id)?;
    let backup_dir = version_dir(&name)?;
    let _data_lock = crate::store::lock_app_data(&target)?;
    crate::store::with_write_lock(|| restore_into(&target, &snap, &backup_dir, &id))
}

/// 恢复的主体（不含路径解析与锁）。快照目录由调用方给，便于测试。
///
/// 🔴 读当前内容失败必须报错。原先 `unwrap_or_default()` 把权限/IO 错误
///    吞成空内容，于是走进「内容为空、与快照不同」的分支，先存一个**空
///    快照**覆盖掉真实的历史，再把文件写下去 —— 恢复完，真正内容没了，
///    而版本列表里还多了一条空的。
fn restore_into(
    target: &std::path::Path,
    snap: &std::path::Path,
    backup_dir: &std::path::Path,
    id: &str,
) -> Result<Value, String> {
    let bytes = std::fs::read(snap).map_err(|e| format!("读快照失败：{e}"))?;

    let backup = match std::fs::read(target) {
        Ok(cur) => {
            if !cur.is_empty() && crate::store::fingerprint(&cur) != crate::store::fingerprint(&bytes) {
                std::fs::create_dir_all(backup_dir).map_err(|e| e.to_string())?;
                let current_fp = crate::store::fingerprint(&cur);
                let (bid, backup) = crate::store::unique_snapshot_path(&backup_dir, now_ms(), &current_fp, true)?;
                crate::store::atomic_write(&backup, &cur)?;
                Some(bid)
            } else {
                None
            }
        }
        // 当前文件还不存在（或已被删掉）：没什么可备份的
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Err(e) => return Err(format!("读当前文件失败，已放弃恢复：{e}")),
    };

    crate::store::atomic_write(target, &bytes)?;
    Ok(json!({
        "restored": id,
        "bytes": bytes.len(),
        "backup": backup,
        "note": backup.map(|b| format!("覆盖前的版本已存为 {b}")).unwrap_or_else(|| "内容与快照相同，无需备份".into()),
    }))
}

/// 清理快照：单个文件只留最近 `keep` 份，全部文件受全局上限约束。
#[tauri::command(async)]
pub fn prune_versions(name: Option<String>, keep: Option<usize>) -> Result<Value, String> {
    // store::prune_global 会再次按每文件 20 份收敛；先在入口统一契约，
    // 避免返回 keep=50 但随后静默删除 21..50 的历史版本。
    let keep = keep.unwrap_or(MAX_KEEP).clamp(1, MAX_KEEP);
    let single = match name {
        Some(n) => {
            paths::check_data_name(&n)?;
            crate::store::prune_snapshots(&paths::data_path(&n)?, keep)
        }
        None => Ok(0),
    };
    let global = crate::store::prune_global()?;
    Ok(json!({ "pruned": single?, "prunedGlobal": global, "keep": keep }))
}

#[cfg(test)]
mod prune_contract_tests {
    use super::MAX_KEEP;

    #[test]
    fn keep_is_bounded_by_global_snapshot_cap() {
        assert_eq!(Some(50).unwrap_or(MAX_KEEP).clamp(1, MAX_KEEP), MAX_KEEP);
        assert_eq!(Some(0).unwrap_or(MAX_KEEP).clamp(1, MAX_KEEP), 1);
        assert_eq!(Some(7).unwrap_or(MAX_KEEP).clamp(1, MAX_KEEP), 7);
    }
}

/// 版本目录的磁盘占用（给设置页显示）。
fn versions_usage_impl() -> Result<Value, String> {
    let root = paths::data_dir()?.join(".snapshots");
    if !root.exists() {
        return Ok(json!({ "files": 0, "bytes": 0, "filesTracked": 0 }));
    }
    let mut count = 0u64;
    let mut bytes = 0u64;
    let mut tracked = 0u64;
    for sub in walkdir::WalkDir::new(&root).into_iter().flatten() {
        if sub.file_name().to_str().is_some_and(crate::store::is_snapshot_temp_name) {
            continue;
        }
        if sub.file_type().is_file() {
            count += 1;
            if let Ok(m) = sub.metadata() {
                bytes += m.len();
            }
        } else if sub.file_type().is_dir() && sub.depth() == 1 {
            tracked += 1;
        }
    }
    Ok(json!({ "files": count, "bytes": bytes, "filesTracked": tracked }))
}

#[tauri::command]
pub async fn versions_usage() -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(versions_usage_impl)
        .await
        .map_err(|error| format!("后台任务失败：{error}"))?
}

fn version_dir(name: &str) -> Result<PathBuf, String> {
    paths::check_data_name(name)?;
    crate::store::snapshot_dir(&paths::data_path(name)?)
}

fn version_path(name: &str, id: &str) -> Result<PathBuf, String> {
    validate_id(id)?;
    Ok(version_dir(name)?.join(id))
}

/// 快照 id 是我们自己生成的 `毫秒-指纹`，但仍要挡分隔符 ——
// 数据目录里可能有别的进程写的文件，不能只靠"我们写的应该安全"。
///
/// 形状与 CLI 的 `VERSION_ID_RE`（`^\d+-[0-9a-f]{8}(-\d+)?$`）相同，
/// 两边由 resources/data-contract.json 的同一组用例约束。
fn validate_id(id: &str) -> Result<(), String> {
    if !crate::store::is_snapshot_id_shape(id) {
        return Err("快照 id 不合法".into());
    }
    Ok(())
}

/// 被删除的快照存放处，与 CLI 的 `oneomi versions rm` 共用。
const TRASH_DIR: &str = ".trash-versions";
const TRASH_RETENTION: std::time::Duration = std::time::Duration::from_secs(30 * 24 * 60 * 60);

/// 把一个快照移进可恢复区，并顺手清掉其中超过保留期的旧条目。
/// 条目命名 `<毫秒>-<数据文件名>-<快照 id>`，与 CLI 一致。
fn trash_version(data_dir: &std::path::Path, name: &str, id: &str, path: &std::path::Path) -> Result<PathBuf, String> {
    let trash = data_dir.join(TRASH_DIR);
    std::fs::create_dir_all(&trash).map_err(|e| format!("建可恢复区失败：{e}"))?;
    if let Ok(entries) = std::fs::read_dir(&trash) {
        for entry in entries.flatten() {
            let expired = entry
                .metadata()
                .and_then(|metadata| metadata.modified())
                .ok()
                .and_then(|modified| modified.elapsed().ok())
                .is_some_and(|age| age > TRASH_RETENTION);
            if expired {
                let _ = std::fs::remove_file(entry.path());
            }
        }
    }
    let target = trash.join(format!("{}-{name}-{id}", now_ms()));
    std::fs::rename(path, &target).map_err(|e| format!("删除失败：{e}"))?;
    Ok(target)
}

fn now_ms() -> u128 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0)
}
#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "oneomi-ver-{tag}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// 应用与 CLI 共用的数据规则：指纹、快照目录名、文件名与版本号的合法形状、
    /// 快照上限。CLI 侧由 scripts/data-contract-test.mjs 用同一份用例检查。
    #[test]
    fn data_contract_matches_the_shared_vectors() {
        let contract: Value = serde_json::from_str(include_str!("../resources/data-contract.json")).unwrap();
        let list = |path: &[&str]| -> Vec<Value> {
            path.iter().fold(&contract, |value, key| &value[*key]).as_array().expect("契约里缺少列表").clone()
        };
        let text = |value: &Value| value.as_str().unwrap().to_owned();

        for case in list(&["fingerprints"]) {
            assert_eq!(crate::store::fingerprint(text(&case["text"]).as_bytes()), text(&case["fingerprint"]), "指纹：{case}");
        }
        for case in list(&["snapshotKeys"]) {
            assert_eq!(
                crate::store::snapshot_key_for(&text(&case["parent"]), &text(&case["name"])),
                text(&case["key"]),
                "快照目录名：{case}"
            );
        }
        for name in list(&["dataNames", "valid"]) {
            assert!(paths::check_data_name(&text(&name)).is_ok(), "应接受数据文件名 {name}");
        }
        for name in list(&["dataNames", "invalid"]) {
            assert!(paths::check_data_name(&text(&name)).is_err(), "应拒绝数据文件名 {name}");
        }
        for id in list(&["versionIds", "valid"]) {
            assert!(validate_id(&text(&id)).is_ok(), "应接受版本号 {id}");
        }
        for id in list(&["versionIds", "invalid"]) {
            assert!(validate_id(&text(&id)).is_err(), "应拒绝版本号 {id}");
        }
        let snapshots = &contract["snapshots"];
        assert_eq!(snapshots["capPerFile"].as_u64(), Some(crate::store::SNAPSHOT_CAP_PER_FILE as u64));
        assert_eq!(snapshots["bytesPerFile"].as_u64(), Some(crate::store::SNAPSHOT_BYTES_PER_FILE));
        assert_eq!(snapshots["trashDir"].as_str(), Some(TRASH_DIR));
        assert_eq!(snapshots["trashRetentionDays"].as_u64(), Some(TRASH_RETENTION.as_secs() / 86_400));
    }

    /// 删除版本是移进可恢复区，不是抹掉；内容必须原样还在。
    #[test]
    fn deleting_a_version_moves_it_to_the_recoverable_area() {
        let data = scratch("trash");
        let snapshots = data.join(".snapshots").join("probe");
        std::fs::create_dir_all(&snapshots).unwrap();
        let id = "1794577345491-81eba6bf";
        let snapshot = snapshots.join(id);
        std::fs::write(&snapshot, b"old content").unwrap();

        let trashed = trash_version(&data, "tags.json", id, &snapshot).unwrap();
        assert!(!snapshot.exists(), "快照应离开快照目录");
        assert_eq!(std::fs::read(&trashed).unwrap(), b"old content");
        assert_eq!(trashed.parent().unwrap(), data.join(TRASH_DIR));
        assert!(trashed.file_name().unwrap().to_string_lossy().ends_with(&format!("-tags.json-{id}")));
        std::fs::remove_dir_all(&data).unwrap();
    }

    /// 🔴 恢复之前必须先把当前内容存成快照 —— 恢复本身也是一次修改。
    #[test]
    fn restore_backs_up_the_content_it_is_about_to_overwrite() {
        let dir = scratch("restore");
        let target = dir.join("tags.json");
        let snap = dir.join("snap-1");
        let backups = dir.join("backups");
        std::fs::write(&target, b"current").unwrap();
        std::fs::write(&snap, b"older").unwrap();

        let r = restore_into(&target, &snap, &backups, "snap-1").unwrap();

        assert_eq!(std::fs::read_to_string(&target).unwrap(), "older");
        let bid = r["backup"].as_str().expect("应当留下退路");
        assert_eq!(std::fs::read_to_string(backups.join(bid)).unwrap(), "current");

        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// 内容与快照相同时不必备份。
    #[test]
    fn restore_skips_backup_when_content_is_identical() {
        let dir = scratch("same");
        let target = dir.join("a.json");
        let snap = dir.join("s");
        let backups = dir.join("b");
        std::fs::write(&target, b"same").unwrap();
        std::fs::write(&snap, b"same").unwrap();

        let r = restore_into(&target, &snap, &backups, "s").unwrap();
        assert!(r["backup"].is_null());
        assert!(!backups.exists(), "内容没变就不该造出快照目录");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// 🔴 读当前内容失败必须报错，不能当成「空内容」继续。
    ///
    /// 旧实现 `unwrap_or_default()` 会先存一个**空快照**顶替真实历史，
    /// 再把文件写下去 —— 版本列表里多一条空记录，真正内容已经没了。
    #[test]
    fn restore_aborts_and_writes_no_empty_backup_when_current_is_unreadable() {
        let dir = scratch("unreadable");
        // 目标是个目录：读它必然失败
        let target = dir.join("target-is-a-dir");
        std::fs::create_dir_all(&target).unwrap();
        let snap = dir.join("s");
        let backups = dir.join("b");
        std::fs::write(&snap, b"older").unwrap();

        let err = restore_into(&target, &snap, &backups, "s").unwrap_err();
        assert!(err.contains("读当前文件失败"), "实际：{err}");
        let stray: Vec<String> = std::fs::read_dir(&backups)
            .map(|d| d.filter_map(|e| e.ok()).map(|e| e.file_name().to_string_lossy().into_owned()).collect())
            .unwrap_or_default();
        assert!(stray.is_empty(), "不该写出空快照占位：{stray:?}");

        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// 快照 id 必须挡分隔符。
    #[test]
    fn version_id_rejects_traversal() {
        for bad in ["../escape", "a/b", "a\\b", "..", ""] {
            assert!(validate_id(bad).is_err(), "本该拒绝：{bad:?}");
        }
        assert!(validate_id("1700000000000-abcd1234").is_ok());
    }

    #[test]
    fn same_millisecond_snapshot_ids_keep_legacy_shape_then_add_sequence() {
        let dir = scratch("same-millisecond");
        let (first_id, first_path) = crate::store::unique_snapshot_path(&dir, 1_700_000_000_000, "81eba6bf", true).unwrap();
        std::fs::write(&first_path, b"first").unwrap();
        let (second_id, _) = crate::store::unique_snapshot_path(&dir, 1_700_000_000_000, "81eba6bf", true).unwrap();
        assert_eq!(first_id, "1700000000000-81eba6bf");
        assert_eq!(second_id, "1700000000000-81eba6bf-0");
        let (automatic_id, _) = crate::store::unique_snapshot_path(&dir, 1_700_000_000_001, "81eba6bf", false).unwrap();
        assert_eq!(automatic_id, "1700000000001-81eba6bf-0");
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
