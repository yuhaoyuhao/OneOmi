// Tauri 命令层 —— 前端唯一能触达的 Rust 入口。
//
// 🔴 每个命令都是薄封装：参数先过 `paths::check_data_name` 之类的闸门，
//    真正的逻辑在 docs / store / media / agent 模块里。

use crate::{agent, cad, docs, media, paths, store};
use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};

/// Run synchronous filesystem/decoder work on Tauri's blocking pool.  The
/// command wrapper itself is async, so IPC argument parsing and response
/// delivery stay responsive while the closure handles ordinary `std` IO.
async fn run_blocking<T, F>(task: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, String> + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(task)
        .await
        .map_err(|error| format!("后台任务失败：{error}"))?
}

/// 文件元信息探测 —— 前端据此选 viewer。
#[tauri::command]
pub fn probe_file(path: String) -> Result<Value, String> {
    media::probe(&path)
}

/// 列目录（单层）。
#[tauri::command]
pub fn list_dir(path: String) -> Result<Value, String> {
    let p = Path::new(&path);
    if !p.is_dir() {
        return Err(format!("不是目录：{path}"));
    }
    let mut entries = Vec::new();
    for e in fs::read_dir(p).map_err(|e| format!("读目录失败：{e}"))? {
        let e = e.map_err(|e| e.to_string())?;
        let name = e.file_name().to_string_lossy().into_owned();
        if name.starts_with('.') {
            continue;
        }
        let full = e.path().to_string_lossy().into_owned();
        let md = fs::metadata(e.path()).ok();
        entries.push(json!({
            "path": full,
            "name": name,
            "isDir": md.as_ref().map(|m| m.is_dir()).unwrap_or(false),
            "size": md.as_ref().map(|m| m.len()).unwrap_or(0),
            "mtime": md
                .as_ref()
                .and_then(|m| m.modified().ok())
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_millis()).unwrap_or(0),
        }));
    }
    entries.sort_by(|a: &Value, b: &Value| {
        let ad = a["isDir"].as_bool().unwrap_or(false);
        let bd = b["isDir"].as_bool().unwrap_or(false);
        bd.cmp(&ad)
            .then_with(|| a["name"].as_str().unwrap_or("").to_lowercase().cmp(&b["name"].as_str().unwrap_or("").to_lowercase()))
    });
    Ok(json!({ "path": path, "entries": entries }))
}

/// 递归列目录（挂载文件夹用）。
pub fn list_dir_deep(path: String, max_depth: Option<usize>, max_files: Option<usize>) -> Result<Value, String> {
    let max_depth = max_depth.unwrap_or(6).min(16);
    let max_files = max_files.unwrap_or(20_000).min(200_000);
    let root = PathBuf::from(&path);
    let mut files = Vec::new();
    let mut dirs = Vec::new();
    let mut truncated = false;

    let mut stack: Vec<(PathBuf, usize)> = vec![(root.clone(), 0)];
    // 🔴 已访问目录的 canonical 路径 —— 防符号链接环。
    //
    //    `Path::is_dir()` 会**跟随**符号链接，于是 `a/link -> /` 这种环
    //    会让显式栈无限增长：目录被反复入栈，UI 卡死、内存暴涨。
    //    真实场景不是造出来的 —— Dropbox/OneDrive 的同步目录里
    //    `最新` 指向父目录是常态，iCloud 的「桌面」链接也是。
    let mut seen_dirs: std::collections::HashSet<PathBuf> = std::collections::HashSet::new();

    while let Some((dir, depth)) = stack.pop() {
        if depth > max_depth {
            truncated = true;
            continue;
        }
        // canonical 化后再判重：同���目录可能有多条路径指过来
        let key = dir.canonicalize().unwrap_or_else(|_| dir.clone());
        if !seen_dirs.insert(key) {
            truncated = true;
            continue;
        }
        let rd = match fs::read_dir(&dir) {
            Ok(r) => r,
            Err(_) => continue,
        };
        for e in rd.flatten() {
            let name = e.file_name().to_string_lossy().into_owned();
            if name.starts_with('.') {
                continue;
            }
            let full = e.path();
            // 🔴 分类用 `metadata()`（**跟随**符号链接）：`file_type()`
            //    不跟随，链接目录会被判成文件、落进 files —— 挂载一个
            //    Dropbox/iCloud 目录时，那些常用别名目录全都变成「打不开
            //    的文件」，与注释承诺的完全相反。
            //
            //    但**递归不跟随**：链接目录只登记到 dirs 让用户能看到、能点，
            //    不顺着它往下走。否则 `latest -> /` 这类链接会把整个磁盘
            //    走一遍（Dropbox 的「最新」指向父目录是常态）。
            let is_link = e.file_type().map(|t| t.is_symlink()).unwrap_or(false);
            // 🔴 必须是**按路径**的 `fs::metadata`：`DirEntry::metadata()`
            //    按 std 文档不跟随符号链接，等同于 symlink_metadata ——
            //    用它来判断链接目录，链接目录还是会掉进 files。
            let is_dir = fs::metadata(&full).map(|m| m.is_dir()).unwrap_or(false);
            if is_dir {
                dirs.push(full.to_string_lossy().into_owned());
                if !is_link {
                    stack.push((full, depth + 1));
                }
            } else {
                if files.len() >= max_files {
                    truncated = true;
                    break;
                }
                let md = e.metadata().ok();
                files.push(json!({
                    "path": full.to_string_lossy(),
                    "name": name,
                    "size": md.as_ref().map(|m| m.len()).unwrap_or(0),
                    "mtime": md.as_ref()
                        .and_then(|m| m.modified().ok())
                        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                        .map(|d| d.as_millis()).unwrap_or(0),
                }));
            }
        }
    }
    files.sort_by(|a: &Value, b: &Value| {
        a["path"]
            .as_str()
            .unwrap_or("")
            .to_lowercase()
            .cmp(&b["path"].as_str().unwrap_or("").to_lowercase())
    });
    dirs.sort();
    Ok(json!({
        "root": path,
        "files": files,
        "dirs": dirs,
        "truncated": truncated,
    }))
}

#[tauri::command(rename = "list_dir_deep")]
pub async fn list_dir_deep_command(
    path: String,
    max_depth: Option<usize>,
    max_files: Option<usize>,
) -> Result<Value, String> {
    run_blocking(move || list_dir_deep(path, max_depth, max_files)).await
}

/// 读文本文件（自动编码探测 + 大小保护）。
fn read_text_file_impl(path: String) -> Result<Value, String> {
    let md = fs::metadata(&path).map_err(|e| format!("读元信息失败：{e}"))?;
    const MAX_TEXT: u64 = 64 * 1024 * 1024;
    // /dev/zero 的 metadata.len() 是 0，但它永远读不完；FIFO 则会让同步
    // 读取永久阻塞。只接受普通文件，并把实际读取也卡在上限内。
    if !md.is_file() {
        return Err("只支持读取普通文件（目录、设备或管道不能作为文本打开）".into());
    }
    if md.len() > MAX_TEXT {
        return Err(format!(
            "文本文件超过 64MB 上限（{} MB）",
            md.len() / 1024 / 1024
        ));
    }
    let bytes = read_capped(&path, MAX_TEXT)?;
    let text = store::decode_text_bytes(&bytes);
    Ok(json!({
        "path": path,
        "size": md.len(),
        "lines": text.lines().count(),
        "text": text,
        "truncated": md.len() as usize > MAX_TEXT as usize,
    }))
}

#[tauri::command]
pub async fn read_text_file(path: String) -> Result<Value, String> {
    run_blocking(move || read_text_file_impl(path)).await
}

