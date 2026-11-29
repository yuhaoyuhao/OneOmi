// 文件读写：编码探测、原子写、快照版本。
//
// 🔴 两个刻意的取舍：
//    1. **原子写**（写临时文件 + rename）—— 文件管理器里一个半写的
//       tags.json 会让用户丢标签，而 rename 在同一卷上是原子的。
//    2. **快照版本** —— 用户手改过的文件不能被 agent 的覆盖写冲掉。
//       写之前若内容指纹变了，先存快照，再落盘。

use crate::paths;
use parking_lot::Mutex;
use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

/// 进程内串行化写入，避免同名文件的并发写互相覆盖。
///
/// 🔴 用一把全局锁而不是按文件名建锁表：OneOmi 的写入都是小文件
///    （tags.json / sidebar.json / 快照），串行化的代价可以忽略，
///    而锁表本身要处理生命周期与清理 —— 那才是真正会出 bug 的地方。
static WRITE_LOCK: Mutex<()> = Mutex::new(());

/// 文本读写共用的硬上限，避免检查前后的文件替换造成无界读取。
pub const MAX_TEXT_BYTES: u64 = 64 * 1024 * 1024;

/// 跑在一把全局写锁里。`restore_version` 这类「读旧 → 存快照 → 写新」
/// 的多步操作必须整段持锁，否则两步之间会被别的写插进来。
pub fn with_write_lock<T>(f: impl FnOnce() -> Result<T, String>) -> Result<T, String> {
    let _g = WRITE_LOCK.lock();
    f()
}

pub struct DataFileLock {
    dir: PathBuf,
    token: String,
}

impl Drop for DataFileLock {
    fn drop(&mut self) {
        let owner = std::fs::read_to_string(self.dir.join("owner")).unwrap_or_default();
        if owner.contains(&self.token) {
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }
}

fn lock_owner_age(owner: &serde_json::Value) -> Option<u64> {
    let at = owner.get("at")?.as_u64()?;
    Some(std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .ok()?
        .as_millis() as u64)
        .map(|now| now.saturating_sub(at))
}

/// 数据锁超过这个时长就算陈旧。CLI 的 LOCK_STALE_MS 与它相同，见 resources/agent-channel.json。
pub(crate) const LOCK_STALE: std::time::Duration = std::time::Duration::from_secs(60);

fn data_lock_is_stale(dir: &Path) -> bool {
    let owner = std::fs::read_to_string(dir.join("owner"))
        .ok()
        .and_then(|raw| serde_json::from_str::<serde_json::Value>(&raw).ok());
    if let Some(owner) = owner {
        if let Some(pid) = owner.get("pid").and_then(|value| value.as_i64()) {
            let alive = u32::try_from(pid).is_ok_and(|pid| pid > 0 && crate::proc::pid_alive(pid));
            if alive && lock_owner_age(&owner).is_some_and(|age| age < LOCK_STALE.as_millis() as u64) {
                return false;
            }
            if alive {
                return true;
            }
        }
    }
    std::fs::metadata(dir)
        .ok()
        .and_then(|metadata| metadata.modified().ok())
        .and_then(|modified| modified.elapsed().ok())
        .is_some_and(|age| age > LOCK_STALE)
}

/// CLI（folder/tag）与 App 共用同一把跨进程数据锁，避免 read-modify-write 互相覆盖。
pub fn lock_app_data(path: &Path) -> Result<DataFileLock, String> {
    let file_name = path.file_name().and_then(|name| name.to_str()).ok_or("数据文件没有文件名")?;
    let dir = path.with_file_name(format!(".{file_name}.lock"));
    let token = format!(
        "{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|duration| duration.as_nanos())
            .unwrap_or(0)
    );
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
    loop {
        match std::fs::create_dir(&dir) {
            Ok(()) => {
                let at = std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|duration| duration.as_millis() as u64)
                    .unwrap_or(0);
                let owner = serde_json::json!({
                    "pid": std::process::id(),
                    "token": token,
                    "at": at,
                });
                if let Err(error) = std::fs::write(dir.join("owner"), owner.to_string()) {
                    let _ = std::fs::remove_dir_all(&dir);
                    return Err(format!("写数据文件锁失败：{error}"));
                }
                return Ok(DataFileLock { dir, token });
            }
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                if data_lock_is_stale(&dir) {
                    let _ = std::fs::remove_dir_all(&dir);
                    continue;
                }
                if std::time::Instant::now() >= deadline {
                    return Err("数据文件正被另一个进程修改，请稍后重试".into());
                }
                std::thread::sleep(std::time::Duration::from_millis(50));
            }
            Err(error) => return Err(format!("创建数据文件锁失败：{error}")),
        }
    }
}

fn with_lock<T>(f: impl FnOnce() -> Result<T, String>) -> Result<T, String> {
    with_write_lock(f)
}

/// 内容指纹（FNV-1a 32 位）。够用且无依赖；不是安全哈希，
/// 只用于「变了没有」判断。
pub fn fingerprint(bytes: &[u8]) -> String {
    let mut h: u32 = 0x811c_9dc5;
    for b in bytes {
        h ^= *b as u32;
        h = h.wrapping_mul(0x0100_0193);
    }
    format!("{h:08x}")
}

