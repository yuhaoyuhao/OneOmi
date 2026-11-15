//! Offline OCR for scanned PDF pages.
//!
//! The webview rasterizes a page to PNG and calls `recognize_pdf_page`. Rust
//! validates that image before writing it to a private temporary directory,
//! then executes the bundled Vision helper. The helper's JSON is validated a
//! second time before it is returned to the front end.

use base64::Engine;
use serde::{Deserialize, Serialize};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::Manager;

const MAX_IMAGE_BYTES: usize = 20 * 1024 * 1024;
const MAX_IMAGE_PIXELS: u64 = 6_000_000;
const MAX_LINES: usize = 50_000;
const MAX_LINE_CHARS: usize = 4_000;
const MAX_HELPER_STDOUT: usize = 4 * 1024 * 1024;
const MAX_HELPER_STDERR: usize = 64 * 1024;
const HELPER_TIMEOUT: Duration = Duration::from_secs(45);
const BASE64_LIMIT: usize = (MAX_IMAGE_BYTES * 4 / 3) + 8;
static NEXT_TEMP_ID: AtomicU64 = AtomicU64::new(1);

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PdfOcrRect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PdfOcrLine {
    pub text: String,
    pub confidence: f64,
    pub rect: PdfOcrRect,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PdfOcrResult {
    pub version: u8,
    pub width: u32,
    pub height: u32,
    pub lines: Vec<PdfOcrLine>,
}

struct OwnedImageTemp {
    dir: PathBuf,
    image: PathBuf,
}

impl Drop for OwnedImageTemp {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.dir);
    }
}

#[derive(Debug)]
struct DrainResult {
    bytes: Vec<u8>,
    truncated: bool,
}

/// Ask the bundled Vision helper to recognize one rasterized PDF page.
#[tauri::command]
pub async fn recognize_pdf_page(
    image_base64: String,
    app_handle: tauri::AppHandle,
) -> Result<PdfOcrResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        recognize_pdf_page_inner(&image_base64, &app_handle)
    })
    .await
    .map_err(|_| "PDF OCR 任务线程异常".to_string())?
}

fn recognize_pdf_page_inner(
    image_base64: &str,
    app_handle: &tauri::AppHandle,
) -> Result<PdfOcrResult, String> {
    if image_base64.len() > BASE64_LIMIT {
        return Err("PDF OCR 页面图片超过 20 MB 限制".into());
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(image_base64.as_bytes())
        .map_err(|_| "PDF OCR 页面图片不是有效的 base64".to_string())?;
    if bytes.len() > MAX_IMAGE_BYTES {
        return Err("PDF OCR 页面图片超过 20 MB 限制".into());
    }
    let (width, height) = validate_png(&bytes)?;
    let temp = OwnedImageTemp::new(&bytes)?;
    let helper = resolve_helper_path(app_handle)?;
    let result = run_helper_with_timeout(&helper, &temp.image, (width, height), HELPER_TIMEOUT)?;
    validate_result(&result, (width, height))?;
    Ok(result)
}

impl OwnedImageTemp {
    fn new(bytes: &[u8]) -> Result<Self, String> {
        let root = std::env::temp_dir();
        let pid = std::process::id();
        for _ in 0..32 {
            let sequence = NEXT_TEMP_ID.fetch_add(1, Ordering::Relaxed);
            let stamp = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|value| value.as_nanos())
                .unwrap_or(0);
            let dir = root.join(format!("oneomi-pdf-ocr-{pid}-{stamp}-{sequence}"));
            match create_private_dir(&dir) {
                Ok(()) => {
                    let image = dir.join("image.png");
                    if fs::write(&image, bytes).is_err() {
                        let _ = fs::remove_dir_all(&dir);
                        return Err("写入 PDF OCR 临时图片失败".into());
                    }
                    return Ok(Self { dir, image });
                }
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
                Err(_) => return Err("创建 PDF OCR 临时目录失败".into()),
            }
        }
        Err("创建 PDF OCR 临时目录失败".into())
    }
}

fn create_private_dir(path: &Path) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        let mut builder = fs::DirBuilder::new();
        builder.mode(0o700);
        return builder.create(path);
    }
    #[cfg(not(unix))]
    {
        fs::create_dir(path)
    }
}

fn resolve_helper_path(app_handle: &tauri::AppHandle) -> Result<PathBuf, String> {
    let mut candidates = Vec::new();
    if let Ok(executable) = std::env::current_exe() {
        if let Some(parent) = executable.parent() {
            candidates.push(parent.join("oneomi-ocr"));
            candidates.push(parent.join("binaries/oneomi-ocr"));
        }
    }
    if let Ok(resource_dir) = app_handle.path().resource_dir() {
        candidates.push(resource_dir.join("oneomi-ocr"));
        candidates.push(resource_dir.join("binaries/oneomi-ocr"));
    }
    // `tauri dev` runs the Rust binary from target/debug, while the build
    // script writes target-suffixed sidecars to this source-tree directory.
    // A release build must never fall back to a developer checkout: if the
    // bundled helper is missing, report that packaging defect to the user.
    #[cfg(debug_assertions)]
    {
        let manifest = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        candidates.push(manifest.join("binaries/oneomi-ocr-aarch64-apple-darwin"));
        candidates.push(manifest.join("binaries/oneomi-ocr-x86_64-apple-darwin"));
    }

    candidates.dedup();
    candidates
        .into_iter()
        .find(|path| is_executable_file(path))
        .ok_or_else(|| "未找到随 OneOmi 分发的 PDF OCR helper".into())
}