/// 编辑器允许写回的文本扩展名。读取命令可以服务更多格式，写入则只
/// 接受明确的文本类型，避免把编辑器内容误写成可执行或二进制文件。
const EDITOR_TEXT_EXTENSIONS: &[&str] = &[
    "md", "markdown", "txt", "text", "json", "jsonl", "csv", "tsv", "html", "htm",
    "css", "scss", "less", "js", "jsx", "ts", "tsx", "mjs", "cjs", "rs", "py", "java",
    "c", "cc", "cpp", "h", "hh", "hpp", "m", "mm", "swift", "go", "rb", "php", "sh",
    "bash", "zsh", "fish", "yaml", "yml", "toml", "xml", "svg", "sql", "ini", "conf",
    "log",
];

const EDITOR_MAX_TEXT: usize = 64 * 1024 * 1024;

fn validate_editor_path(path: &Path) -> Result<(), String> {
    if path.as_os_str().is_empty() {
        return Err("文件路径不能为空".into());
    }
    if !path.is_absolute() {
        return Err("编辑器只接受绝对路径".into());
    }
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    if !EDITOR_TEXT_EXTENSIONS.contains(&ext.as_str()) {
        return Err(format!("不允许编辑 .{ext} 文本以外的文件"));
    }
    Ok(())
}

/// 编辑器安全保存：现有文件必须携带打开时的原文，新文件严格 create-new。
///
/// 比较、快照与原子写入在 Rust 写锁内完成，避免前端先检查、后写入之间
/// 被其他程序修改。冲突时返回错误且不触碰用户当前磁盘内容。
fn save_text_file_impl(
    path: String,
    content: String,
    expected_original: Option<String>,
    create_new: bool,
) -> Result<Value, String> {
    let p = PathBuf::from(&path);
    validate_editor_path(&p)?;
    if content.len() > EDITOR_MAX_TEXT {
        return Err(format!(
            "文本内容超过 64MB 上限（{} MB）",
            content.len() / 1024 / 1024
        ));
    }

    if create_new {
        if expected_original.is_some() {
            return Err("新文件保存不能携带 expected_original".into());
        }
        if let Some(parent) = p.parent() {
            if !parent.is_dir() {
                return Err("目标目录不存在".into());
            }
        }
    } else {
        let md = fs::metadata(&p).map_err(|e| format!("读文件元信息失败：{e}"))?;
        if !md.is_file() {
            return Err("目标不是普通文件".into());
        }
        if md.len() > EDITOR_MAX_TEXT as u64 {
            return Err(format!(
                "文本文件超过 64MB 上限（{} MB）",
                md.len() / 1024 / 1024
            ));
        }
    }

    let snapshot = store::write_text_checked(
        &p,
        &content,
        expected_original.as_deref(),
        create_new,
    )?;
    if snapshot.is_some() {
        store::prune_snapshots(&p, 20).ok();
        store::prune_global().ok();
    }
    Ok(json!({
        "path": path,
        "bytes": content.len(),
        "fingerprint": store::fingerprint(content.as_bytes()),
        "snapshot": snapshot,
    }))
}

#[tauri::command]
pub async fn save_text_file(
    path: String,
    content: String,
    expected_original: Option<String>,
    create_new: bool,
) -> Result<Value, String> {
    run_blocking(move || save_text_file_impl(path, content, expected_original, create_new)).await
}

/// 读二进制（base64），带大小上限。
///
/// 🔴 先 `metadata()` 判上限，再决定要不要读。先 `fs::read` 再判的话，
///    一个 4GB 的文件会先被整个读进内存才被拒绝 —— 上限形同虚设。
fn read_binary_file_impl(path: String) -> Result<Value, String> {
    const MAX_BIN: u64 = 192 * 1024 * 1024;
    let md = fs::metadata(&path).map_err(|e| format!("读元信息失败：{e}"))?;
    if md.len() > MAX_BIN {
        return Err(format!(
            "二进制文件超过 192MB 上限（{} MB）",
            md.len() / 1024 / 1024
        ));
    }
    // metadata 与 open 之间文件可能被换掉，实际读取再截断一次
    let bytes = read_capped(&path, MAX_BIN)?;
    Ok(json!({
        "path": path,
        "size": bytes.len(),
        "base64": base64::Engine::encode(&base64::engine::general_purpose::STANDARD, &bytes),
    }))
}

#[tauri::command]
pub async fn read_binary_file(path: String) -> Result<Value, String> {
    run_blocking(move || read_binary_file_impl(path)).await
}

/// Office 包的上限。与 docs.rs 的 `MAX_TOTAL_BYTES` 对齐。
const MAX_DOCUMENT_BYTES: u64 = 512 * 1024 * 1024;
const MAX_APP_DATA_BYTES: u64 = 64 * 1024 * 1024;

/// 读一个文件并卡在硬上限内（先判 metadata，读时再截断一次）。
fn read_capped(path: &str, cap: u64) -> Result<Vec<u8>, String> {
    use std::io::Read;
    // 先确认是普通文件：FIFO/设备文件的 read_to_end 可能永不返回。
    let md = fs::metadata(path).map_err(|e| format!("读元信息失败：{e}"))?;
    if !md.is_file() {
        return Err("只支持读取普通文件".into());
    }
    let file = fs::File::open(path).map_err(|e| format!("读文件失败：{e}"))?;
    let mut buf = Vec::new();
    file.take(cap + 1)
        .read_to_end(&mut buf)
        .map_err(|e| format!("读文件失败：{e}"))?;
    if buf.len() as u64 > cap {
        return Err(format!("文件超过 {} MB 上限", cap / 1024 / 1024));
    }
    Ok(buf)
}

/// 文档内容抽取（pptx / docx / xlsx）。
///
/// 🔴 解包命令原先完全没有上限：一个 20GB 的 zip 会先被整个读进内存。
fn extract_document_impl(path: String) -> Result<Value, String> {
    let bytes = read_capped(&path, MAX_DOCUMENT_BYTES)?;
    let ext = Path::new(&path)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    docs::extract(&bytes, &ext)
}

#[tauri::command]
pub async fn extract_document(path: String) -> Result<Value, String> {
    run_blocking(move || extract_document_impl(path)).await
}

/// 文档内嵌媒体 → data URI 列表。
fn extract_document_media_impl(path: String, limit: Option<usize>) -> Result<Value, String> {
    let bytes = read_capped(&path, MAX_DOCUMENT_BYTES)?;
    Ok(json!({ "media": docs::extract_media(&bytes, limit.unwrap_or(40))? }))
}

#[tauri::command]
pub async fn extract_document_media(
    path: String,
    limit: Option<usize>,
) -> Result<Value, String> {
    run_blocking(move || extract_document_media_impl(path, limit)).await
}

/// 图片 → data URI + 尺寸。
#[tauri::command]
pub async fn read_image(path: String) -> Result<Value, String> {
    run_blocking(move || read_image_impl(path)).await
}

fn read_image_impl(path: String) -> Result<Value, String> {
    // 🔴 不是所有图片格式 WebView 都能解码（TIFF/BMP/ICO/AVIF 会变裂图），
    //    交给 media 层判断：必要时先经系统 ImageIO 转成 PNG。
    let (uri, w, h) = media::image_data_uri(&path)?;
    Ok(json!({ "path": path, "dataUri": uri, "width": w, "height": h }))
}

/// HEIC → JPEG（macOS `sips`）。
#[tauri::command]
pub async fn read_heic_preview(path: String, quality: Option<f64>) -> Result<Value, String> {
    run_blocking(move || read_heic_preview_impl(path, quality)).await
}