/// 探测文本编码：优先 UTF-8（含 BOM），否则 GB18030（中文 Windows 产物常见）。
pub fn decode_text_bytes(bytes: &[u8]) -> String {
    if bytes.starts_with(&[0xEF, 0xBB, 0xBF]) {
        return String::from_utf8_lossy(&bytes[3..]).into_owned();
    }
    if bytes.starts_with(&[0xFF, 0xFE]) {
        // UTF-16LE BOM（Windows 记事本最常见）
        let units: Vec<u16> = bytes[2..]
            .chunks_exact(2)
            .map(|c| u16::from_le_bytes([c[0], c[1]]))
            .collect();
        return String::from_utf16_lossy(&units);
    }
    if bytes.starts_with(&[0xFE, 0xFF]) {
        // UTF-16BE BOM：先转成 utf16 的 u16 序列，再交给标准库转 UTF-8
        let units: Vec<u16> = bytes[2..]
            .chunks_exact(2)
            .map(|c| u16::from_be_bytes([c[0], c[1]]))
            .collect();
        return String::from_utf16_lossy(&units);
    }
    match std::str::from_utf8(bytes) {
        Ok(s) => s.to_string(),
        Err(_) => {
            let (cow, _, _) = encoding_rs::GB18030.decode(bytes);
            cow.into_owned()
        }
    }
}

/// 严格解码：只接受 UTF-8（含 BOM）与显式的 UTF-16 BOM，其余一律报错。
///
/// 🔴 这条只给**会写回**的路径用（编辑器保存）。只读的地方继续用宽松的
///    `decode_text_bytes` —— 读 GB18030 的老文件仍然要能打开。
///    但保存路径必须严格：遇到任何非法 UTF-8 就整文件按 GB18030 解读，
///    一个坏字节会让整篇中文变乱码，而这份乱码随后被原样写回磁盘，
///    用户手上的原文件就此损坏 —— 只读路径的"宽容"绝不能变成写回的"宽容"。
pub fn decode_text_bytes_strict(bytes: &[u8]) -> Result<String, String> {
    if bytes.starts_with(&[0xEF, 0xBB, 0xBF])
        || bytes.starts_with(&[0xFF, 0xFE])
        || bytes.starts_with(&[0xFE, 0xFF])
    {
        return Ok(decode_text_bytes(bytes));
    }
    match std::str::from_utf8(bytes) {
        Ok(s) => Ok(s.to_string()),
        Err(_) => Err(
            "这个文件不是 UTF-8 文本（可能是 GB18030）。为避免把整篇中文写成乱码，已阻止保存。"
                .into(),
        ),
    }
}

/// 原子写：同卷临时文件 + rename。
///
/// 🔴 两个容易被忽略的点：
///
///    1. **目标是符号链接时必须先解析**。rename 替换的是目录项本身，
///       所以对 `link.txt -> ~/notes.txt` 原子写会把**链接本身**换成普通
///       文件，而用户真正在编辑的 `notes.txt` 一字未改 —— 表现为
///       「保存成功但内容没变」，而且链接从此断开。
///    2. **沿用原文件的权限位**。临时文件是新建的，默认 0600；
///       rename 覆盖一个 0644 的共享文件后，别的程序就读不到了。
pub fn atomic_write(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let target = resolve_write_target(path);
    let dir = target.parent().ok_or("目标没有父目录")?;
    std::fs::create_dir_all(dir).map_err(|e| format!("建目录失败：{e}"))?;
    // 权限要在 rename 之前取：那时原文件还在。
    let mode = file_mode(&target);
    // 🔴 临时文件名必须每次唯一（见 temp_path）。原先只有 pid，于是
    //    **同一进程内**连续两次写不同目标时会撞名：第二次的 write 抢走了
    //    第一次的临时文件，随后的 rename 拿到的是对方的数据 —— 写进去的
    //    是别的东西，或者第一次的 rename 直接失败。控制通道上尤其致命：
    //    tick 里 700ms 内连续写 request 与 result，第三次之后通道永久无响应。
    let tmp = temp_path(&target)?;
    // 写 + fsync 之后再 rename：只写不 sync 时，崩溃/断电后 rename 可能
    // 先落盘而数据块没落盘，目标文件变成 0 字节或半截。
    let write = (|| -> std::io::Result<()> {
        let mut file = std::fs::OpenOptions::new().write(true).create_new(true).open(&tmp)?;
        file.write_all(bytes)?;
        file.sync_all()
    })();
    if let Err(e) = write {
        let _ = std::fs::remove_file(&tmp);
        return Err(format!("写临时文件失败：{e}"));
    }
    if let Some(mode) = mode {
        if let Err(e) = set_mode(&tmp, mode) {
            let _ = std::fs::remove_file(&tmp);
            return Err(format!("设置临时文件权限失败：{e}"));
        }
    } else {
        // 新文件默认 0600：数据目录里的聊天/检查/知识库文件不该被同机
        // 其他用户读到。既有文件仍沿用原来的权限位。
        let _ = set_mode(&tmp, 0o600);
    }
    std::fs::rename(&tmp, &target).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("替换目标失败：{e}")
    })
}

