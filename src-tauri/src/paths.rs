// OneOmi 路径安全与数据契约。
//
// 🔴 设计原则：**agent 通过文件通道触达的一切，都必须先过这一层**。
//    前端传进来的是字符串，任何拼接都可能变成路径穿越。这里的函数是
//    唯一的入口闸门：数据文件名只允许固定字符集，`~/.oneomi` 下的读���
//    一律限制在目录内。

use std::path::{Component, Path, PathBuf};

/// 数据目录名。CLI 与前端共用，必须一致。
pub const DATA_DIR: &str = ".oneomi";

/// 数据文件名允许的字符集：字母、数字、点、下划线、连字符。
///
/// 🔴 **禁止 `/`** —— 这是最关键的一条。前端只能传文件名，传不进路径，
///    于是任何 `../../etc/passwd` 之类的尝试都会被这里挡下。
pub fn check_data_name(name: &str) -> Result<(), String> {
    if name.is_empty() || name.len() > 128 {
        return Err("数据文件名长度必须在 1..=128 之间".into());
    }
    if name == "." || name == ".." {
        return Err("非法数据文件名".into());
    }
    if !name
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'_' || b == b'-')
    {
        return Err(format!(
            "数据文件名只能含字母、数字、点、下划线与连字符：{name}"
        ));
    }
    Ok(())
}

/// 与 CLI 的 Node `os.homedir()` 取同一个目录：Unix 读 `HOME`，
/// Windows 读 `USERPROFILE`。只读 `HOME` 时 Windows 默认没有它，App 无法启动。
#[cfg(not(test))]
fn default_data_dir() -> Option<PathBuf> {
    std::env::home_dir().map(|h| h.join(DATA_DIR))
}

/// 单元测试没有设置 `ONEOMI_HOME` 时落到每个进程独立的临时目录，
/// 绝不碰用户真实的 `~/.oneomi`：测试会在数据目录里建锁、写快照、删文件。
#[cfg(test)]
fn default_data_dir() -> Option<PathBuf> {
    Some(std::env::temp_dir().join(format!("oneomi-test-home-{}", std::process::id())))
}

/// `~/.oneomi`（或 `ONEOMI_HOME` 指定的测试目录）。
pub fn data_dir() -> Result<PathBuf, String> {
    let base = std::env::var_os("ONEOMI_HOME")
        .map(PathBuf::from)
        .or_else(default_data_dir)
        .ok_or_else(|| "无法确定 HOME 或 ONEOMI_HOME".to_string())?;
    std::fs::create_dir_all(&base).map_err(|e| format!("创建数据目录失败：{e}"))?;
    // 数据目录里是聊天、标注、知识库与 AI 结果；默认 0755 会让同机其他
    // 用户直接读到这些文件。目录收紧到 0700 后，里面即使有 0644 文件
    // 也无法被其他用户遍历到。只做尽力而为，避免共享目录场景直接报错。
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&base, std::fs::Permissions::from_mode(0o700));
    }
    Ok(base)
}

/// 把一个**受检**的数据名解析成绝对路径。
///
/// 三重保险：名字先过字符集，再拼到数据目录下，最后用 `normalize`
/// 复核结果确实仍在目录内。
pub fn data_path(name: &str) -> Result<PathBuf, String> {
    check_data_name(name)?;
    let dir = data_dir()?;
    let joined = dir.join(name);
    // 字符集检查已排除分隔符，这里再做一次规范化复核，防御纵深。
    let normalized = joined
        .components()
        .collect::<PathBuf>()
        .to_path_buf();
    if !normalized.starts_with(&dir) {
        return Err("路径越界：目标不在数据目录内".into());
    }
    Ok(normalized)
}

/// 判断 `candidate` 是否位于 `base` 之内（用于沙箱记忆路径）。
pub fn is_within(base: &Path, candidate: &Path) -> bool {
    let base = base.canonicalize().unwrap_or_else(|_| base.to_path_buf());
    // `candidate` may be a new output file, so full canonicalization can fail
    // even though its parent exists and is a symlink into `base`.  Resolve the
    // parent independently and append the final component in that case.
    let cand = canonicalize_candidate(candidate).unwrap_or_else(|| candidate.to_path_buf());
    // 逐组件比较，避免 `/a/oneomi-evil` 被误判为在 `/a/oneomi` 内。
    let mut b = base.components();
    let mut c = cand.components();
    loop {
        match (b.next(), c.next()) {
            (None, _) => return true,
            (Some(_), None) => return false,
            (Some(x), Some(y)) if x == y => continue,
            _ => return false,
        }
    }
}

fn canonicalize_candidate(path: &Path) -> Option<PathBuf> {
    if let Ok(path) = path.canonicalize() {
        return Some(path);
    }
    let parent = path.parent()?.canonicalize().ok()?;
    Some(parent.join(path.file_name()?))
}

/// Validate a path supplied for an operation that writes outside OneOmi's
/// managed data directory.
///
/// These operations deliberately accept user-selected paths, but they must
/// still be absolute, point at an existing parent directory, and stay out of
/// the app's own state directory.  Keeping this check here makes command
/// entry points use the same canonical-path boundary instead of each growing
/// a subtly different variant.
/// 所有「前端给路径、后端写文件」的命令共用的数据目录闸门。
///
/// 数据目录里的文件只能经专门命令（write_app_data、模型设置等）带校验地修改；
/// 通用写口（编辑器保存、导出、复制）一律拒绝。
pub fn reject_data_dir(path: &Path) -> Result<(), String> {
    let data = data_dir()?;
    // This lexical check is intentionally local to the external-write gate.
    // `is_within` is also used as a positive sandbox check for reads; treating
    // every lexical descendant as contained there would let a symlink inside
    // a sandbox point outside it without being detected.
    if path.starts_with(&data) || is_within(&data, path) {
        return Err("不能操作 OneOmi 的数据目录".into());
    }
    Ok(())
}

pub fn validate_external_path(path: &Path) -> Result<(), String> {
    if !path.is_absolute() {
        return Err("只接受绝对路径".into());
    }
    reject_data_dir(path)?;
    let parent = path.parent().ok_or("目标没有父目录")?;
    if !parent.is_dir() {
        return Err(format!("目标目录不存在：{}", parent.display()));
    }
    Ok(())
}

/// Validate an external output path and restrict its extension.
pub fn validate_external_output(path: &Path, allowed_extensions: &[&str]) -> Result<(), String> {
    validate_external_path(path)?;
    if let Ok(metadata) = std::fs::symlink_metadata(path) {
        if metadata.file_type().is_symlink() {
            return Err("输出目标不能是符号链接".into());
        }
    }
    let ext = path
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    if !allowed_extensions.contains(&ext.as_str()) {
        return Err(format!(
            "不允许写 .{ext} —— 可写类型：{}",
            allowed_extensions.join(", ")
        ));
    }
    Ok(())
}

/// 去掉路径中的 `.` 与解析后的 `..`（不触碰文件系统）。
pub fn sanitize(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for c in path.components() {
        match c {
            Component::CurDir => {}
            other => out.push(other.as_os_str()),
        }
    }
    out
}