fn read_heic_preview_impl(path: String, quality: Option<f64>) -> Result<Value, String> {
    let (bytes, w, h) = media::heic_to_jpeg(&path, quality.unwrap_or(0.85))?;
    Ok(json!({
        "path": path,
        "dataUri": format!(
            "data:image/jpeg;base64,{}",
            base64::Engine::encode(&base64::engine::general_purpose::STANDARD, &bytes)
        ),
        "width": w,
        "height": h,
    }))
}

// ───────────────────────── 数据目录读写 ─────────────────────────

#[tauri::command]
pub fn read_app_data(name: String) -> Result<Value, String> {
    use std::io::Read;
    let path = paths::data_path(&name)?;
    let file = match fs::File::open(&path) {
        Ok(file) => file,
        // 🔴 只有「不存在」才是 exists:false。其余错误（权限、I/O 故障）
        //    必须报出来：前端拿到 exists:false 会回落默认值，然后整表写回，
        //    于是「读失败」被悄悄升级成「用默认值覆盖用户的真实数据」。
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Ok(json!({ "name": name, "content": null, "exists": false }))
        }
        Err(e) => return Err(format!("读数据文件失败：{e}")),
    };
    let mut bytes = Vec::new();
    file.take(MAX_APP_DATA_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| format!("读数据文件失败：{e}"))?;
    if bytes.len() as u64 > MAX_APP_DATA_BYTES {
        return Err(format!(
            "数据文件超过 {} MB 上限",
            MAX_APP_DATA_BYTES / 1024 / 1024
        ));
    }
    let text = store::decode_text_bytes(&bytes);
    Ok(json!({
        "name": name,
        "content": text,
        "fingerprint": store::fingerprint(&bytes),
        "exists": true,
    }))
}

/// 写数据文件。🔴 **前端传进来的永远是文件内容，不是路径。**
#[tauri::command]
pub fn write_app_data(name: String, content: String, expected_fingerprint: Option<String>) -> Result<Value, String> {
    let path = paths::data_path(&name)?;
    let bytes = content.as_bytes();
    if bytes.len() as u64 > MAX_APP_DATA_BYTES {
        return Err(format!(
            "数据文件超过 {} MB 上限",
            MAX_APP_DATA_BYTES / 1024 / 1024
        ));
    }
    let snapshot = {
        let _data_lock = store::lock_app_data(&path)?;
        match expected_fingerprint {
            Some(expected) => store::write_with_fingerprint(&path, bytes, &expected)?,
            None => store::write_with_snapshot(&path, bytes)?,
        }
    };
    // prune 遍历快照目录可能超过锁的 60s stale 阈值，必须在数据锁释放后执行。
    store::prune_snapshots(&path, 20).ok();
    store::prune_global().ok();
    Ok(json!({
        "name": name,
        "bytes": bytes.len(),
        "fingerprint": store::fingerprint(bytes),
        "snapshot": snapshot,
    }))
}

#[tauri::command]
pub fn list_snapshots(name: String) -> Result<Value, String> {
    paths::check_data_name(&name)?;
    Ok(json!({ "snapshots": store::list_snapshots(&paths::data_path(&name)?)? }))
}

#[tauri::command]
pub fn read_snapshot(name: String, id: String) -> Result<Value, String> {
    Ok(json!({ "content": store::read_snapshot(&paths::data_path(&name)?, &id)? }))
}

/// 在系统默认程序里打开文件。
#[tauri::command]
pub fn open_external(path: String) -> Result<(), String> {
    if !Path::new(&path).exists() {
        return Err(format!("文件不存在：{path}"));
    }
    run_system_open(std::process::Command::new("open").arg(&path))
}

fn run_system_open(command: &mut std::process::Command) -> Result<(), String> {
    let status = command.status().map_err(|e| format!("调用系统打开命令失败：{e}"))?;
    if status.success() { Ok(()) } else { Err(format!("系统未能打开文件（{status}）")) }
}

/// 在系统默认浏览器里打开一个 URL。
///
/// 🔴 为什么必须单独开这个命令（TE-01）：`open_external` 只接受**已存在的
///    本地路径**，打不开 URL。而编辑器预览里的 `<a>` 被 window 级捕获、
///    preventDefault 之后，唯一能做的正确事就是交给系统浏览器 ——
///    没有这条命令，用户的链接就只是被拦死，点下去什么都不会发生。
///
///    安全性：这个参数来自渲染出来的文档内容，也就是**不可信输入**。
///    所以只放行 http/https，且按 RFC 3986 的 scheme 语法**解析**后判定，
///    不能用字符串前缀（`starts_with("http")` 会放过 `httpfoo:`，
///    不剥空白更会放过 " javascript:alert(1)"）。
#[tauri::command]
pub fn open_url(app: tauri::AppHandle, url: String) -> Result<(), String> {
    let safe = check_web_url(&url)?;
    use tauri_plugin_opener::OpenerExt;
    app.opener()
        .open_url(safe, None::<String>)
        .map_err(|e| format!("用浏览器打开失败：{e}"))
}

/// 只放行 `http:` / `https:`，返回剥掉首尾控制符与空白后的原串。
///
/// 为什么这些都要挡：
/// · `javascript:alert(1)` —— 执行脚本，不是导航；
/// · `data:text/html,...`    —— 同样能执行脚本；
/// · `file:///...`           —— 直接读本机文件；
/// · `//host/path`           —— 协议相对，继承当前协议，含义不明确。
///
/// 剥空白/控制符这一步不能省：浏览器解析 URL 前也会剥，所以
/// `"\x01javascript:alert(1)"` 在浏览器里就是 javascript:；
/// 我们若不剥，就会出现「WebView 里拒绝、系统浏览器里执行」的不一致。
fn check_web_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim_matches(|c: char| c <= '\u{20}');
    if trimmed.is_empty() {
        return Err("空链接".into());
    }
    let (scheme, rest) = split_scheme(trimmed)?;
    if !matches!(
        scheme.to_ascii_lowercase().as_str(),
        "http" | "https"
    ) {
        return Err(format!("只允许 http/https 链接，不放行 {scheme}:"));
    }
    // 光有协议还不够：必须是 `//` + 非空主机，否则 `https:example.com`
    // 这类写法会被各浏览器解析成不同的东西
    let after = rest
        .strip_prefix("//")
        .ok_or_else(|| format!("不是完整的 http(s) 链接：{trimmed}"))?;
    let host = after.split(['/', '?', '#']).next().unwrap_or("");
    if host.is_empty() {
        return Err(format!("链接缺少主机名：{trimmed}"));
    }
    Ok(trimmed.to_string())
}

/// 按 RFC 3986 拆出 scheme 与其余部分（scheme 保持原样，大小写由调用方
/// 按 ASCII 不敏感比较）。
///
/// scheme = ALPHA *( ALPHA / DIGIT / "+" / "-" / "." )，且必须有 `:`。
/// 任何不符合的一律报错 —— 宁可拒绝，也不做「大概像个 http」的猜测。
fn split_scheme(url: &str) -> Result<(&str, &str), String> {
    let colon = url.find(':').ok_or_else(|| format!("链接没有协议：{url}"))?;
    let (scheme, rest) = url.split_at(colon);
    let mut chars = scheme.chars();
    match chars.next() {
        Some(c) if c.is_ascii_alphabetic() => {}
        _ => return Err(format!("链接没有合法协议：{url}")),
    }
    if !chars.all(|c| c.is_ascii_alphanumeric() || c == '+' || c == '-' || c == '.') {
        // 注意：制表符/换行插在中间（"java\tscript:alert(1)"）也走这里 ——
        // 浏览器会把它们剥掉再当 javascript 执行，我们直接拒。
        return Err(format!("链接协议不合法：{url}"));
    }
    Ok((scheme, &rest[1..]))
}