/// 符号链接就写它指向的真实文件，否则原链接会被 rename 替换掉。
fn resolve_write_target(path: &Path) -> PathBuf {
    match std::fs::symlink_metadata(path) {
        Ok(md) if md.file_type().is_symlink() => path.canonicalize().unwrap_or_else(|_| path.to_path_buf()),
        _ => path.to_path_buf(),
    }
}

#[cfg(unix)]
fn file_mode(path: &Path) -> Option<u32> {
    use std::os::unix::fs::PermissionsExt;
    std::fs::metadata(path).ok().map(|m| m.permissions().mode())
}

#[cfg(unix)]
fn set_mode(path: &Path, mode: u32) -> std::io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode))
}

#[cfg(not(unix))]
fn file_mode(_path: &Path) -> Option<u32> {
    None
}

#[cfg(not(unix))]
fn set_mode(_path: &Path, _mode: u32) -> std::io::Result<()> {
    Ok(())
}

/// 为原子写生成同目录临时路径。调用方负责保证父目录存在。
fn temp_path(path: &Path) -> Result<PathBuf, String> {
    let dir = path.parent().ok_or("目标没有父目录")?;
    let uniq = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    Ok(dir.join(format!(
        ".{}.{}-{}.tmp",
        path.file_name().and_then(|s| s.to_str()).unwrap_or("out"),
        std::process::id(),
        uniq
    )))
}

pub(crate) fn is_snapshot_temp_name(name: &str) -> bool {
    name.starts_with('.') && (name.ends_with(".tmp") || name.contains(".tmp-"))
}

pub(crate) fn is_snapshot_id_shape(id: &str) -> bool {
    if id.len() > 64 { return false; }
    let parts: Vec<&str> = id.split('-').collect();
    let digits = |part: &str| !part.is_empty() && part.bytes().all(|byte| byte.is_ascii_digit());
    let fingerprint = |part: &str| {
        part.len() == 8 && part.bytes().all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
    };
    match parts.as_slice() {
        [stamp, fp] => digits(stamp) && fingerprint(fp),
        [stamp, fp, sequence] => digits(stamp) && fingerprint(fp) && digits(sequence),
        _ => false,
    }
}

/// 原子创建新文件，目标已存在时绝不覆盖。
///
/// 先完整写入同目录临时文件，再用 hard-link 把临时文件以 create-new
/// 语义挂到目标路径。hard-link 在目标不存在时是原子的，随后删除临时
/// 链接不会影响目标文件内容。
pub fn atomic_create_new(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let dir = path.parent().ok_or("目标没有父目录")?;
    if !dir.is_dir() {
        return Err("目标目录不存在".into());
    }
    let tmp = temp_path(path)?;
    std::fs::write(&tmp, bytes).map_err(|e| format!("写临时文件失败：{e}"))?;
    match std::fs::hard_link(&tmp, path) {
        Ok(()) => {
            let _ = std::fs::remove_file(&tmp);
            Ok(())
        }
        Err(e) => {
            // 硬链接在 exFAT/FAT/SMB 等文件系统上可能直接不支持。退回到
            // create_new + 写入：语义仍是“目标存在就绝不覆盖”，只是多写一次。
            if std::fs::symlink_metadata(path).is_ok() {
                let _ = std::fs::remove_file(&tmp);
                return Err("目标已存在，请换一个文件名".into());
            }
            let fallback = (|| -> std::io::Result<()> {
                let mut file = std::fs::OpenOptions::new().write(true).create_new(true).open(path)?;
                file.write_all(bytes)?;
                file.sync_all()
            })();
            let _ = std::fs::remove_file(&tmp);
            match fallback {
                Ok(()) => Ok(()),
                Err(_fallback_error) if std::fs::symlink_metadata(path).is_ok() => {
                    Err("目标已存在，请换一个文件名".into())
                }
                Err(fallback_error) => Err(format!("创建文件失败：{fallback_error}（hard link 失败：{e}）")),
            }
        }
    }
}

/// 快照目录：`<数据目录>/.snapshots/<父目录指纹>-<文件名>/<时间戳>-<指纹>`。
///
/// 🔴 键里必须带**父目录指纹**。只按 basename 划分时，`/a/notes.md` 与
///    `/b/notes.md` 共用一个快照池：打开 B 时看到的是 A 的历史版本，
///    「恢复」会把 A 的内容写进 B。
pub fn snapshot_dir(path: &Path) -> Result<PathBuf, String> {
    let data = paths::data_dir()?;
    let root = data.join(".snapshots");
    let dir = root.join(snapshot_key(path)?);
    migrate_legacy_snapshots(&data, path, &dir);
    Ok(dir)
}

/// 旧版（<=1.4.x）快照目录只按文件名划分：`.snapshots/<文件名>`。
///
/// 🔴 数据目录里的文件，父目录是确定的，旧目录可以精确迁到新键下。
///    用户文档的旧目录只剩文件名，无法判断属于哪个目录，保持原样不动，
///    以免把 A 的历史并进 B。
fn migrate_legacy_snapshots(data: &Path, path: &Path, new_dir: &Path) {
    if new_dir.exists() {
        return;
    }
    let Some(name) = path.file_name() else { return };
    let in_data = path
        .parent()
        .map(|p| paths::is_within(data, p) && p.canonicalize().ok() == data.canonicalize().ok())
        .unwrap_or(false);
    if !in_data {
        return;
    }
    let legacy = data.join(".snapshots").join(name);
    if legacy.is_dir() {
        let _ = std::fs::rename(&legacy, new_dir);
    }
}