fn is_executable_file(path: &Path) -> bool {
    if !path.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        return fs::metadata(path)
            .map(|metadata| metadata.permissions().mode() & 0o111 != 0)
            .unwrap_or(false);
    }
    #[cfg(not(unix))]
    {
        true
    }
}

/// PNG signature plus the fixed-size IHDR chunk are sufficient here. Vision
/// decodes the complete image later; checking the declared dimensions first
/// prevents a tiny compressed file from expanding into an oversized bitmap.
fn validate_png(bytes: &[u8]) -> Result<(u32, u32), String> {
    const SIGNATURE: &[u8; 8] = b"\x89PNG\r\n\x1a\n";
    if bytes.len() < 24 || &bytes[..8] != SIGNATURE {
        return Err("PDF OCR 只接受 PNG 页面图片".into());
    }
    let chunk_length = u32::from_be_bytes(bytes[8..12].try_into().unwrap());
    if chunk_length != 13 || &bytes[12..16] != b"IHDR" {
        return Err("PNG 缺少有效的 IHDR".into());
    }
    let width = u32::from_be_bytes(bytes[16..20].try_into().unwrap());
    let height = u32::from_be_bytes(bytes[20..24].try_into().unwrap());
    if width == 0 || height == 0 {
        return Err("PNG 页面尺寸无效".into());
    }
    if u64::from(width) * u64::from(height) > MAX_IMAGE_PIXELS {
        return Err("PDF OCR 页面像素超过 600 万限制".into());
    }
    Ok((width, height))
}

fn run_helper_with_timeout(
    helper: &Path,
    image: &Path,
    expected_size: (u32, u32),
    timeout: Duration,
) -> Result<PdfOcrResult, String> {
    let mut command = Command::new(helper);
    command
        .arg(image)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    let mut child = command
        .spawn()
        .map_err(|_| "启动 PDF OCR helper 失败".to_string())?;
    let stdout = child.stdout.take().map(|pipe| drain_bounded(pipe, MAX_HELPER_STDOUT));
    let stderr = child.stderr.take().map(|pipe| drain_bounded(pipe, MAX_HELPER_STDERR));

    let started = Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if started.elapsed() < timeout => {
                thread::sleep(Duration::from_millis(20));
            }
            Ok(None) => {
                terminate_child(&mut child);
                join_drain(stdout);
                join_drain(stderr);
                return Err("PDF OCR 超时（超过 45 秒），已终止".into());
            }
            Err(_) => {
                terminate_child(&mut child);
                join_drain(stdout);
                join_drain(stderr);
                return Err("读取 PDF OCR helper 状态失败".into());
            }
        }
    };

    let output = join_drain(stdout);
    let error = join_drain(stderr);
    if output.truncated {
        return Err("PDF OCR helper 输出超过大小限制".into());
    }
    if !status.success() {
        return Err(helper_error(&error.bytes));
    }
    let result: PdfOcrResult = serde_json::from_slice(&output.bytes)
        .map_err(|_| "PDF OCR helper 返回格式无效".to_string())?;
    validate_result(&result, expected_size)?;
    Ok(result)
}

fn validate_result(result: &PdfOcrResult, expected_size: (u32, u32)) -> Result<(), String> {
    if result.version != 1 {
        return Err("PDF OCR 结果版本不受支持".into());
    }
    if (result.width, result.height) != expected_size {
        return Err("PDF OCR 结果尺寸与输入页面不一致".into());
    }
    if result.lines.len() > MAX_LINES {
        return Err("PDF OCR 结果行数超过限制".into());
    }
    for line in &result.lines {
        if line.text.trim().is_empty() || line.text.chars().count() > MAX_LINE_CHARS {
            return Err("PDF OCR 结果包含无效文字行".into());
        }
        if !line.confidence.is_finite() || !(0.0..=1.0).contains(&line.confidence) {
            return Err("PDF OCR 结果包含无效置信度".into());
        }
        let rect = &line.rect;
        if [rect.x, rect.y, rect.width, rect.height]
            .iter()
            .any(|value| !value.is_finite())
            || rect.x < 0.0
            || rect.y < 0.0
            || rect.width <= 0.0
            || rect.height <= 0.0
            || rect.x + rect.width > 1.000001
            || rect.y + rect.height > 1.000001
        {
            return Err("PDF OCR 结果包含越界坐标".into());
        }
    }
    Ok(())
}