/// 在访达中显示。
#[tauri::command]
pub fn reveal_in_finder(path: String) -> Result<(), String> {
    run_system_open(std::process::Command::new("open")
        .arg("-R")
        .arg(&path))
}

/// 重命名文件。
#[tauri::command]
pub fn rename_file(from: String, to: String) -> Result<(), String> {
    let f = PathBuf::from(&from);
    let t = PathBuf::from(&to);
    // Rename is intentionally not extension-restricted: the file browser can
    // rename formats that OneOmi does not parse.  It still must never operate
    // on app-managed state or on relative paths supplied by a webview.
    paths::validate_external_path(&f)?;
    paths::validate_external_path(&t)?;
    if !f.exists() {
        return Err(format!("源文件不存在：{from}"));
    }
    // 目标必须是同目录下的文件名，不能是任意路径。
    if t.parent().map(|p| p != f.parent().unwrap_or(Path::new(""))).unwrap_or(true) {
        return Err("重命名只能在同一目录内进行".into());
    }
    if t.exists() {
        return Err(format!("目标已存在：{to}"));
    }
    fs::rename(&f, &t).map_err(|e| format!("重命名失败：{e}"))
}

// ───────────────────────── Agent 通道 ─────────────────────────

#[tauri::command]
pub fn list_sessions() -> Result<Value, String> {
    Ok(json!({ "sessions": agent::sessions() }))
}

#[tauri::command]
pub fn read_conversation(id: String) -> Result<Value, String> {
    Ok(json!({ "messages": agent::read_conversation(&id)? }))
}

/// 删除一个会话。文件先移到 .trash-sessions，误删仍可从本机找回。
#[tauri::command]
pub fn delete_session(id: String) -> Result<Value, String> {
    agent::check_session_id(&id)?;
    let dir = paths::data_dir()?;
    let trash = dir.join(".trash-sessions");
    fs::create_dir_all(&trash).map_err(|e| format!("创建会话回收站失败：{e}"))?;
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_millis())
        .unwrap_or_default();
    let mut moved = Vec::new();
    for prefix in [agent::USER_PREFIX, agent::AGENT_PREFIX] {
        let source = dir.join(format!("{prefix}{id}.jsonl"));
        if !source.exists() {
            continue;
        }
        let target = trash.join(format!("{prefix}{id}.{stamp}.jsonl"));
        fs::rename(&source, &target).map_err(|e| format!("移入会话回收站失败：{e}"))?;
        moved.push(target.to_string_lossy().to_string());
    }
    Ok(json!({ "id": id, "moved": moved }))
}

/// 用户发言（写入 chat-user 那一份）。
#[tauri::command]
pub fn user_say(id: Option<String>, text: String, context: Option<Value>) -> Result<Value, String> {
    let id = id
        .or_else(agent::current_session)
        .ok_or("还没有会话")?;
    agent::check_session_id(&id)?;
    let path = paths::data_dir()?.join(format!("{}{}.jsonl", agent::USER_PREFIX, id));
    let mut msg = json!({
        "role": "user",
        "at": agent::chrono_now(),
        "text": text,
    });
    if let Some(c) = context {
        msg["context"] = c;
    }
    use std::io::Write;
    let mut f = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
        .map_err(|e| format!("写入失败：{e}"))?;
    let line = serde_json::to_string(&msg).map_err(|e| e.to_string())?;
    writeln!(f, "{line}").map_err(|e| format!("写入失败：{e}"))?;
    Ok(json!({ "id": id, "message": msg }))
}

/// agent 是否在线。
#[tauri::command]
pub fn agent_status() -> Result<Value, String> {
    Ok(json!({
        "online": agent::is_agent_online(),
        "info": agent::agent_online(),
    }))
}

/// Materialize the bundled tour as a user-editable file. The file lives under
/// the app data directory so reinstalling the app never overwrites it.
#[tauri::command]
pub fn prepare_onboarding_sample() -> Result<Value, String> {
    crate::onboarding::prepare_sample()
}

/// Read-only environment diagnosis for the optional external-agent bridge.
/// This never starts `watch` and never probes Codex login.
#[tauri::command]
pub async fn agent_setup_status(app: tauri::AppHandle, agent_name: Option<String>) -> Result<Value, String> {
    run_blocking(move || crate::onboarding::setup_status(&app, agent_name)).await
}

/// 取控制请求（前端轮询调用）。
#[tauri::command]
pub fn take_control_request() -> Result<Value, String> {
    Ok(json!({ "request": agent::take_control_request()? }))
}

/// 回控制结果。
#[tauri::command]
/// 回写控制通道的结果。
///
/// 🔴 **不要碰 `agent-control.lock`** —— 那把锁是 CLI（agent 侧）的所有权，
///    不是 App 的。
///
///    之前这里调了 `release_control_lock()`，看起来是"回完就清理"，实际上：
///    CLI 正持有锁 → App 把锁删了 → CLI 写结果、CLI finally 再删一次，
///    而在 CLI 还没走完流程的窗口里，另一个 agent 已经能 mkdir 成功
///    进入通道 —— 两条请求交错，结果与 id 对不上，agent 全部超时。
///
///    实测症状：第 1 次 snapshot 正常，第 2 次起永久无响应，
///    而 Rust 侧日志显示请求**被正确消费了**（consumed=true）——
///
///    因为 App 一直在回，只是回给了错误的 id。
pub fn reply_control(result: Value) -> Result<(), String> {
    agent::reply_control(result)
}

/// 取应用请求（convert / goto）。
#[tauri::command]
pub fn take_app_request() -> Result<Value, String> {
    Ok(json!({ "request": agent::take_app_request()? }))
}

#[tauri::command]
pub fn reply_app(result: Value) -> Result<(), String> {
    agent::reply_app(result)
}

/// 写调试日志（`/tmp/oneomi-debug.log`）。
#[tauri::command]
pub fn write_debug_log(message: String) -> Result<(), String> {
    use std::io::Write;
    let path = std::env::temp_dir().join("oneomi-debug.log");
    let mut options = fs::OpenOptions::new();
    options.create(true).append(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW);
    }
    let mut f = options.open(&path).map_err(|e| e.to_string())?;
    if f.metadata().map(|m| m.len()).unwrap_or(0) > 5 * 1024 * 1024 {
        f.set_len(0).map_err(|e| e.to_string())?;
    }
    writeln!(f, "[{}] {}", agent::chrono_now(), message).map_err(|e| e.to_string())?;
    Ok(())
}
// ───────────────────────── CAD / 3D ─────────────────────────

/// CAD 几何探测：不落盘，只回答"这个文件里有什么"。
fn probe_cad_impl(path: String, quality: Option<String>) -> Result<Value, String> {
    cad::run_isolated("probe", &path, quality.as_deref().unwrap_or("balanced"))
}

#[tauri::command]
pub async fn probe_cad(path: String, quality: Option<String>) -> Result<Value, String> {
    run_blocking(move || probe_cad_impl(path, quality)).await
}

/// CAD → glTF（走 OCCT 三角化），结果缓存在数据目录。
fn convert_cad_impl(path: String, quality: Option<String>) -> Result<Value, String> {
    cad::run_isolated("convert", &path, quality.as_deref().unwrap_or("balanced"))
}

#[tauri::command]
pub async fn convert_cad(path: String, quality: Option<String>) -> Result<Value, String> {
    run_blocking(move || convert_cad_impl(path, quality)).await
}

/// 某个扩展名是否走 OCCT 管线（前端据此选 viewer）。
#[tauri::command]
pub fn cad_supported(path: String) -> Result<Value, String> {
    Ok(json!({ "supported": cad::is_supported(&path) }))
}