/// 同名文件的区分键：父目录真实路径的指纹 + 文件名。
fn snapshot_key(path: &Path) -> Result<String, String> {
    let name = path
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or("目标没有文件名")?;
    let parent = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    let real = parent.canonicalize().unwrap_or_else(|_| parent.to_path_buf());
    Ok(snapshot_key_for(&real.to_string_lossy(), name))
}

/// 快照目录名：`<父目录真实路径的指纹>-<文件名>`。
/// CLI 的 `snapshotKey` 是同一条规则，两边由 resources/data-contract.json 约束；
/// 任何一边算出不同的名字，同一个文件的历史就会分裂到两个目录里。
pub(crate) fn snapshot_key_for(real_parent: &str, name: &str) -> String {
    format!("{}-{}", fingerprint(real_parent.as_bytes()), name)
}

/// 写前若目标已有内容且指纹不同，先存快照。
///
/// 🔴 「读旧 → 存快照 → 写新」这三步必须**在锁内完成**。
///    两个并发写（agent 一边写、用户在 UI 里改）如果各自先读到同一份
///    旧内容，两边存的快照会互相覆盖 —— 用户的历史版本凭空少一份，
///    而且这种丢失只在高并发时出现，极难查。
pub fn write_with_snapshot(path: &Path, bytes: &[u8]) -> Result<Option<String>, String> {
    with_lock(|| write_with_snapshot_locked(path, bytes))
}