fn helper_error(stderr: &[u8]) -> String {
    let detail = String::from_utf8_lossy(stderr)
        .chars()
        .filter(|character| !character.is_control() || *character == '\n')
        .collect::<String>()
        .lines()
        .find(|line| !line.trim().is_empty())
        .map(|line| line.trim().chars().take(240).collect::<String>());
    match detail {
        Some(detail) if !detail.is_empty() => format!("PDF OCR helper 执行失败：{detail}"),
        _ => "PDF OCR helper 执行失败".into(),
    }
}

fn terminate_child(child: &mut Child) {
    #[cfg(unix)]
    {
        let pid = child.id() as libc::pid_t;
        if pid > 0 {
            // The helper owns its process group, so a timeout cannot leave a
            // decoder child holding stdout/stderr pipes open.
            unsafe {
                let _ = libc::kill(-pid, libc::SIGKILL);
            }
        }
    }
    let _ = child.kill();
    let _ = child.wait();
}

fn drain_bounded<R>(mut reader: R, limit: usize) -> JoinHandle<DrainResult>
where
    R: Read + Send + 'static,
{
    thread::spawn(move || {
        let cap = limit.saturating_add(1);
        let mut bytes = Vec::with_capacity(limit.min(8192));
        let mut truncated = false;
        let mut buffer = [0u8; 8192];
        loop {
            match reader.read(&mut buffer) {
                Ok(0) => break,
                Ok(count) => {
                    if bytes.len() < cap {
                        let remaining = cap - bytes.len();
                        bytes.extend_from_slice(&buffer[..count.min(remaining)]);
                    }
                    if bytes.len() > limit {
                        truncated = true;
                    }
                }
                Err(_) => break,
            }
        }
        DrainResult { bytes, truncated }
    })
}

fn join_drain(handle: Option<JoinHandle<DrainResult>>) -> DrainResult {
    handle
        .and_then(|thread| thread.join().ok())
        .unwrap_or(DrainResult {
            bytes: Vec::new(),
            truncated: false,
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn png_header(width: u32, height: u32) -> Vec<u8> {
        let mut bytes = b"\x89PNG\r\n\x1a\n".to_vec();
        bytes.extend_from_slice(&13u32.to_be_bytes());
        bytes.extend_from_slice(b"IHDR");
        bytes.extend_from_slice(&width.to_be_bytes());
        bytes.extend_from_slice(&height.to_be_bytes());
        bytes.extend_from_slice(&[8, 6, 0, 0, 0]);
        bytes.extend_from_slice(&[0, 0, 0, 0]);
        bytes
    }

    #[test]
    fn rejects_invalid_png_signature() {
        assert!(validate_png(b"not a png").is_err());
    }

    #[test]
    fn rejects_oversized_png_dimensions() {
        assert!(validate_png(&png_header(3_000, 3_000)).is_err());
    }

    #[test]
    fn rejects_out_of_bounds_result_geometry() {
        let result = PdfOcrResult {
            version: 1,
            width: 100,
            height: 100,
            lines: vec![PdfOcrLine {
                text: "x".into(),
                confidence: 0.9,
                rect: PdfOcrRect { x: 0.8, y: 0.0, width: 0.4, height: 0.1 },
            }],
        };
        assert!(validate_result(&result, (100, 100)).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn temporary_directory_is_private() {
        use std::os::unix::fs::PermissionsExt;
        let temp = OwnedImageTemp::new(&png_header(1, 1)).unwrap();
        let mode = fs::metadata(&temp.dir).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o700);
    }

    #[cfg(unix)]
    #[test]
    fn timeout_terminates_fake_helper() {
        use std::os::unix::fs::PermissionsExt;
        let root = std::env::temp_dir().join(format!("oneomi-pdf-ocr-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        let script = root.join("fake-helper.sh");
        fs::write(&script, b"#!/bin/sh\nsleep 2\n").unwrap();
        let mut permissions = fs::metadata(&script).unwrap().permissions();
        permissions.set_mode(0o755);
        fs::set_permissions(&script, permissions).unwrap();
        let image = root.join("image.png");
        fs::write(&image, b"ignored").unwrap();
        let result = run_helper_with_timeout(&script, &image, (1, 1), Duration::from_millis(50));
        let _ = fs::remove_dir_all(&root);
        assert!(result.unwrap_err().contains("超时"));
    }

    #[test]
    fn drain_bounded_flags_truncation_only_above_the_limit() {
        let exact = vec![9u8; 64];
        let result = drain_bounded(std::io::Cursor::new(exact.clone()), 64).join().unwrap();
        assert!(!result.truncated, "恰好等于上限不应判为截断");
        assert_eq!(result.bytes, exact);

        let over = vec![9u8; 65];
        let result = drain_bounded(std::io::Cursor::new(over), 64).join().unwrap();
        assert!(result.truncated);
        assert_eq!(result.bytes.len(), 65);
    }
}