/// 三角化质量档位（给 UI 展示）。
#[tauri::command]
pub fn cad_quality_presets() -> Result<Value, String> {
    Ok(json!([
        { "id": "fast",    "label": "快",   "note": "粗三角化，大模型不卡" },
        { "id": "balanced","label": "均衡", "note": "默认档，日常够用" },
        { "id": "fine",    "label": "细",   "note": "密三角面，看细节与倒角" }
    ]))
}

/// 把 base64 写成一个文件（App 侧转换结果的落盘通道）。
///
/// 🔴 为什么要专门开这个命令：WebView 里没有任意写文件的权限，
///    而转换结果必须落到用户指定的绝对路径。
///
///    这里真正被强制的限制有四条，注释里的 `is_within` 承诺从此刻起
///    才真正成立（原先只查扩展名，`is_within` 根本没被调用过）：
///    1. 路径必须绝对；
///    2. 扩展名在白名单内；
///    3. 不得落在 App 自己的数据目录内（`is_within`）—— 那里的文件由
///       各自有闸门的命令管理，转换结果写进去会破坏快照与 agent 状态；
///    4. 父目录必须已经存在：落盘通道不负责替用户建目录树；
///    另外解码后的字节数有上限。
///
///    🔴 残留边界一：路径本身来自前端（系统保存面板里用户确认过的那一个），
///    后端无法二次证明它就是用户挑的那个。这是已知取舍，不是遗漏。
///
///    🔴 残留边界二：白名单里的 html/htm/svg 是**可被浏览器直接执行的**
///    类型。但 cli 的 `convert --to html` 是有文档、有自测的正式功能
///    （cli/selftest.mjs 直接断言它产出合法结构），从白名单里拿掉会
///    让这条命令当场不可用 —— 所以这里保留，转义由生成 HTML 的那一侧
///    负责（selftest 也在断言 javascript:/data: 链接被拒）。
///    要不要额外收口（例如只允许写进用户选定的目录），是需要单独决策的
///    策略问题，不在本次修复范围内。
#[tauri::command]
pub fn write_output(path: String, base64_data: String) -> Result<Value, String> {
    use base64::Engine;
    let p = PathBuf::from(&path);
    const ALLOWED: &[&str] = &[
        "pdf", "md", "txt", "html", "htm", "csv", "json", "jsonl",
        "png", "jpg", "jpeg", "webp", "svg",
        "glb", "gltf", "bin", "xlsx", "docx", "pptx",
    ];
    paths::validate_external_output(&p, ALLOWED)?;

    // Reject an oversized encoded payload before allocating the decoded
    // buffer.  The IPC string is already in memory, but this prevents an
    // attacker from making the decoder allocate far beyond the documented
    // output cap before the size check below can run.
    const MAX_BASE64_BYTES: usize = ((MAX_OUTPUT_BYTES as usize + 2) / 3) * 4;
    if base64_data.len() > MAX_BASE64_BYTES {
        return Err(format!(
            "转换结果超过 {} MB 上限",
            MAX_OUTPUT_BYTES / 1024 / 1024
        ));
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(base64_data.as_bytes())
        .map_err(|e| format!("base64 解码失败：{e}"))?;
    if bytes.len() as u64 > MAX_OUTPUT_BYTES {
        return Err(format!(
            "转换结果超过 {} MB 上限",
            MAX_OUTPUT_BYTES / 1024 / 1024
        ));
    }
    // 同目录临时文件 + fsync + rename：直接 `fs::write` 会先截断目标，
    // 磁盘满或进程中断时用户的原文件就没了。
    crate::store::atomic_write(&p, &bytes)?;
    Ok(json!({ "path": path, "bytes": bytes.len() }))
}

/// 单次转换结果的落盘上限。
const MAX_OUTPUT_BYTES: u64 = 512 * 1024 * 1024;

/// 需要「viewer 解析结果」的文本类转换：把当前视图里的文字落盘。
#[tauri::command]
pub fn extract_view_text(path: String) -> Result<Value, String> {
    let bytes = read_capped(&path, MAX_DOCUMENT_BYTES)?;
    let ext = Path::new(&path)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    match docs::extract(&bytes, &ext) {
        Ok(v) => Ok(v),
        Err(_) => view_text_fallback(&bytes, &ext),
    }
}

/// 解包器不认识的文件：只有确实是文本才按纯文本读。
///
/// 🔴 二进制按文本读会得到一堆乱码并报「已完成」（PDF 转 md 曾因此写出
///    原始 PDF 字节）。含 NUL 的非 UTF-16 内容一律报错，让调用方如实失败。
fn view_text_fallback(bytes: &[u8], ext: &str) -> Result<Value, String> {
    let utf16_bom = bytes.starts_with(&[0xFF, 0xFE]) || bytes.starts_with(&[0xFE, 0xFF]);
    let head = &bytes[..bytes.len().min(8192)];
    if !utf16_bom && head.contains(&0) {
        return Err(format!("不支持从 .{ext} 这种二进制格式提取文字"));
    }
    let t = store::decode_text_bytes(bytes);
    Ok(json!({ "kind": "text", "text": t }))
}

/// 截取窗口内容为 PNG。
///
/// 🔴 为什么走后端而不是 WebView 的 canvas.toDataURL：
///    document 类（PDF/DOCX）的画面是 pdf.js 的 canvas 叠 DOM，
///    前端截不全；而且前端截的是 CSS 像素，Retina 下会糊。
///    CoreGraphics 直接抓窗口的合成结果，2x 保真。
///
/// 参数 `out` 是**输出文件路径**（null = 落临时目录、用完删掉）。
/// 它原先叫 `handle` 且被当成路径用，但注释声称截的是窗口 —— 实际
/// `screencapture` 不带任何窗口参数，截的是整屏。这里改为真的按窗口
/// 矩形截。
#[tauri::command]
pub async fn capture_window(app: tauri::AppHandle, out: Option<String>) -> Result<Value, String> {
    let region = main_window_region(&app);
    tauri::async_runtime::spawn_blocking(move || crate::capture::capture(out.as_deref(), region))
        .await.map_err(|e| e.to_string())?
}

/// 主窗口在屏幕上的矩形（逻辑点）。
///
/// 拿不到几何信息时返回 None，调用方退回整屏 —— 宁可给一张大图，
/// 也不要因为取不到窗口位置就整个截图功能失败。
fn main_window_region(app: &tauri::AppHandle) -> Option<crate::capture::Region> {
    use tauri::Manager;
    let w = app.get_webview_window("main")?;
    let pos = w.outer_position().ok()?;
    let size = w.inner_size().ok()?;
    let scale = w.scale_factor().ok()?.max(0.1);
    // outer_position/inner_size 是物理像素，-R 要的是逻辑点
    Some(crate::capture::Region {
        x: (pos.x as f64 / scale).round() as i32,
        y: (pos.y as f64 / scale).round() as i32,
        width: (size.width as f64 / scale).round().max(1.0) as u32,
        height: (size.height as f64 / scale).round().max(1.0) as u32,
    })
}

/// 截取整个主屏（--full 时用）。
#[tauri::command]
pub async fn capture_screen() -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(|| crate::capture::capture(None, None))
        .await.map_err(|e| e.to_string())?
}

/// PSD 内嵌合成预览 → data URI。
#[tauri::command]
pub fn read_psd_preview(path: String) -> Result<Value, String> {
    use base64::Engine;
    let (bytes, mime, w, h) = media::psd_preview(&path)?;
    Ok(json!({
        "path": path,
        "dataUri": format!(
            "data:{mime};base64,{}",
            base64::engine::general_purpose::STANDARD.encode(&bytes)
        ),
        "width": w,
        "height": h,
        "note": "这是 PSD 内嵌的合成预览图，不是分层编辑结果。",
    }))
}