/// Empty expected fingerprint means the caller read a missing file.
pub fn write_with_fingerprint(path: &Path, bytes: &[u8], expected: &str) -> Result<Option<String>, String> {
    with_lock(|| {
        let actual = match std::fs::File::open(path) {
            Ok(file) => {
                let mut current = Vec::new();
                file.take(MAX_TEXT_BYTES + 1).read_to_end(&mut current).map_err(|e| e.to_string())?;
                if current.len() as u64 > MAX_TEXT_BYTES { return Err("数据文件超过 64MB 上限".into()); }
                fingerprint(&current)
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => String::new(),
            Err(error) => return Err(format!("读取当前数据失败：{error}")),
        };
        if actual != expected { return Err("数据已被其他操作修改，请重新加载后重试".into()); }
        write_with_snapshot_locked(path, bytes)
    })
}

/// 在同一把写锁内检查外部变更并保存文本。
///
/// `expected_original` 是前端打开文件时拿到的解码后原文。比较发生在
/// 实际写入前且与写入串行化，因此外部修改不会被静默覆盖。新文件走
/// `atomic_create_new`，即使目标在检查后被别的进程抢先创建也不会覆盖。
pub fn write_text_checked(
    path: &Path,
    text: &str,
    expected_original: Option<&str>,
    create_new: bool,
) -> Result<Option<String>, String> {
    with_lock(|| {
        if create_new {
            if std::fs::symlink_metadata(path).is_ok() {
                return Err("目标已存在，请换一个文件名".into());
            }
            atomic_create_new(path, text.as_bytes())?;
            return Ok(None);
        }

        let expected = expected_original.ok_or("保存现有文件需要 expected_original")?;
        let metadata = std::fs::metadata(path).map_err(|e| format!("读文件元信息失败：{e}"))?;
        if !metadata.is_file() {
            return Err("目标不是普通文件".into());
        }
        if metadata.len() > MAX_TEXT_BYTES {
            return Err("文本文件超过 64MB 上限".into());
        }
        // metadata 与 open 之间文件可能被外部替换，因此实际读取也要
        // 截断在硬上限内，不能只信一次 metadata 检查。
        let file = std::fs::File::open(path).map_err(|e| format!("读文件失败：{e}"))?;
        let mut current = Vec::new();
        file.take(MAX_TEXT_BYTES + 1)
            .read_to_end(&mut current)
            .map_err(|e| format!("读文件失败：{e}"))?;
        if current.len() as u64 > MAX_TEXT_BYTES {
            return Err("文本文件超过 64MB 上限".into());
        }
        // 🔴 严格解码：非 UTF-8 的文件一律拒绝写回。宽松解码会把整篇中文
        //    变成乱码，而这份乱码一旦落盘，原文件就毁了。
        let current_text = decode_text_bytes_strict(&current)?;
        if current_text != expected {
            return Err("文件已在外部更改，请重新加载后再保存".into());
        }
        write_with_snapshot_locked(path, text.as_bytes())
    })
}

/// Choose a collision-free snapshot id while the caller holds the write lock.
/// 手动保存先尝试时间戳与指纹，自动快照从序号 0 开始。
pub(crate) fn unique_snapshot_path(
    dir: &Path,
    stamp: u128,
    fingerprint: &str,
    prefer_base: bool,
) -> Result<(String, PathBuf), String> {
    if prefer_base {
        let id = format!("{stamp}-{fingerprint}");
        let path = dir.join(&id);
        if !path.exists() {
            return Ok((id, path));
        }
    }
    for sequence in 0..=1000u32 {
        let id = format!("{stamp}-{fingerprint}-{sequence}");
        let path = dir.join(&id);
        if !path.exists() {
            return Ok((id, path));
        }
    }
    Err("快照命名反复冲突，放弃保存".into())
}

/// 只记录界面状态的数据文件：阅读位置、阅读设置、打开的标签、首次引导进度。
/// 它们不含用户写下的内容，每次滚动或调整布局都会改写，留历史版本没有用处，
/// 也没有任何界面读取这些版本。用户内容（标注、标签、侧栏分组、检查记录）照常留快照。
const NO_SNAPSHOT_DATA_FILES: &[&str] = &[
    "workspace-session.json",
    "reader-settings.json",
    "reading-progress.json",
    "onboarding.json",
];

fn keeps_snapshots(path: &Path) -> bool {
    let Some(name) = path.file_name().and_then(|name| name.to_str()) else { return true; };
    if !NO_SNAPSHOT_DATA_FILES.contains(&name) {
        return true;
    }
    // 只豁免数据目录里的这几个文件；用户自己的同名文件照常留快照。
    match (paths::data_dir(), path.parent()) {
        (Ok(data), Some(parent)) => parent != data,
        _ => true,
    }
}

fn write_with_snapshot_locked(path: &Path, bytes: &[u8]) -> Result<Option<String>, String> {
    let existing = match std::fs::File::open(path) {
        Ok(file) => {
            let mut current = Vec::new();
            file.take(MAX_TEXT_BYTES + 1)
                .read_to_end(&mut current)
                .map_err(|e| format!("读原文件失败：{e}"))?;
            if current.len() as u64 > MAX_TEXT_BYTES {
                return Err("原文件超过 64MB 上限".into());
            }
            Some(current)
        }
        // 🔴 只有「文件不存在」才等于「没有旧内容可备份」。其余读错误
        //    （权限、目录、I/O 故障）必须报出来：折叠成 None 会让
        //    write_with_snapshot_locked 直接覆盖，用户的旧内容就永久没了。
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Err(e) => return Err(format!("读原文件失败：{e}")),
    };
    let mut saved = None;
    if let Some(old) = existing.as_ref() {
        let old_fp = fingerprint(old);
        let new_fp = fingerprint(bytes);
        if old_fp != new_fp && !old.is_empty() && keeps_snapshots(path) {
            let dir = snapshot_dir(path)?;
            std::fs::create_dir_all(&dir).map_err(|e| format!("建快照目录失败：{e}"))?;
            // 🔴 用**毫秒**而不是秒。秒级时间戳下，同一秒内的两次写会
            // 生成同名快照，后者直接覆盖前者 —— 用户的历史版本凭空消失，
            // 而且只在「快速连续改两次」时出现，极难复现。
            let stamp = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_millis())
                .unwrap_or(0);
            // 🔴 再加一个递增后缀，彻底消除同毫秒碰撞的可能
            let (_, snap) = unique_snapshot_path(&dir, stamp, &old_fp, false)?;
            // 🔴 走原子写：直接 std::fs::write 的话，prune_global 可能在
            //    写到一半时把这个文件删掉或读到，留下一个**半截的快照**。
            //    而历史版本一旦损坏，用户就永远回不去了。
            atomic_write(&snap, old)?;
            saved = Some(snap.to_string_lossy().into_owned());
        }
    }
    atomic_write(path, bytes)?;
    Ok(saved)
}

/// 清理快照，只保留该文件最近 `keep` 份。
pub fn prune_snapshots(path: &Path, keep: usize) -> Result<usize, String> {
    let dir = snapshot_dir(path)?;
    prune_dir(&dir, keep)
}

/// 按 mtime 保留最近 `keep` 份，删掉更旧的。
fn prune_dir(dir: &Path, keep: usize) -> Result<usize, String> {
    if !dir.exists() {
        return Ok(0);
    }
    let mut entries: Vec<(std::time::SystemTime, u64, PathBuf)> = std::fs::read_dir(dir)
        .map_err(|e| e.to_string())?
        .filter_map(|e| e.ok())
        .filter_map(|e| {
            let name = e.file_name();
            let name = name.to_str()?;
            if is_snapshot_temp_name(name) || !is_snapshot_id_shape(name) {
                return None;
            }
            let m = e.metadata().ok()?;
            if !m.is_file() {
                return None;
            }
            Some((m.modified().ok()?, m.len(), e.path()))
        })
        .collect();
    entries.sort_by(|a, b| b.0.cmp(&a.0));
    let mut removed = 0;
    let mut total_bytes = 0u64;
    for (index, (_, size, path)) in entries.into_iter().enumerate() {
        let over_count = index >= keep;
        let over_bytes = index > 0 && total_bytes.saturating_add(size) > SNAPSHOT_BYTES_PER_FILE;
        if over_count || over_bytes {
            if std::fs::remove_file(&path).is_ok() {
                removed += 1;
            }
        } else {
            total_bytes = total_bytes.saturating_add(size);
        }
    }
    Ok(removed)
}