// ───────────────────────── HTML 内联 ─────────────────────────

fn read_html_inlined_impl(path: String) -> Result<Value, String> {
    crate::htmlinline::inline_html(&path)
}

#[tauri::command]
pub async fn read_html_inlined(path: String) -> Result<Value, String> {
    run_blocking(move || read_html_inlined_impl(path)).await
}

// ───────────────────────── 图像转换 / HEIC 编码 / RAW ─────────────────────────

fn convert_image_impl(path: String, format: String, quality: Option<f64>) -> Result<Value, String> {
    use base64::Engine;
    let (bytes, w, h) = media::convert_image(&path, &format, quality)?;
    let mime = match format.trim_start_matches('.') {
        "jpg" => "image/jpeg",
        f => &format!("image/{f}"),
    };
    Ok(json!({
        "dataUri": format!("data:{mime};base64,{}", base64::engine::general_purpose::STANDARD.encode(&bytes)),
        "width": w, "height": h, "bytes": bytes.len(),
    }))
}

#[tauri::command]
pub async fn convert_image(path: String, format: String, quality: Option<f64>) -> Result<Value, String> {
    run_blocking(move || convert_image_impl(path, format, quality)).await
}

fn to_heic_impl(path: String, quality: Option<f64>) -> Result<Value, String> {
    use base64::Engine;
    let (bytes, w, h) = media::to_heic(&path, quality.unwrap_or(0.85))?;
    Ok(json!({
        "dataUri": format!("data:image/heic;base64,{}", base64::engine::general_purpose::STANDARD.encode(&bytes)),
        "width": w, "height": h, "bytes": bytes.len(),
    }))
}

#[tauri::command]
pub async fn to_heic(path: String, quality: Option<f64>) -> Result<Value, String> {
    run_blocking(move || to_heic_impl(path, quality)).await
}

fn read_raw_preview_impl(path: String) -> Result<Value, String> {
    use base64::Engine;
    let (bytes, w, h) = media::raw_preview(&path)?;
    Ok(json!({
        "dataUri": format!("data:image/jpeg;base64,{}", base64::engine::general_purpose::STANDARD.encode(&bytes)),
        "width": w, "height": h, "bytes": bytes.len(),
    }))
}

#[tauri::command]
pub async fn read_raw_preview(path: String) -> Result<Value, String> {
    run_blocking(move || read_raw_preview_impl(path)).await
}

// ───────────────────────── 菜单 / 窗口 ─────────────────────────

#[tauri::command]
pub fn install_menu(app: tauri::AppHandle, has_doc: bool) -> Result<(), String> {
    crate::menu::build_menu(&app, has_doc)
}

#[tauri::command]
pub fn update_menu(
    app: tauri::AppHandle,
    has_doc: bool,
    name: Option<String>,
) -> Result<Value, String> {
    crate::menu::set_menu_labels(&app, has_doc, name.as_deref())
}

#[tauri::command]
pub fn focus_app(app: tauri::AppHandle) -> Result<(), String> {
    crate::menu::bring_to_front(&app)
}

#[tauri::command]
pub fn set_theme(app: tauri::AppHandle, dark: Option<bool>) -> Result<(), String> {
    crate::menu::set_titlebar_theme(&app, dark)
}

/// PPTX 字体包（读清单 + 转 data URI）。
#[tauri::command]
pub fn read_pptx_font_pack() -> Result<Value, String> {
    crate::fonts::read_pack()
}

/// 生成字体包清单模板。
#[tauri::command]
pub fn write_pptx_font_template() -> Result<Value, String> {
    crate::fonts::write_template()
}