/// 单个文件保留的快照上限。
///
/// 🔴 上限必须**按文件分别计数**。原先是一个跨全部文件的全局 200，
///    按 mtime 从最旧开始删 —— 于是用户改得多的文件会把别人文件的
///    历史版本整片清掉（谁的文件多，谁的版本就没了），而不是自己收敛。
pub(crate) const SNAPSHOT_CAP_PER_FILE: usize = 20;
pub(crate) const SNAPSHOT_BYTES_PER_FILE: u64 = 64 * 1024 * 1024;

/// 收敛全部快照目录。
///
/// 逐个目录各自保留最近 `SNAPSHOT_CAP_PER_FILE` 份，互不干涉。
pub fn prune_global() -> Result<usize, String> {
    prune_global_in(&paths::data_dir()?.join(".snapshots"))
}

fn prune_global_in(root: &Path) -> Result<usize, String> {
    if !root.exists() {
        return Ok(0);
    }
    let mut n = 0;
    for entry in std::fs::read_dir(root).map_err(|e| e.to_string())?.flatten() {
        let p = entry.path();
        if !p.is_dir() {
            continue;
        }
        n += prune_dir(&p, SNAPSHOT_CAP_PER_FILE).unwrap_or(0);
    }
    Ok(n)
}

#[derive(serde::Serialize)]
pub struct Snapshot {
    pub id: String,
    pub fingerprint: String,
    pub size: u64,
    pub at: u128,
}

/// 列出某文件的全部快照（新到旧）。
pub fn list_snapshots(path: &Path) -> Result<Vec<Snapshot>, String> {
    let dir = snapshot_dir(path)?;
    if !dir.exists() {
        return Ok(vec![]);
    }
    let mut out = Vec::new();
    for e in std::fs::read_dir(&dir).map_err(|e| e.to_string())? {
        let e = e.map_err(|e| e.to_string())?;
        let name = e.file_name();
        let name = match name.to_str() {
            Some(name) if !is_snapshot_temp_name(name) => name,
            _ => continue,
        };
        let m = match e.metadata() {
            Ok(m) => m,
            Err(_) => continue,
        };
        if !m.is_file() {
            continue;
        }
        let modified = m.modified().unwrap_or(std::time::UNIX_EPOCH);
        // id 形如 `<毫秒>-<指纹>` 或 `<毫秒>-<指纹>-<序号>`
        //（序号是为了同毫秒碰撞时避免覆盖，见 write_with_snapshot_locked）
        let fp = name
            .split('-')
            .nth(1)
            .unwrap_or(name)
            .to_string();
        out.push((
            modified,
            Snapshot {
                id: name.to_owned(),
                fingerprint: fp,
                size: m.len(),
                at: modified.duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.as_millis()).unwrap_or(0),
            },
        ));
    }
    out.sort_by(|a, b| b.0.cmp(&a.0));
    Ok(out.into_iter().map(|(_, v)| v).collect())
}

/// 读一个快照的完整内容。
pub fn read_snapshot(path: &Path, id: &str) -> Result<String, String> {
    if is_snapshot_temp_name(id) {
        return Err("非法快照 id".into());
    }
    // id 是我们自己生成的时间戳-指纹，但仍要挡分隔符。
    if !id
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'_' || b == b'-')
    {
        return Err("非法快照 id".into());
    }
    let p = snapshot_dir(path)?.join(id);
    let file = std::fs::File::open(&p).map_err(|e| format!("读快照失败：{e}"))?;
    let mut bytes = Vec::new();
    file.take(MAX_TEXT_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| format!("读快照失败：{e}"))?;
    if bytes.len() as u64 > MAX_TEXT_BYTES {
        return Err(format!("快照超过 {} MB 上限", MAX_TEXT_BYTES / 1024 / 1024));
    }
    Ok(decode_text_bytes(&bytes))
}

/// 批量哈希表：给前端判断哪些文件变了。
pub fn fingerprints(paths_list: &[String]) -> HashMap<String, String> {
    let mut out = HashMap::new();
    for p in paths_list {
        if let Ok(bytes) = std::fs::read(p) {
            out.insert(p.clone(), fingerprint(&bytes));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn checked_data_write_rejects_stale_and_missing_snapshots() {
        let root = scratch("fingerprint");
        let path = root.join("tags.json");
        write_with_fingerprint(&path, b"first", "").unwrap();
        let first = fingerprint(b"first");
        write_with_fingerprint(&path, b"first", &first).unwrap();
        std::fs::write(&path, b"second").unwrap();
        assert!(write_with_fingerprint(&path, b"stale", &first).is_err());
        assert!(write_with_fingerprint(&path, b"overwrite", "").is_err());
        assert_eq!(std::fs::read(&path).unwrap(), b"second");
        std::fs::remove_dir_all(root).unwrap();
    }

    /// 界面状态文件改写时不留快照；同目录的用户内容文件照常留。
    /// 数据目录之外的同名文件不受豁免。
    #[test]
    fn ui_state_files_in_the_data_dir_keep_no_snapshots() {
        let data = paths::data_dir().unwrap();
        let state = data.join("reading-progress.json");
        let content = data.join("snapshot-policy-probe.json");
        for path in [&state, &content] {
            std::fs::write(path, b"{\"v\":1}").unwrap();
        }
        assert_eq!(write_with_snapshot(&state, b"{\"v\":2}").unwrap(), None, "界面状态文件不该留快照");
        assert_eq!(std::fs::read(&state).unwrap(), b"{\"v\":2}", "内容仍必须写入");
        let saved = write_with_snapshot(&content, b"{\"v\":2}").unwrap().expect("用户内容文件应留快照");
        assert_eq!(std::fs::read(&saved).unwrap(), b"{\"v\":1}");

        let outside = scratch("policy").join("reading-progress.json");
        std::fs::write(&outside, b"mine v1").unwrap();
        let outside_saved = write_with_snapshot(&outside, b"mine v2").unwrap().expect("数据目录之外的同名文件应留快照");
        assert_eq!(std::fs::read(&outside_saved).unwrap(), b"mine v1");

        std::fs::remove_file(&state).unwrap();
        std::fs::remove_file(&content).unwrap();
        std::fs::remove_dir_all(snapshot_dir(&content).unwrap()).unwrap();
        std::fs::remove_dir_all(snapshot_dir(&outside).unwrap()).unwrap();
        std::fs::remove_dir_all(outside.parent().unwrap()).unwrap();
    }

    fn scratch(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "oneomi-store-{tag}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// 🔴 原子写必须写穿符号链接，并保住原文件的权限位。
    ///
    /// 只按字面 rename 的话，链接本身被换成普通文件，用户真正在编辑的
    /// 目标文件一个字都没变 —— 表现为「保存成功但内容没变」。
    #[cfg(unix)]
    #[test]
    fn atomic_write_follows_symlinks_and_keeps_mode() {
        use std::os::unix::fs::PermissionsExt;
        let dir = scratch("symlink");

        let real = dir.join("notes.txt");
        std::fs::write(&real, b"before").unwrap();
        std::fs::set_permissions(&real, std::fs::Permissions::from_mode(0o640)).unwrap();
        let link = dir.join("link.txt");
        std::os::unix::fs::symlink(&real, &link).unwrap();

        atomic_write(&link, b"after").unwrap();

        assert_eq!(std::fs::read_to_string(&real).unwrap(), "after");
        // 链接仍然是链接，没有被替换成普通文件
        assert!(std::fs::symlink_metadata(&link).unwrap().file_type().is_symlink());
        assert_eq!(
            std::fs::metadata(&real).unwrap().permissions().mode() & 0o777,
            0o640,
            "权限位必须沿用原文件"
        );
        // 临时文件不能留在目录里
        let leftovers: Vec<String> = std::fs::read_dir(&dir)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .filter(|n| n.contains(".tmp"))
            .collect();
        assert!(leftovers.is_empty(), "残留临时文件：{leftovers:?}");

        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// 旧版快照目录（只按文件名）里的历史，数据目录内的文件必须能精确迁到新键下；
    /// 数据目录之外的文件不得被迁移。
    #[test]
    fn legacy_snapshots_migrate_only_for_data_dir_files() {
        let data = scratch("migrate");
        let outside = scratch("migrate-outside");
        let inside_file = data.join("sidebar.json");
        let outside_file = outside.join("sidebar.json");
        std::fs::write(&inside_file, b"x").unwrap();
        std::fs::write(&outside_file, b"x").unwrap();
        let legacy = data.join(".snapshots/sidebar.json");
        std::fs::create_dir_all(&legacy).unwrap();
        std::fs::write(legacy.join("1-aaaaaaaa"), b"old").unwrap();

        let outside_dir = data.join(".snapshots").join(snapshot_key(&outside_file).unwrap());
        migrate_legacy_snapshots(&data, &outside_file, &outside_dir);
        assert!(legacy.exists(), "数据目录外的文件不得迁走旧目录");

        let new_dir = data.join(".snapshots").join(snapshot_key(&inside_file).unwrap());
        migrate_legacy_snapshots(&data, &inside_file, &new_dir);
        assert!(!legacy.exists());
        assert!(new_dir.join("1-aaaaaaaa").exists());
        std::fs::remove_dir_all(&data).unwrap();
        std::fs::remove_dir_all(&outside).unwrap();
    }

    #[test]
    fn snapshot_listing_and_prune_ignore_temps_and_preserve_unknown_files() {
        let data = scratch("snapshot-files");
        let path = data.join("tags.json");
        let dir = snapshot_dir(&path).unwrap();
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("1-aaaaaaaa"), b"old").unwrap();
        std::fs::write(dir.join("2-bbbbbbbb"), b"new").unwrap();
        std::fs::write(dir.join(".2-bbbbbbbb-123-456.tmp"), b"partial").unwrap();
        std::fs::write(dir.join("legacy-history"), b"legacy").unwrap();

        let listed = list_snapshots(&path).unwrap();
        let ids: Vec<String> = listed.into_iter().map(|item| item.id).collect();
        assert!(ids.contains(&"1-aaaaaaaa".to_string()));
        assert!(ids.contains(&"2-bbbbbbbb".to_string()));
        assert!(ids.contains(&"legacy-history".to_string()));
        assert!(!ids.iter().any(|id| id.contains(".tmp")));

        prune_dir(&dir, 0).unwrap();
        assert!(!dir.join("1-aaaaaaaa").exists() && !dir.join("2-bbbbbbbb").exists());
        assert!(dir.join(".2-bbbbbbbb-123-456.tmp").exists());
        assert!(dir.join("legacy-history").exists());
        std::fs::remove_dir_all(&data).unwrap();
    }

    /// 🔴 同名文件在不同目录下必须各有各的快照池。
    ///
    /// 只按 basename 划分时，打开 B 会看到 A 的历史版本，恢复会把 A 的
    /// 内容写进 B。
    #[test]
    fn snapshot_key_separates_same_named_files_in_different_dirs() {
        let dir = scratch("keys");
        let a = dir.join("a/notes.md");
        let b = dir.join("b/notes.md");
        let same = dir.join("a/copy.md");
        std::fs::create_dir_all(a.parent().unwrap()).unwrap();
        std::fs::create_dir_all(b.parent().unwrap()).unwrap();
        for p in [&a, &b, &same] {
            std::fs::write(p, b"x").unwrap();
        }

        assert_ne!(snapshot_key(&a).unwrap(), snapshot_key(&b).unwrap());
        // 同目录下的不同文件名仍要区分
        assert_ne!(snapshot_key(&a).unwrap(), snapshot_key(&same).unwrap());
        // 同一文件两次求值必须一致
        assert_eq!(snapshot_key(&a).unwrap(), snapshot_key(&a).unwrap());

        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// 🔴 快照上限必须按文件分别计数。
    ///
    /// 跨文件按 mtime 删的话，改得多的文件会把别人文件的版本整片清掉。
    #[test]
    fn snapshot_cap_is_counted_per_file_not_across_files() {
        let root = scratch("cap");
        let busy = root.join("busy");
        let quiet = root.join("quiet");
        std::fs::create_dir_all(&busy).unwrap();
        std::fs::create_dir_all(&quiet).unwrap();
        // busy 目录里塞满 40 份（远超单文件上限），quiet 里只有 1 份且更旧
        for i in 0..40 {
            std::fs::write(busy.join(format!("{i}-aaaaaaaa")), b"old").unwrap();
        }
        std::fs::write(quiet.join("0-bbbbbbbb"), b"old").unwrap();

        let removed = prune_global_in(&root).unwrap();
        assert_eq!(removed, 40 - SNAPSHOT_CAP_PER_FILE);
        assert_eq!(
            std::fs::read_dir(&quiet).unwrap().count(),
            1,
            "quiet 文件的那一份不该被 busy 的洪水冲掉"
        );
        assert_eq!(
            std::fs::read_dir(&busy).unwrap().count(),
            SNAPSHOT_CAP_PER_FILE
        );

        std::fs::remove_dir_all(&root).unwrap();
    }

    /// 🔴 非 UTF-8 的文件不得在写回路径上被静默转码。
    ///
    /// 一个坏字节就会让整篇中文按 GB18030 解成乱码，乱码随后被写回磁盘，
    /// 用户手上的原文件就此损坏。只读路径仍然宽松，能打开老文件。
    #[test]
    fn strict_decode_refuses_non_utf8_but_reader_stays_lenient() {
        // 一个非法 UTF-8 字节（0xFF）夹在合法 UTF-8 里
        let mut mixed = "中文内容".as_bytes().to_vec();
        mixed.push(0xFF);

        assert!(decode_text_bytes_strict(&mixed).is_err());
        // 合法 UTF-8（含 BOM）照常通过
        assert_eq!(
            decode_text_bytes_strict("中文".as_bytes()).unwrap(),
            "中文"
        );
        assert_eq!(
            decode_text_bytes_strict(b"\xEF\xBB\xBFhi").unwrap(),
            "hi"
        );

        // 只读路径保持宽松：老文件仍要打得开
        let gbk = {
            let (v, _, _) = encoding_rs::GB18030.encode("中文");
            v.to_vec()
        };
        assert!(decode_text_bytes_strict(&gbk).is_err());
        assert_eq!(decode_text_bytes(&gbk), "中文");
    }

    /// 🔴 读原文件失败必须报错，不能当成「没有旧内容」直接覆盖。
    #[test]
    fn write_with_snapshot_refuses_to_overwrite_unreadable_original() {
        let dir = scratch("unreadable");
        let sub = dir.join("dir-not-a-file");
        std::fs::create_dir_all(&sub).unwrap();

        // 对一个目录调用 write：读它会失败（Is a directory）
        let err = write_with_snapshot(&sub, b"new").unwrap_err();
        assert!(err.contains("读原文件失败"), "实际：{err}");

        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn write_with_snapshot_refuses_oversized_original() {
        let dir = scratch("oversized");
        let path = dir.join("big.json");
        std::fs::File::create(&path)
            .unwrap()
            .set_len(MAX_TEXT_BYTES + 1)
            .unwrap();
        let err = write_with_snapshot(&path, b"new").unwrap_err();
        assert!(err.contains("64MB"), "实际：{err}");
        assert_eq!(std::fs::metadata(&path).unwrap().len(), MAX_TEXT_BYTES + 1);
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