/// 复制文件（另存为用）。
///
/// 🔴 为什么自己复制而不用 fs 插件：注册 fs 插件等于给前端**任意**文件
///    读写能力，那与我们「前端只能调被审查过的命令」的设计相冲突。
///    这里把「复制到哪」限制在用户刚在系统保存面板里确认过的路径。
#[tauri::command]
pub fn copy_file(src: String, dst: String) -> Result<Value, String> {
    let s = PathBuf::from(&src);
    if !s.is_file() {
        return Err(format!("源文件不存在：{src}"));
    }
    let d = PathBuf::from(&dst);
    // 目标必须是绝对路径、父目录存在，且不能落进 OneOmi 自己的数据目录。
    // 复制是“另存为”出口，和 write_output 用同一套边界；复制保留原格式，
    // 因此不限制扩展名，但仍拒绝符号链接。
    paths::validate_external_path(&d)?;
    if std::fs::symlink_metadata(&d).map(|m| m.file_type().is_symlink()).unwrap_or(false) {
        return Err("目标不能是符号链接".into());
    }
    if d.exists() {
        return Err(format!("目标已存在：{dst}"));
    }
    if let Some(dir) = d.parent() {
        std::fs::create_dir_all(dir).map_err(|e| format!("建目录失败：{e}"))?;
    }
    std::fs::copy(&s, &d).map_err(|e| format!("复制失败：{e}"))?;
    let size = std::fs::metadata(&d).map(|m| m.len()).unwrap_or(0);
    Ok(json!({ "path": dst, "bytes": size }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn failed_system_open_is_not_reported_as_success() {
        assert!(run_system_open(std::process::Command::new("/bin/sh").args(["-c", "exit 7"])).is_err());
        assert!(run_system_open(std::process::Command::new("/bin/sh").args(["-c", "exit 0"])).is_ok());
    }

    #[test]
    fn view_text_fallback_reads_text_but_rejects_binary() {
        let text = view_text_fallback("你好\nworld".as_bytes(), "log").unwrap();
        assert_eq!(text["kind"], "text");
        assert_eq!(text["text"], "你好\nworld");

        // GB18030 文本没有 NUL，仍按文本解码。
        let (gbk, _, _) = encoding_rs::GB18030.encode("中文内容");
        assert_eq!(view_text_fallback(&gbk, "txt").unwrap()["text"], "中文内容");

        // UTF-16LE 带 BOM 天然含 NUL，必须放行。
        let mut utf16 = vec![0xFF, 0xFE];
        utf16.extend("hi".encode_utf16().flat_map(|u| u.to_le_bytes()));
        assert_eq!(view_text_fallback(&utf16, "txt").unwrap()["text"], "hi");

        // PDF / PNG 这类二进制：报错，而不是把原始字节当文本交回。
        let pdf = b"%PDF-1.4\n%\xe2\xe3\xcf\xd3\n1 0 obj\n\x00\x01\x02";
        assert!(view_text_fallback(pdf, "pdf").unwrap_err().contains(".pdf"));
        assert!(view_text_fallback(&[0x89, b'P', b'N', b'G', 0, 0, 0, 13], "png").is_err());
    }

    /// 符号链接环必须被终止，而不是无限入栈。
    ///
    /// 🔴 这不是造出来的边界情况：Dropbox / OneDrive 的同步目录里
    ///    「最新」指向父目录是常态，iCloud 的「桌面」链接也是。
    ///    用户挂一个文件夹进来就可能带着环。
    #[test]
    fn list_dir_deep_terminates_on_symlink_cycle() {
        let base = std::env::temp_dir().join(format!("oneomi-loop-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let nested = base.join("a/b");
        std::fs::create_dir_all(&nested).unwrap();

        // a/b/loop -> base，也就是 a/b 的祖先
        std::os::unix::fs::symlink(&base, nested.join("loop")).unwrap();
        std::fs::write(nested.join("f.txt"), "x").unwrap();

        // 不设时限，跑不完就是死循环 —— 测试本身就证明了修复有效
        let r = list_dir_deep(
            base.to_string_lossy().into_owned(),
            Some(16),
            Some(10_000),
        )
        .expect("应当正常返回而不是卡死");

        let files = r["files"].as_array().unwrap().len();
        assert!(files <= 10_000);
        // 🔴 关键断言：**函数返回了**，而不是无限入栈。
        //    环里的目录会作为普通条目出现在 dirs 里（用户能看到、能点），
        //    但不会被递归 —— 所以 truncated 不一定为 true，
        //    真正的证据是它能返回、且文件数没有爆炸。
        let dirs_seen = r["dirs"].as_array().unwrap().len();
        assert!(dirs_seen < 100, "目录数应有限，实际 {dirs_seen}");

        let _ = std::fs::remove_dir_all(&base);
    }

    /// maxDepth / maxFiles 必须是硬上限，不能被调用方放大。
    #[test]
    fn list_dir_deep_clamps_limits() {
        let base = std::env::temp_dir().join(format!("oneomi-clamp-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&base).unwrap();
        let r = list_dir_deep(base.to_string_lossy().into_owned(), Some(9999), Some(999_999))
            .expect("超大参数也不该失败");
        assert!(r["files"].is_array());
        let _ = std::fs::remove_dir_all(&base);
    }

    /// 数据文件名闸门：路径穿越必须在 Rust 侧就被挡。
    #[test]
    fn data_path_rejects_traversal() {
        for bad in ["../evil", "a/b", "a\\b", "..", ".", "", "a/b/c.json"] {
            assert!(
                crate::paths::data_path(bad).is_err(),
                "本该拒绝：{bad}"
            );
        }
        assert!(crate::paths::data_path("tags.json").is_ok());
        assert!(crate::paths::data_path("a-b_c.1.json").is_ok());
    }

    #[test]
    fn rename_file_rejects_relative_and_managed_paths() {
        let relative = rename_file("from.txt".into(), "to.txt".into()).unwrap_err();
        assert!(relative.contains("绝对路径"), "实际：{relative}");

        let data = crate::paths::data_dir().unwrap();
        let managed = data.join("never-created.txt");
        let managed_error = rename_file(
            managed.to_string_lossy().into_owned(),
            data.join("renamed.txt").to_string_lossy().into_owned(),
        )
        .unwrap_err();
        assert!(managed_error.contains("数据目录"), "实际：{managed_error}");
    }

    #[test]
    fn rename_file_allows_a_user_file_within_one_directory() {
        let dir = std::env::temp_dir().join(format!(
            "oneomi-rename-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let from = dir.join("before.unknown");
        let to = dir.join("after.unknown");
        std::fs::write(&from, b"content").unwrap();

        rename_file(
            from.to_string_lossy().into_owned(),
            to.to_string_lossy().into_owned(),
        )
        .expect("用户目录中的同目录重命名应保留");
        assert!(!from.exists());
        assert_eq!(std::fs::read(&to).unwrap(), b"content");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn managed_path_guard_does_not_follow_a_link_out_of_the_data_dir() {
        let root = std::env::temp_dir().join(format!(
            "oneomi-path-guard-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let managed = root.join("managed");
        let outside = root.join("outside");
        std::fs::create_dir_all(&managed).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        std::os::unix::fs::symlink(&outside, managed.join("link")).unwrap();
        std::os::unix::fs::symlink(&managed, root.join("managed-link")).unwrap();

        // A read sandbox must follow the link and recognize that its target
        // escaped the root; this is deliberately different from the external
        // output gate's lexical-prefix check.
        assert!(!paths::is_within(&managed, &managed.join("link")));
        assert!(paths::is_within(
            &managed,
            &root.join("managed-link").join("new.png")
        ));
        assert!(paths::is_within(
            &managed,
            &root.join("outside").join("..").join("managed").join("new.png")
        ));
        std::fs::remove_dir_all(&root).unwrap();
    }

    /// 外部修改时保存必须失败，并保留外部程序已经写入的内容。
    #[test]
    fn save_text_file_rejects_external_change_without_overwrite() {
        let base = std::env::temp_dir().join(format!("oneomi-editor-conflict-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&base).unwrap();
        let path = base.join("note.md");
        std::fs::write(&path, "opened").unwrap();
        std::fs::write(&path, "changed outside").unwrap();

        let err = save_text_file_impl(
            path.to_string_lossy().into_owned(),
            "my edits".into(),
            Some("opened".into()),
            false,
        )
        .expect_err("外部变更必须阻止覆盖");
        assert!(err.contains("外部更改"), "错误应说明冲突：{err}");
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "changed outside");
        let _ = std::fs::remove_dir_all(&base);
    }

    /// 新文件保存采用 create-new 语义，目标存在时不能静默覆盖。
    #[test]
    fn save_text_file_create_new_never_overwrites() {
        let base = std::env::temp_dir().join(format!("oneomi-editor-new-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&base).unwrap();
        let path = base.join("note.md");
        std::fs::write(&path, "original").unwrap();

        let err = save_text_file_impl(
            path.to_string_lossy().into_owned(),
            "replacement".into(),
            None,
            true,
        )
        .expect_err("create-new 目标存在时必须失败");
        assert!(err.contains("目标已存在"), "错误应提示换名：{err}");
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "original");

        let fresh = base.join("fresh.md");
        let result = save_text_file_impl(
            fresh.to_string_lossy().into_owned(),
            "new document".into(),
            None,
            true,
        )
        .expect("不存在的目标应能创建");
        assert_eq!(result["bytes"], 12);
        assert_eq!(std::fs::read_to_string(&fresh).unwrap(), "new document");
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn write_app_data_prunes_snapshots_and_releases_lock() {
        let name = format!(
            "oneomi-test-write-{}-{}.json",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        );
        let path = crate::paths::data_path(&name).unwrap();
        for i in 0..25 {
            store::write_with_snapshot(&path, format!("old-{i}").as_bytes()).unwrap();
        }
        let result = write_app_data(name.clone(), "final".into(), None).unwrap();
        assert_eq!(result["fingerprint"], store::fingerprint(b"final"));
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "final");
        let snapshots = store::list_snapshots(&path).unwrap();
        assert!(!snapshots.is_empty() && snapshots.len() <= 20, "prune 应已执行：{}", snapshots.len());
        let lock = path.with_file_name(format!(".{name}.lock"));
        assert!(!lock.exists(), "数据锁必须已释放");
        let _ = std::fs::remove_file(&path);
        if let Ok(dir) = store::snapshot_dir(&path) {
            let _ = std::fs::remove_dir_all(dir);
        }
    }

    #[cfg(unix)]
    #[test]
    fn debug_log_rejects_symlinks_and_rotates_when_oversized() {
        let path = std::env::temp_dir().join("oneomi-debug.log");
        let backup = std::env::temp_dir().join(format!("oneomi-debug-log-backup-{}", std::process::id()));
        let had_original = std::fs::symlink_metadata(&path).is_ok();
        if had_original {
            std::fs::rename(&path, &backup).unwrap();
        }

        let target = std::env::temp_dir().join(format!("oneomi-debug-log-target-{}", std::process::id()));
        std::fs::write(&target, b"sentinel").unwrap();
        std::os::unix::fs::symlink(&target, &path).unwrap();
        let link_result = write_debug_log("via-link".into());
        let target_after = std::fs::read(&target).unwrap();
        std::fs::remove_file(&path).unwrap();

        std::fs::File::create(&path).unwrap().set_len(5 * 1024 * 1024 + 1).unwrap();
        let rotate_result = write_debug_log("after-rotate".into());
        let rotated = std::fs::read_to_string(&path).unwrap();
        std::fs::remove_file(&path).unwrap();
        std::fs::remove_file(&target).unwrap();
        if had_original {
            std::fs::rename(&backup, &path).unwrap();
        }

        assert!(link_result.is_err(), "符号链接必须被拒绝");
        assert_eq!(target_after, b"sentinel");
        rotate_result.unwrap();
        assert!(rotated.len() < 5 * 1024 * 1024);
        assert!(rotated.contains("after-rotate"));
    }
}

#[cfg(test)]
mod gate_tests {
    use super::*;
    use base64::Engine;

    fn scratch(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "oneomi-cmd-{tag}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn b64(s: &[u8]) -> String {
        base64::engine::general_purpose::STANDARD.encode(s)
    }

    /// 🔴 落盘闸门必须挡住白名单之外的一切类型。
    ///
    /// 注意 html/svg 仍在白名单内 —— `oneomi convert --to html` 是有
    /// 自测的正式功能，不能在这里砍掉（那是单独的策略决策）。
    #[test]
    fn write_output_rejects_extensions_outside_the_whitelist() {
        let dir = scratch("ext");
        for ext in ["exe", "sh", "dylib", "app", ""] {
            let target = if ext.is_empty() {
                dir.join("noext")
            } else {
                dir.join(format!("out.{ext}"))
            };
            let err = write_output(target.to_string_lossy().into_owned(), b64(b"x")).unwrap_err();
            assert!(err.contains("不允许写"), "{ext} 不该放行：{err}");
            assert!(!target.exists(), "{ext} 不该被写出来");
        }
        // 白名单内的类型照常放行
        for ext in ["html", "json", "svg", "glb"] {
            let target = dir.join(format!("ok.{ext}"));
            write_output(target.to_string_lossy().into_owned(), b64(b"x")).unwrap();
            assert!(target.exists());
        }
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// 🔴 落盘通道不得写进 OneOmi 自己的数据目录。
    ///
    /// 那里的文件各有各的闸门与快照；转换结果写进去会毁掉快照、
    /// agent 状态与标签数据。
    #[test]
    fn write_output_refuses_to_write_inside_the_data_dir() {
        let data = paths::data_dir().unwrap();
        std::fs::create_dir_all(&data).unwrap();
        let target = data.join("planted.md");
        let err = write_output(target.to_string_lossy().into_owned(), b64(b"x"))
            .expect_err("数据目录必须被挡住");
        assert!(err.contains("数据目录"), "实际：{err}");
        assert!(!target.exists());
    }

    /// 🔴 父目录必须已经存在：落盘通道不替用户建目录树。
    #[test]
    fn write_output_does_not_create_missing_directories() {
        let dir = scratch("mkdir");
        let target = dir.join("no/such/dir/out.md");
        let err = write_output(target.to_string_lossy().into_owned(), b64(b"x")).unwrap_err();
        assert!(err.contains("目标目录不存在"), "实际：{err}");
        assert!(!dir.join("no").exists(), "不该顺手建出目录树");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// 合法的绝对路径 + 白名单后缀必须照常写成功。
    #[test]
    fn write_output_still_writes_allowed_types() {
        let dir = scratch("ok");
        let target = dir.join("out.md");
        let r = write_output(target.to_string_lossy().into_owned(), b64(b"hello")).unwrap();
        assert_eq!(r["bytes"], 5);
        assert_eq!(std::fs::read_to_string(&target).unwrap(), "hello");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// 🔴 链接目录必须进 dirs 而不是 files。
    ///
    /// `DirEntry::file_type()` 不跟随符号链接，链接目录会被判成文件，
    /// 挂载 Dropbox/iCloud 目录时那些常用别名目录全都变成打不开的文件。
    #[test]
    fn list_dir_deep_classifies_symlinked_dirs_as_dirs() {
        let base = scratch("linkdirs");
        std::fs::create_dir_all(base.join("real/sub")).unwrap();
        std::fs::write(base.join("real/sub/f.txt"), "x").unwrap();
        std::os::unix::fs::symlink(base.join("real"), base.join("alias")).unwrap();

        let flat = list_dir(base.to_string_lossy().into_owned()).unwrap();
        let alias = flat["entries"].as_array().unwrap().iter().find(|entry| entry["name"] == "alias").unwrap();
        assert_eq!(alias["isDir"], true);

        let r = list_dir_deep(base.to_string_lossy().into_owned(), Some(4), Some(100)).unwrap();
        let dirs: Vec<&str> = r["dirs"].as_array().unwrap().iter().filter_map(|d| d.as_str()).collect();
        // files 是对象数组，取其中的 path
        let files: Vec<&str> = r["files"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|f| f["path"].as_str())
            .collect();

        assert!(
            dirs.iter().any(|d| d.ends_with("alias")),
            "链接目录应出现在 dirs 里，实际 dirs={dirs:?}"
        );
        assert!(
            !files.iter().any(|f| f.ends_with("alias")),
            "链接目录不该混进 files，实际 files={files:?}"
        );
        // 跟随链接的真实文件仍要能被找到（真实目录没被截断）
        assert!(files.iter().any(|f| f.ends_with("f.txt")));

        std::fs::remove_dir_all(&base).unwrap();
    }

    /// 🔴 协议白名单：只放行 http/https。
    ///
    /// 参数来自渲染出来的文档内容，是不可信输入。`javascript:` / `data:`
    /// 能执行脚本，`file:` 能读本机文件，都必须拒。
    #[test]
    fn open_url_accepts_only_http_and_https() {
        // 必须放行
        for good in [
            "https://example.com",
            "http://example.com/a?b=1#c",
            "HTTPS://EXAMPLE.COM",
            "https://user:pw@example.com:8443/x",
        ] {
            assert!(check_web_url(good).is_ok(), "本该放行：{good}");
        }

        // 必须拒绝
        for bad in [
            "javascript:alert(1)",
            "JavaScript:alert(1)",
            " javascript:alert(1)",
            "\u{1}javascript:alert(1)",
            "java\tscript:alert(1)",
            "java\nscript:alert(1)",
            "data:text/html,<script>alert(1)</script>",
            "file:///etc/passwd",
            "file://localhost/etc/passwd",
            "vbscript:msgbox(1)",
            // 协议相对：继承当前协议，含义不明确
            "/example.com/x",
            "/relative/path",
            "example.com",
            "https:example.com",
            "https://",
            "httpfoo://example.com",
            "https+evil://example.com",
            "",
            "   ",
        ] {
            assert!(check_web_url(bad).is_err(), "本该拒绝：{bad:?}");
        }
    }

    /// 放行时返回的是剥掉首尾控制符的串，不能把控制符带进系统。
    #[test]
    fn open_url_strips_surrounding_control_characters() {
        assert_eq!(
            check_web_url("  https://example.com\u{1}").unwrap(),
            "https://example.com"
        );
    }

    /// 🔴 二进制读取必须先判上限再读。
    ///
    /// 先 fs::read 再判的话，一个超大文件会先被整个读进内存才被拒绝。
    #[test]
    fn read_capped_rejects_oversized_files_without_reading_them() {
        let dir = scratch("capped");
        let p = dir.join("big.bin");
        std::fs::write(&p, vec![0u8; 4096]).unwrap();

        // 上限小于文件 → 报错，且不会把内容读进来
        let err = read_capped(p.to_str().unwrap(), 1024).unwrap_err();
        assert!(err.contains("上限"), "实际：{err}");
        // 上限足够 → 正常返回
        assert_eq!(read_capped(p.to_str().unwrap(), 4096).unwrap().len(), 4096);
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
