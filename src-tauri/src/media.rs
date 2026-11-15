// 媒体与格式：MIME 判定、图片元数据、HEIC 转码（macOS 原生）。

use serde_json::{json, Value};
use std::io::Read;
use std::path::{Path, PathBuf};

const MAX_IMAGE_BYTES: u64 = 128 * 1024 * 1024;
// Keep decoded previews near 96 MiB at four bytes per pixel, before WebView overhead.
const MAX_PREVIEW_PIXELS: u64 = 24_000_000;
const MAX_PREVIEW_DIMENSION: u32 = 8192;

/// 按扩展名猜 MIME。前端拿它决定 `<img src>` / `<video>` 的用法。
pub fn guess_mime(path: &str) -> String {
    let ext = Path::new(path)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let m = match ext.as_str() {
        "md" | "markdown" => "text/markdown",
        "txt" | "text" | "log" => "text/plain",
        "json" | "jsonl" | "ndjson" => "application/json",
        "csv" | "tsv" => "text/csv",
        "xml" | "svg" => {
            if ext == "svg" {
                "image/svg+xml"
            } else {
                "application/xml"
            }
        }
        "yaml" | "yml" => "text/yaml",
        "toml" | "ini" | "conf" | "cfg" | "env" | "properties" => "text/plain",
        "html" | "htm" => "text/html",
        "css" | "scss" | "sass" | "less" => "text/css",
        "js" | "mjs" | "cjs" | "jsx" | "ts" | "tsx" => "text/javascript",
        "rs" | "go" | "c" | "h" | "cpp" | "hpp" | "cc" | "swift" | "java" | "kt" => "text/plain",
        "py" | "rb" | "php" | "pl" | "lua" | "r" | "jl" | "dart" | "scala" => "text/plain",
        "sh" | "bash" | "zsh" | "fish" | "ps1" => "text/plain",
        "sql" | "graphql" | "gql" | "proto" => "text/plain",
        "pdf" => "application/pdf",
        "docx" => "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "pptx" => "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        "xlsx" | "xlsm" => "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        // 🔴 旧版二进制 Office 不是 OOXML —— MIME 不能再冒充 docx/pptx，
        //    否则调用方会以为能拿到 OOXML 包。
        "doc" => "application/msword",
        "ppt" => "application/vnd.ms-powerpoint",
        "xls" => "application/vnd.ms-excel",
        "epub" => "application/epub+zip",
        "zip" => "application/zip",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "bmp" => "image/bmp",
        "ico" => "image/x-icon",
        "tif" | "tiff" => "image/tiff",
        "heic" | "heif" => "image/heic",
        "avif" => "image/avif",
        "psd" => "image/vnd.adobe.photoshop",
        "raw" | "cr2" | "cr3" | "nef" | "arw" | "dng" | "raf" | "rw2" | "orf" => "image/x-raw",
        "mp4" | "m4v" => "video/mp4",
        "mov" => "video/quicktime",
        "webm" => "video/webm",
        "mkv" => "video/x-matroska",
        "ply" => "model/ply",
        "step" | "stp" => "model/step",
        "brep" | "brp" => "model/brep",
        "xmind" => "application/vnd.xmind.workbook",
        _ => "application/octet-stream",
    };
    m.to_string()
}

/// 这个扩展名是不是走文本通道（需要编码探测）。
pub fn is_textual(mime: &str) -> bool {
    mime.starts_with("text/")
        || matches!(
            mime,
            "application/json"
                | "application/xml"
                | "application/javascript"
                | "image/svg+xml"
        )
}

/// 二进制是否其实是纯文本（扩展名骗人时的兜底）。
pub fn looks_like_text(bytes: &[u8]) -> bool {
    let sample = &bytes[..bytes.len().min(4096)];
    if sample.is_empty() {
        return true;
    }
    if sample.starts_with(&[0xEF, 0xBB, 0xBF]) || sample.starts_with(&[0xFF, 0xFE]) {
        return true;
    }
    // NUL 字节出现即判定二进制。
    !sample.contains(&0u8)
}

/// 读文件并给出统一元信息，供前端决定用哪个 viewer。
pub fn probe(path: &str) -> Result<Value, String> {
    let p = Path::new(path);
    if !p.exists() {
        return Err(format!("文件不存在：{path}"));
    }
    let md = std::fs::metadata(p).map_err(|e| format!("读元信息失败：{e}"))?;
    if md.is_dir() {
        return Ok(json!({ "kind": "folder", "name": file_name(path) }));
    }
    if !md.is_file() {
        return Err("不是普通文件，无法预览".into());
    }
    let mime = guess_mime(path);
    let ext = p
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();

    // 二进制文本判定：读头部即可
    let mut head = Vec::new();
    if let Ok(f) = std::fs::File::open(p) {
        use std::io::Read;
        let _ = f.take(4096).read_to_end(&mut head);
    }
    let textual = is_textual(&mime) || (looks_like_text(&head) && !mime.starts_with("image/"));

    Ok(json!({
        "path": path,
        "name": file_name(path),
        "ext": ext,
        "mime": mime,
        "size": md.len(),
        "mtime": md.modified().ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_millis()).unwrap_or(0),
        "kind": classify(&ext, &mime, textual),
    }))
}

/// 决定 viewer 类别。
pub fn classify(ext: &str, mime: &str, textual: bool) -> &'static str {
    match ext {
        "pdf" => "pdf",
        "docx" => "docx",
        "pptx" => "pptx",
        // .xls 是旧版 BIFF 二进制，与 xlsx 一样交给 LibreOffice 渲染。
        "xlsx" | "xlsm" | "xls" => "xlsx",
        // Legacy Office uses the native Office renderer, never the text parser.
        "doc" => "docx",
        "ppt" => "pptx",
        "md" | "markdown" => "markdown",
        "html" | "htm" => "html",
        "csv" | "tsv" => "csv",
        "json" | "jsonl" | "ndjson" | "toml" | "yaml" | "yml" | "ini" | "conf" | "xml" => "data",
        "svg" => "image",
        "png" | "jpg" | "jpeg" | "gif" | "webp" | "bmp" | "ico" | "tif" | "tiff" | "avif" => {
            "image"
        }
        "heic" | "heif" => "heic",
        "psd" => "psd",
        // 🔴 mkv 曾经只在 MediaViewer 的 MIME 表里，classify 漏了它 ——
        //    于是 .mkv 落到 binary，用户在 hex dump 里看视频。
        "mp4" | "m4v" | "mov" | "webm" | "mkv" => "video",
        "ply" => "model3d",
        "step" | "stp" => "cad",
        // 🔴 BREP 是 OCCT 的原生格式，桥接层认它（native/cad_bridge.cpp
        //    的 read_cad 与 oneomi_cad_supported 都判 brep/brp）。
        //    此前没进 classify，.brep 会落到二进制 hex dump，
        //    而 CLI 的 `convert brep → glb` 却是能用的 —— 前后不一致。
        "brep" | "brp" => "cad",
        // 相机 RAW：交给系统的 ImageIO 解码器，不是二进制查看器
        "raw" | "cr2" | "cr3" | "crw" | "nef" | "nrw" | "arw" | "srf" | "sr2"
        | "dng" | "orf" | "rw2" | "raf" | "pef" | "srw" | "rwl" | "x3f" | "3fr"
        | "fff" | "iiq" | "erf" | "mrw" | "dcr" | "kdc" => "raw",
        "zip" => "archive",
        "epub" => "epub",
        "xmind" => "xmind",
        // 🔴 这些格式没有内置预览。给 unsupported 说明页，而不是让它们落到
        //    二进制 hex dump / 代码着色 —— 用户分不清「不支持」和「文件坏了」。
        //    三维只保留 PLY；CAD 只保留 STEP/BREP；归档只保留 ZIP。
        "glb" | "gltf" | "obj" | "stl" => "unsupported",
        "dwg" | "dxf" => "unsupported",
        "tar" | "gz" | "tgz" => "unsupported",
        "skp" | "cdr" | "iges" | "igs" => "unsupported",
        _ => {
            if textual && mime.contains("javascript") {
                "code"
            } else if textual {
                "code"
            } else {
                "binary"
            }
        }
    }
}

pub fn file_name(path: &str) -> String {
    Path::new(path)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or(path)
        .to_string()
}

/// 读图片字节回传 data URI。
pub fn data_uri(path: &str) -> Result<String, String> {
    let bytes = read_image_bytes(path, "图片")?;
    let mime = guess_mime(path);
    Ok(format!(
        "data:{};base64,{}",
        mime,
        base64::Engine::encode(&base64::engine::general_purpose::STANDARD, &bytes)
    ))
}

/// WebView 解不了的图片格式 —— 读的时候先经系统 ImageIO 转成 PNG。
///
/// 🔴 为什么需要这一层：WKWebView 的图片解码器只认 JPEG / PNG / GIF /
///    WebP（以及 macOS 新版本的部分格式）。TIFF、BMP、ICO、AVIF、HEIC 喂进去
///    会变成一张裂图，而 ImageViewer 之前没有 onError 兜底 —— 用户既
///    看不到图，也看不到任何原因。系统自带的 ImageIO 能解这些格式，
///    转一道 PNG 就都能看见了。
pub fn needs_webview_transcode(ext: &str) -> bool {
    matches!(ext, "tif" | "tiff" | "bmp" | "ico" | "avif" | "heic" | "heif")
}

/// 读图片并返回 data URI 与尺寸；必要时先转码。
pub fn image_data_uri(path: &str) -> Result<(String, u32, u32), String> {
    let metadata = regular_file_metadata(path, "图片")?;
    let ext = Path::new(path)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let ((w, h), conservative_raster_preview) = image_dimensions_for_read(path, &ext)?;
    let needs_scale = exceeds_preview_limit(w, h) || conservative_raster_preview || metadata.len() > MAX_IMAGE_BYTES;
    if !needs_webview_transcode(&ext) && !needs_scale {
        return Ok((data_uri(path)?, w, h));
    }

    // 非 macOS 上没有 ImageIO 可用 —— 原样返回，至少让前端拿到
    // 原始字节自己试试，而不是直接失败；已知过大的图则拒绝，避免
    // 把一个会膨胀成超大位图的文件交给 WebView。
    #[cfg(target_os = "macos")]
    {
        let (bytes, w, h) = convert_image_preview(path, "png", None)?;
        return Ok((
            format!(
                "data:image/png;base64,{}",
                base64::Engine::encode(&base64::engine::general_purpose::STANDARD, &bytes)
            ),
            w,
            h,
        ));
    }
    #[cfg(not(target_os = "macos"))]
    {
        if needs_scale {
            return Err(format!(
                "图片像素超过 {} 万限制，当前系统无法缩小预览",
                MAX_PREVIEW_PIXELS / 10_000
            ));
        }
        Ok((data_uri(path)?, w, h))
    }
}

fn image_dimensions_for_read(path: &str, ext: &str) -> Result<((u32, u32), bool), String> {
    let dimensions = image_size(path)?;
    #[cfg(target_os = "macos")]
    if (dimensions.0 == 0 || dimensions.1 == 0)
        && matches!(ext, "webp" | "avif" | "heic" | "heif" | "tif" | "tiff" | "ico")
    {
        // WebP/AVIF headers are intentionally not parsed here; ImageIO can
        // report their dimensions without rasterizing them. SVG is excluded
        // so vector data remains available to the WebView and onLoad fallback.
        if let Ok(probed) = sips_dimensions(path) {
            return Ok((probed, false));
        }
        // If ImageIO cannot report dimensions, force the preview path. Its
        // conservative sqrt(pixel-cap) bound prevents WebP from bypassing
        // the memory guard merely because its lightweight header is unknown.
        return Ok((dimensions, true));
    }
    #[cfg(not(target_os = "macos"))]
    let _ = ext;
    Ok((dimensions, false))
}

fn regular_file_metadata(path: &str, label: &str) -> Result<std::fs::Metadata, String> {
    let md = std::fs::metadata(path).map_err(|e| format!("{label}元信息读取失败：{e}"))?;
    if !md.is_file() {
        return Err(format!("{label}只支持读取普通文件"));
    }
    Ok(md)
}

fn image_metadata(path: &str, label: &str) -> Result<std::fs::Metadata, String> {
    let md = regular_file_metadata(path, label)?;
    if md.len() > MAX_IMAGE_BYTES {
        return Err(format!(
            "{label}超过 128MiB 上限（{} MiB）",
            md.len() / 1024 / 1024
        ));
    }
    Ok(md)
}

fn read_image_bytes(path: &str, label: &str) -> Result<Vec<u8>, String> {
    let md = image_metadata(path, label)?;
    let file = std::fs::File::open(path).map_err(|e| format!("{label}读取失败：{e}"))?;
    let mut bytes = Vec::with_capacity(md.len() as usize);
    file.take(MAX_IMAGE_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| format!("{label}读取失败：{e}"))?;
    if bytes.len() as u64 > MAX_IMAGE_BYTES {
        return Err(format!("{label}超过 128MiB 上限"));
    }
    Ok(bytes)
}

fn exceeds_preview_limit(width: u32, height: u32) -> bool {
    (width > 0 && height > 0 && u64::from(width).saturating_mul(u64::from(height)) > MAX_PREVIEW_PIXELS)
        || width.max(height) > MAX_PREVIEW_DIMENSION
}

fn validate_preview_dimensions(width: u32, height: u32, label: &str) -> Result<(), String> {
    if width == 0 || height == 0 {
        return Ok(());
    }
    if width.max(height) > MAX_PREVIEW_DIMENSION {
        return Err(format!(
            "{label}单边超过 {MAX_PREVIEW_DIMENSION}px 预览限制"
        ));
    }
    let pixels = u64::from(width).saturating_mul(u64::from(height));
    if pixels > MAX_PREVIEW_PIXELS {
        return Err(format!(
            "{label}像素超过 {} 万限制",
            MAX_PREVIEW_PIXELS / 10_000
        ));
    }
    Ok(())
}

fn preview_resize_limit_for_dimensions(width: u32, height: u32) -> Option<u32> {
    if width == 0 || height == 0 || !exceeds_preview_limit(width, height) {
        return None;
    }
    let pixels = u64::from(width).saturating_mul(u64::from(height)) as f64;
    let max_dimension = f64::from(width.max(height));
    let by_pixels = (max_dimension * (MAX_PREVIEW_PIXELS as f64 / pixels).sqrt())
        .floor()
        .max(1.0) as u32;
    Some(by_pixels.min(MAX_PREVIEW_DIMENSION).max(1))
}

/// Return a sips resize bound that keeps a decoded preview below the pixel cap.
#[cfg(target_os = "macos")]
fn preview_resize_limit(path: &str) -> Result<Option<u32>, String> {
    let (width, height) = image_size(path)?;
    let (width, height) = if width > 0 && height > 0 {
        (width, height)
    } else {
        // Some formats are not covered by the lightweight header probe. Ask
        // ImageIO before choosing a conservative fallback bound.
        sips_dimensions(path).unwrap_or((0, 0))
    };
    if width == 0 || height == 0 {
        return Ok(Some((MAX_PREVIEW_PIXELS as f64).sqrt().floor() as u32));
    }
    Ok(preview_resize_limit_for_dimensions(width, height))
}

/// 取图片的自然尺寸（不解码全图，只读文件头）。
pub fn image_size(path: &str) -> Result<(u32, u32), String> {
    use std::io::{Read, Seek, SeekFrom};
    regular_file_metadata(path, "图片")?;
    let file = std::fs::File::open(path).map_err(|e| format!("读文件失败：{e}"))?;
    let mut r = std::io::BufReader::new(file);
    let mut head = Vec::new();
    (&mut r).take(32).read_to_end(&mut head).map_err(|e| format!("读文件失败：{e}"))?;
    let b = &head;
    // PNG: 8 字节签名 + IHDR
    if b.len() > 24 && &b[..8] == b"\x89PNG\r\n\x1a\n" {
        let w = u32::from_be_bytes([b[16], b[17], b[18], b[19]]);
        let h = u32::from_be_bytes([b[20], b[21], b[22], b[23]]);
        return Ok((w, h));
    }
    // GIF
    if b.len() > 10 && (&b[..6] == b"GIF87a" || &b[..6] == b"GIF89a") {
        let w = u16::from_le_bytes([b[6], b[7]]) as u32;
        let h = u16::from_le_bytes([b[8], b[9]]) as u32;
        return Ok((w, h));
    }
    // BMP
    if b.len() > 26 && &b[..2] == b"BM" {
        let w = i32::from_le_bytes([b[18], b[19], b[20], b[21]]).unsigned_abs();
        let h = i32::from_le_bytes([b[22], b[23], b[24], b[25]]).unsigned_abs();
        return Ok((w, h));
    }
    // JPEG: 逐段跳到 SOFn —— 前面的 EXIF/ICC 段可能有好几 MB，跳过而不读
    if b.len() > 4 && b[0] == 0xFF && b[1] == 0xD8 {
        r.seek(SeekFrom::Start(2)).map_err(|e| format!("读文件失败：{e}"))?;
        return Ok(jpeg_size(&mut r).unwrap_or((0, 0)));
    }
    Ok((0, 0))
}

fn jpeg_size(r: &mut std::io::BufReader<std::fs::File>) -> Option<(u32, u32)> {
    use std::io::Read;
    loop {
        let mut ff = [0u8; 1];
        r.read_exact(&mut ff).ok()?;
        if ff[0] != 0xFF {
            continue;
        }
        let mut seg = [0u8; 3];
        r.read_exact(&mut seg).ok()?;
        let is_sof = matches!(seg[0],
            0xC0..=0xC3 | 0xC5..=0xC7 | 0xC9..=0xCB | 0xCD..=0xCF);
        if is_sof {
            let mut sof = [0u8; 5];
            r.read_exact(&mut sof).ok()?;
            let h = u16::from_be_bytes([sof[1], sof[2]]) as u32;
            let w = u16::from_be_bytes([sof[3], sof[4]]) as u32;
            return Some((w, h));
        }
        let len = u16::from_be_bytes([seg[1], seg[2]]) as i64;
        if len < 2 {
            return None;
        }
        r.seek_relative(len - 2).ok()?;
    }
}

/// HEIC/HEIF 转 JPEG —— 走 macOS 自带的 `sips`（ImageIO 的 CLI 前端）。
///
/// 🔴 为什么不用 objc2 直接绑 ImageIO：`sips` 本身就是系统 ImageIO 的
///    命令行封装，能力完全一致（HEIC 解码 + JPEG 重编码），但它随 macOS
///    一起存在、不需要额外编译 objc2 绑定，跨 Xcode 版本的 API 漂移风险为零。
///    WebView 对 HEIC 的支持随系统版本变化，所以这层转换不能省。
#[cfg(target_os = "macos")]
pub fn heic_to_jpeg(src: &str, quality: f64) -> Result<(Vec<u8>, u32, u32), String> {
    convert_image_preview(src, "jpeg", Some(quality))
        .map_err(|e| format!("sips 转换失败：{e}"))
}

/// 调 sips 并限时。
///
/// 🔴 调用方都是同步 Tauri 命令，sips 卡在一个坏文件上会一直占住
///    调用线程；超时后杀掉进程，把错误交还给用户。
#[cfg(target_os = "macos")]
fn run_sips(cmd: &mut std::process::Command) -> Result<std::process::Output, String> {
    use std::io::Read;
    use std::process::Stdio;
    const TIMEOUT: std::time::Duration = std::time::Duration::from_secs(60);

    let mut child = cmd
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("调用 sips 失败：{e}"))?;
    let deadline = std::time::Instant::now() + TIMEOUT;
    loop {
        if let Some(status) = child.try_wait().map_err(|e| format!("等待 sips 失败：{e}"))? {
            let mut stdout = Vec::new();
            let mut stderr = Vec::new();
            if let Some(mut pipe) = child.stdout.take() {
                let _ = pipe.read_to_end(&mut stdout);
            }
            if let Some(mut pipe) = child.stderr.take() {
                let _ = pipe.read_to_end(&mut stderr);
            }
            return Ok(std::process::Output { status, stdout, stderr });
        }
        if std::time::Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            return Err(format!("sips 超过 {} 秒未完成，已终止", TIMEOUT.as_secs()));
        }
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
}

#[cfg(target_os = "macos")]
fn sips_dimensions(path: &str) -> Result<(u32, u32), String> {
    let output = run_sips(
        std::process::Command::new("/usr/bin/sips")
            .arg("-g")
            .arg("pixelWidth")
            .arg("-g")
            .arg("pixelHeight")
            .arg(path),
    )?;
    if !output.status.success() {
        return Err(format!(
            "读取转换结果尺寸失败：{}",
            String::from_utf8_lossy(&output.stderr).trim()
        ));
    }
    let mut width = None;
    let mut height = None;
    for line in String::from_utf8_lossy(&output.stdout).lines() {
        let Some((key, value)) = line.split_once(':') else { continue };
        let Ok(value) = value.trim().parse::<u32>() else { continue };
        match key.trim() {
            "pixelWidth" => width = Some(value),
            "pixelHeight" => height = Some(value),
            _ => {}
        }
    }
    match (width, height) {
        (Some(width), Some(height)) if width > 0 && height > 0 => Ok((width, height)),
        _ => Err("转换结果缺少有效像素尺寸".into()),
    }
}

/// 非 macOS 上的占位。
#[cfg(not(target_os = "macos"))]
pub fn heic_to_jpeg(_src: &str, _q: f64) -> Result<(Vec<u8>, u32, u32), String> {
    Err("HEIC 转码仅在 macOS 可用".into())
}
/// PSD / PSB 里嵌的合成预览图。
///
/// 🔴 Photoshop 保存时会写一份缩略合成图（PSD 的 "Image Data" 段，
///    通常是 JPEG/RLE）。读它就能显示"文件长什么样"，成本极低。
///    但这是**合成结果**，不是分层编辑 —— 所以能力边界里说清了。
///    分层渲染需要完整解析图层与混合模式，那是另一件事。
pub fn psd_preview(path: &str) -> Result<(Vec<u8>, &'static str, u32, u32), String> {
    use std::io::{Read, Seek, SeekFrom};
    // 只读文件头与图像资源段：PSD/PSB 动辄上 GB，缩略图在文件开头
    let md = regular_file_metadata(path, "PSD 图片")?;
    let mut f = std::fs::File::open(path).map_err(|e| format!("读文件失败：{e}"))?;
    // 26 字节文件头 + 4 字节 COLOR MODE DATA 长度
    let mut head = Vec::new();
    (&mut f).take(30).read_to_end(&mut head).map_err(|e| format!("读文件失败：{e}"))?;
    if head.len() < 30 {
        return Err("PSD 文件太小，可能已损坏".into());
    }
    if &head[..4] != b"8BPS" {
        return Err("这不是 PSD 文件（缺 8BPS 签名）".into());
    }
    let cm_len = u32::from_be_bytes([head[26], head[27], head[28], head[29]]);

    let mut ir_len = [0u8; 4];
    f.seek(SeekFrom::Current(cm_len as i64))
        .and_then(|_| f.read_exact(&mut ir_len))
        .map_err(|_| "PSD 结构不完整（缺图像资源段）".to_string())?;
    let resource_len = u32::from_be_bytes(ir_len) as u64;
    if resource_len > MAX_IMAGE_BYTES {
        return Err("PSD 图像资源段超过 128MiB 上限或文件不完整".into());
    }
    let resource_start = f.stream_position().map_err(|e| format!("读文件位置失败：{e}"))?;
    let resource_end = resource_start
        .checked_add(resource_len)
        .ok_or_else(|| "PSD 图像资源段位置溢出".to_string())?;
    if resource_end > md.len() {
        return Err("PSD 图像资源段超过文件末尾".into());
    }
    let preview = psd_thumbnail(&mut f, resource_end)?
        .ok_or_else(|| "这个 PSD 里没有内嵌预览图（可能是未保存过的空文件，或被精简过）".to_string())?;
    if preview.0.len() as u64 > MAX_IMAGE_BYTES {
        return Err("PSD 预览结果超过 128MiB 上限".into());
    }
    validate_preview_dimensions(preview.2, preview.3, "PSD 预览")?;
    Ok(preview)
}

/// 在 IMAGE RESOURCES 段里流式找缩略图资源（ID 1036；1033 是更老的替代）。
///
/// 资源块：`8BIM` + ID(2) + Pascal 名字串（整体补齐到偶数）+ 长度(4) +
/// 数据（补齐到偶数）。缩略图数据前 28 字节是头：格式(4) 宽(4) 高(4)
/// 行字节数(4) 总字节数(4) JPEG 字节数(4) 位深(2) 平面数(2)。
fn psd_thumbnail(
    file: &mut std::fs::File,
    resource_end: u64,
) -> Result<Option<(Vec<u8>, &'static str, u32, u32)>, String> {
    use std::io::{Read, Seek, SeekFrom};

    loop {
        let record_start = file.stream_position().map_err(|e| format!("读文件位置失败：{e}"))?;
        if record_start >= resource_end || resource_end - record_start < 4 {
            return Ok(None);
        }

        let mut signature = [0u8; 4];
        file.read_exact(&mut signature).map_err(|e| format!("读 PSD 资源失败：{e}"))?;
        if &signature != b"8BIM" {
            return Ok(None);
        }
        let mut id_bytes = [0u8; 2];
        file.read_exact(&mut id_bytes).map_err(|e| format!("读 PSD 资源失败：{e}"))?;
        let id = u16::from_be_bytes(id_bytes);
        let mut name_len = [0u8; 1];
        file.read_exact(&mut name_len).map_err(|e| format!("读 PSD 资源失败：{e}"))?;
        file.seek(SeekFrom::Current(i64::from(name_len[0])))
            .map_err(|e| format!("跳过 PSD 资源名失败：{e}"))?;

        // The Pascal name and its padding are aligned using the absolute data offset.
        let data_length_pos = file.stream_position().map_err(|e| format!("读文件位置失败：{e}"))?;
        if data_length_pos % 2 != 0 {
            file.seek(SeekFrom::Current(1))
                .map_err(|e| format!("跳过 PSD 资源填充失败：{e}"))?;
        }
        let mut size_bytes = [0u8; 4];
        file.read_exact(&mut size_bytes).map_err(|e| format!("读 PSD 资源长度失败：{e}"))?;
        let size = u64::from(u32::from_be_bytes(size_bytes));
        let data_start = file.stream_position().map_err(|e| format!("读文件位置失败：{e}"))?;
        let data_end = data_start
            .checked_add(size)
            .ok_or_else(|| "PSD 资源位置溢出".to_string())?;
        if data_end > resource_end {
            return Ok(None);
        }

        if id == 1036 || id == 1033 {
            if size < 28 {
                file.seek(SeekFrom::Start(data_end))
                    .map_err(|e| format!("跳过 PSD 缩略图失败：{e}"))?;
            } else {
                let mut header = [0u8; 28];
                file.read_exact(&mut header).map_err(|e| format!("读 PSD 缩略图头失败：{e}"))?;
                let jpeg_len = u64::from(u32::from_be_bytes([header[20], header[21], header[22], header[23]]));
                if jpeg_len <= size - 28 && jpeg_len <= MAX_IMAGE_BYTES {
                    let mut jpeg = vec![0u8; jpeg_len as usize];
                    file.read_exact(&mut jpeg).map_err(|e| format!("读 PSD 缩略图失败：{e}"))?;
                    file.seek(SeekFrom::Start(data_end))
                        .map_err(|e| format!("跳过 PSD 缩略图尾部失败：{e}"))?;
                    if jpeg.starts_with(&[0xFF, 0xD8]) {
                        let width = u32::from_be_bytes([header[4], header[5], header[6], header[7]]);
                        let height = u32::from_be_bytes([header[8], header[9], header[10], header[11]]);
                        return Ok(Some((jpeg, "image/jpeg", width.max(1), height.max(1))));
                    }
                } else {
                    file.seek(SeekFrom::Start(data_end))
                        .map_err(|e| format!("跳过 PSD 缩略图失败：{e}"))?;
                }
            }
        } else {
            file.seek(SeekFrom::Start(data_end))
                .map_err(|e| format!("跳过 PSD 资源失败：{e}"))?;
        }

        let next_record = data_end
            .checked_add(size % 2)
            .ok_or_else(|| "PSD 资源位置溢出".to_string())?;
        if next_record > resource_end {
            return Ok(None);
        }
        file.seek(SeekFrom::Start(next_record))
            .map_err(|e| format!("跳过 PSD 资源填充失败：{e}"))?;
    }
}

/// HEIC 编码：把任意图片转成 HEIC。
///
/// 原版有 `macos_heic::{encode, convert, options}` —— 不只是解码，
/// 还能往回转。做这一步的价值：用户从 PSD/PNG 导出 HEIC 时，
/// Safari/iOS 生态里体积比 JPEG 小一半。
/// 临时目录守卫 —— 无论从哪个分支返回，目录都会被清掉。
///
/// 🔴 用 RAII 而不是手动 `remove_dir_all`：手动清理必然会漏掉某条
///    提前返回的路径，而转换失败恰恰是最需要清理的时候。
struct TempDir(PathBuf);
impl TempDir {
    fn new(tag: &str) -> std::io::Result<Self> {
        // 🔴 名字带随机后缀：只含 pid 的话，崩溃重启后 pid 可能被复用，
        //    残留旧目录会和这次撞名 —— 上次的半成品被当成本次输出。
        let d = std::env::temp_dir().join(format!(
            "oneomi-{tag}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        std::fs::create_dir_all(&d)?;
        Ok(Self(d))
    }
    fn path(&self) -> &Path {
        &self.0
    }
}
impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// 🔴 直接从源图编码：经 JPEG 中转会丢掉 alpha 通道，还多一次有损压缩。
#[cfg(target_os = "macos")]
pub fn to_heic(src: &str, quality: f64) -> Result<(Vec<u8>, u32, u32), String> {
    convert_image(src, "heic", Some(quality))
        .map_err(|e| format!("HEIC 编码失败（该系统可能不支持 HEIC 编码）：{e}"))
}

/// 图像格式转换（ImageIO/sips 能做的都算）。
///
/// 原版叫 `macos_heic::convert`，但实际能力不止 HEIC ——
/// HEIC/HEIF/AVIF 的编解码，以及 PNG/JPEG/TIFF/GIF 互转。
#[cfg(target_os = "macos")]
pub fn convert_image(src: &str, dst_format: &str, quality: Option<f64>) -> Result<(Vec<u8>, u32, u32), String> {
    convert_image_with_options(src, dst_format, quality, false)
}

#[cfg(target_os = "macos")]
fn convert_image_preview(
    src: &str,
    dst_format: &str,
    quality: Option<f64>,
) -> Result<(Vec<u8>, u32, u32), String> {
    convert_image_with_options(src, dst_format, quality, true)
}

#[cfg(target_os = "macos")]
fn convert_image_with_options(
    src: &str,
    dst_format: &str,
    quality: Option<f64>,
    preview: bool,
) -> Result<(Vec<u8>, u32, u32), String> {
    let fmt = dst_format.trim_start_matches('.').to_ascii_lowercase();
    let known = ["jpeg", "jpg", "png", "tiff", "gif", "heic", "heif", "avif", "bmp"];
    if !known.contains(&fmt.as_str()) {
        return Err(format!("不支持转成 .{fmt}（可用：{}）", known.join(", ")));
    }
    if preview { regular_file_metadata(src, "图片")?; } else { image_metadata(src, "图片")?; }
    let resize_limit = if preview { preview_resize_limit(src)? } else { None };

    // 🔴 目录名带随机后缀：只含 pid 的话，App 崩溃重启后 pid 可能被复用，
    //    残留的旧目录会和这次转换撞名 —— 上一次的半成品被当成本次输出。
    let dir = TempDir::new("conv").map_err(|e| e.to_string())?;
    let out = dir.path().join(format!("out.{fmt}"));

    let mut cmd = std::process::Command::new("/usr/bin/sips");
    cmd.arg("-s").arg("format").arg(&fmt);
    if let Some(q) = quality {
        if fmt == "jpeg" || fmt == "heic" || fmt == "heif" || fmt == "avif" {
            cmd.arg("-s").arg("formatOptions")
                .arg((q.clamp(0.1, 1.0) * 100.0).round().to_string());
        }
    }
    if let Some(limit) = resize_limit {
        cmd.arg("-Z").arg(limit.to_string());
    }
    let st = run_sips(cmd.arg(src).arg("--out").arg(&out))?;
    if !st.status.success() {
        return Err(format!(
            "转换失败：{}",
            String::from_utf8_lossy(&st.stderr).lines().next().unwrap_or("未知原因")
        ));
    }
    let bytes = read_image_bytes(&out.to_string_lossy(), "转换结果")?;
    let (w, h) = match image_size(&out.to_string_lossy()) {
        Ok((w, h)) if w > 0 && h > 0 => (w, h),
        _ => sips_dimensions(&out.to_string_lossy())?,
    };
    if preview {
        validate_preview_dimensions(w, h, "转换结果")?;
    }
    Ok((bytes, w, h))
}

#[cfg(not(target_os = "macos"))]
pub fn to_heic(_s: &str, _q: f64) -> Result<(Vec<u8>, u32, u32), String> {
    Err("HEIC 编码仅在 macOS 可用".into())
}
#[cfg(not(target_os = "macos"))]
pub fn convert_image(_s: &str, _f: &str, _q: Option<f64>) -> Result<(Vec<u8>, u32, u32), String> {
    Err("图像转换仅在 macOS 可用".into())
}

/// 相机 RAW：走 ImageIO 的原始解码器。
///
/// 原版有 RawView。macOS 自带 RAW 解码（CR2/CR3/NEF/ARW/DNG/RAF/ORF…），
/// 我们不重复实现，只调系统。
#[cfg(target_os = "macos")]
pub fn raw_preview(src: &str) -> Result<(Vec<u8>, u32, u32), String> {
    match convert_image_preview(src, "jpeg", None) {
        Ok(result) => Ok(result),
        Err(error) if error.contains("128MiB") || error.contains("普通文件") => Err(error),
        Err(error) => Err(format!(
            "系统解不了这个 RAW 文件（格式太新或相机型号未支持）：{error}"
        )),
    }
}

#[cfg(not(target_os = "macos"))]
pub fn raw_preview(_s: &str) -> Result<(Vec<u8>, u32, u32), String> {
    Err("RAW 解码仅在 macOS 可用".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn removed_previews_explain_themselves_instead_of_falling_to_hex() {
        // 三维只保留 PLY、CAD 只保留 STEP/BREP、归档只保留 ZIP。
        // 其余曾经有预览的扩展名必须落到 unsupported，不能掉进 binary/code。
        for ext in [
            "glb", "gltf", "obj", "stl", "dwg", "dxf", "tar", "gz", "tgz", "skp", "cdr",
            "iges", "igs",
        ] {
            assert_eq!(classify(ext, "application/octet-stream", false), "unsupported", "{ext}");
        }
    }

    #[test]
    fn supported_formats_keep_their_viewer_kind() {
        for (ext, kind) in [("zip", "archive"), ("epub", "epub"), ("doc", "docx"), ("ppt", "pptx"), ("ply", "model3d"), ("step", "cad"), ("stp", "cad"), ("brep", "cad"), ("brp", "cad"), ("mp4", "video")] {
            assert_eq!(classify(ext, &guess_mime(&format!("file.{ext}")), false), kind, "{ext}");
        }
    }

    fn temp_file(name: &str, bytes: &[u8]) -> (TempDir, String) {
        let dir = TempDir::new(&format!("test-{name}")).unwrap();
        let path = dir.path().join(name);
        std::fs::write(&path, bytes).unwrap();
        (dir, path.to_string_lossy().into_owned())
    }

    fn resource(id: u16, name: &[u8], data: &[u8]) -> Vec<u8> {
        let mut b = b"8BIM".to_vec();
        b.extend_from_slice(&id.to_be_bytes());
        b.push(name.len() as u8);
        b.extend_from_slice(name);
        if (1 + name.len()) % 2 == 1 {
            b.push(0);
        }
        b.extend_from_slice(&(data.len() as u32).to_be_bytes());
        b.extend_from_slice(data);
        if data.len() % 2 == 1 {
            b.push(0);
        }
        b
    }

    #[test]
    fn psd_shorter_than_its_header_is_an_error_not_a_panic() {
        let mut bytes = b"8BPS".to_vec();
        bytes.resize(28, 0);
        let (_dir, path) = temp_file("short.psd", &bytes);
        assert_eq!(psd_preview(&path).unwrap_err(), "PSD 文件太小，可能已损坏");
    }

    #[test]
    fn psd_thumbnail_is_found_after_other_resources() {
        let jpeg = [0xFF, 0xD8, 0xFF, 0xD9, 0x01];
        let mut thumb = Vec::new();
        for v in [1u32, 640, 480, 1920, 921_600, jpeg.len() as u32] {
            thumb.extend_from_slice(&v.to_be_bytes());
        }
        thumb.extend_from_slice(&24u16.to_be_bytes());
        thumb.extend_from_slice(&1u16.to_be_bytes());
        thumb.extend_from_slice(&jpeg);

        let mut ir = resource(1005, b"", b"abc");
        ir.extend(resource(1036, b"ab", &thumb));
        let mut psd = b"8BPS".to_vec();
        psd.resize(26, 0);
        psd.extend_from_slice(&0u32.to_be_bytes());
        psd.extend_from_slice(&(ir.len() as u32).to_be_bytes());
        psd.extend_from_slice(&ir);
        psd.extend_from_slice(&[0u8; 64]);
        let (_dir, path) = temp_file("thumb.psd", &psd);

        assert_eq!(psd_preview(&path).unwrap(), (jpeg.to_vec(), "image/jpeg", 640, 480));
        std::fs::OpenOptions::new()
            .write(true)
            .open(&path)
            .unwrap()
            .set_len(MAX_IMAGE_BYTES + 1)
            .unwrap();
        assert_eq!(psd_preview(&path).unwrap(), (jpeg.to_vec(), "image/jpeg", 640, 480));
    }

    #[test]
    fn jpeg_size_skips_large_segments_before_sof() {
        let mut jpeg = vec![0xFF, 0xD8, 0xFF, 0xE1, 0xFF, 0xFF];
        jpeg.resize(jpeg.len() + 0xFFFF - 2, 0);
        jpeg.extend_from_slice(&[0xFF, 0xC0, 0x00, 0x11, 0x08, 0x01, 0xE0, 0x02, 0x80]);
        let (_dir, path) = temp_file("a.jpg", &jpeg);
        assert_eq!(image_size(&path).unwrap(), (640, 480));
    }

    #[test]
    fn psd_thumbnail_survives_odd_length_names_and_odd_sized_blocks() {
        // Pascal 名字与数据长度都是奇数时最容易错位：补齐规则必须按
        // 数据起点的奇偶算，否则整块偏移一字节，后面字段全乱。
        let jpeg = [0xFF, 0xD8, 0xFF, 0xD9, 0x02];
        let mut thumb = Vec::new();
        for v in [1u32, 1024, 768, 3072, 3_145_728, jpeg.len() as u32] {
            thumb.extend_from_slice(&v.to_be_bytes());
        }
        thumb.extend_from_slice(&24u16.to_be_bytes());
        thumb.extend_from_slice(&1u16.to_be_bytes());
        thumb.extend_from_slice(&jpeg);

        // 前置两个奇长度的干扰资源 + 一个奇数名字的缩略图资源
        let mut ir = resource(1005, b"a", b"xyz");
        ir.extend(resource(1005, b"abc", b"1"));
        ir.extend(resource(1036, b"xyz", &thumb));
        let mut psd = b"8BPS".to_vec();
        psd.resize(26, 0);
        psd.extend_from_slice(&0u32.to_be_bytes());
        psd.extend_from_slice(&(ir.len() as u32).to_be_bytes());
        psd.extend_from_slice(&ir);
        psd.extend_from_slice(&[0u8; 64]);
        let (_dir, path) = temp_file("pad.psd", &psd);

        assert_eq!(psd_preview(&path).unwrap(), (jpeg.to_vec(), "image/jpeg", 1024, 768));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn to_heic_keeps_alpha() {
        let icon = concat!(env!("CARGO_MANIFEST_DIR"), "/icons/32x32.png");
        let (heic, w, h) = to_heic(icon, 0.8).unwrap();
        assert_eq!((w, h), (32, 32));
        let (_dir, path) = temp_file("out.heic", &heic);
        let out = std::process::Command::new("/usr/bin/sips")
            .args(["-g", "hasAlpha", &path])
            .output()
            .unwrap();
        assert!(String::from_utf8_lossy(&out.stdout).contains("hasAlpha: yes"));
        let (uri, width, height) = image_data_uri(&path).unwrap();
        assert!(uri.starts_with("data:image/png;base64,"));
        assert_eq!((width, height), (32, 32));
    }

    /// WebView 解不了的图片格式要转成 PNG —— 而且转完必须带**真实**尺寸。
    ///
    /// 🔴 尺寸是从转出来的 PNG 上读的，不是源文件：image_size 只认
    ///    PNG/GIF/BMP/JPEG，TIFF/ICO 走它只会得到 0×0 —— 界面上的
    ///    「适应窗口」就会按 0 算，缩放直接失灵。
    #[cfg(target_os = "macos")]
    #[test]
    fn tiff_and_ico_are_transcoded_to_png_with_real_size() {
        let icon = concat!(env!("CARGO_MANIFEST_DIR"), "/icons/32x32.png");
        let dir = TempDir::new("test-transcode").unwrap();

        // PNG → TIFF / ICO / BMP，再用这些文件走 image_data_uri
        for (ext, source_ext) in [("tiff", "tiff"), ("ico", "ico"), ("bmp", "bmp")] {
            let src = dir.path().join(format!("src.{source_ext}"));
            let status = std::process::Command::new("/usr/bin/sips")
                .args(["-s", "format", ext, icon, "--out"])
                .arg(&src)
                .output()
                .unwrap();
            assert!(status.status.success(), "sips 生成 .{ext} 失败");

            assert!(needs_webview_transcode(ext), ".{ext} 应当被转码");
            let (uri, w, h) = image_data_uri(&src.to_string_lossy()).unwrap();
            assert!(uri.starts_with("data:image/png;base64,"), ".{ext} 转出来应是 PNG");
            assert_eq!((w, h), (32, 32), ".{ext} 转码后尺寸不对：{w}×{h}");
        }
    }

    /// 已经能直接显示的格式不该被多转一道 —— 保持原字节与原 MIME。
    #[test]
    fn png_is_not_transcoded() {
        assert!(!needs_webview_transcode("png"));
        assert!(!needs_webview_transcode("jpg"));
        assert!(!needs_webview_transcode("gif"));
        assert!(!needs_webview_transcode("webp"));
        assert!(!needs_webview_transcode("svg"));
    }

    #[test]
    fn heic_is_transcoded_for_webview_and_image_reads_are_capped() {
        assert!(needs_webview_transcode("heic"));
        assert!(needs_webview_transcode("heif"));

        let dir = TempDir::new("test-image-limits").unwrap();
        let oversized = dir.path().join("oversized.png");
        std::fs::File::create(&oversized)
            .unwrap()
            .set_len(MAX_IMAGE_BYTES + 1)
            .unwrap();
        let error = data_uri(&oversized.to_string_lossy()).unwrap_err();
        assert!(error.contains("128MiB"), "unexpected error: {error}");

        let directory_error = image_size(&dir.path().to_string_lossy()).unwrap_err();
        assert!(directory_error.contains("普通文件"), "unexpected error: {directory_error}");
    }

    #[cfg(unix)]
    #[test]
    fn probe_rejects_fifo_but_follows_symlink_to_regular_file() {
        let dir = TempDir::new("test-probe-fifo").unwrap();
        let fifo = dir.path().join("pipe");
        let cpath = std::ffi::CString::new(fifo.to_string_lossy().as_bytes()).unwrap();
        assert_eq!(unsafe { libc::mkfifo(cpath.as_ptr(), 0o600) }, 0);
        let err = probe(&fifo.to_string_lossy()).unwrap_err();
        assert!(err.contains("普通文件"), "unexpected error: {err}");

        let real = dir.path().join("real.txt");
        std::fs::write(&real, b"hello").unwrap();
        let link = dir.path().join("link.txt");
        std::os::unix::fs::symlink(&real, &link).unwrap();
        assert_eq!(probe(&link.to_string_lossy()).unwrap()["kind"], "code");
    }

    #[test]
    fn preview_pixel_limit_is_conservative() {
        assert!(!exceeds_preview_limit(4000, 3000));
        assert!(!exceeds_preview_limit(6000, 4000));
        assert!(exceeds_preview_limit(6000, 4001));
        assert!(validate_preview_dimensions(6000, 4000, "测试").is_ok());
        assert!(validate_preview_dimensions(6000, 4001, "测试").is_err());
        assert!(validate_preview_dimensions(MAX_PREVIEW_DIMENSION + 1, 1, "测试").is_err());
    }

    #[test]
    fn preview_resize_limit_respects_pixel_boundary() {
        assert_eq!(preview_resize_limit_for_dimensions(6000, 4000), None);
        assert!(preview_resize_limit_for_dimensions(6000, 4001).is_some());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn image_conversion_keeps_resolution_while_preview_is_bounded() {
        let icon = concat!(env!("CARGO_MANIFEST_DIR"), "/icons/32x32.png");
        let dir = TempDir::new("test-preview-vs-export").unwrap();
        let source = dir.path().join("wide.png");
        let output = std::process::Command::new("/usr/bin/sips")
            .args(["-z", "2", "10000", icon, "--out"])
            .arg(&source).output().unwrap();
        assert!(output.status.success());
        let source = source.to_string_lossy();
        let (_, width, height) = convert_image(&source, "png", None).unwrap();
        assert_eq!((width, height), (10000, 2));
        let (_, width, height) = image_data_uri(&source).unwrap();
        assert!(width <= MAX_PREVIEW_DIMENSION && height > 0);
        assert_eq!(image_size(&source).unwrap(), (10000, 2));

        let large_source = dir.path().join("large-source.png");
        std::fs::copy(icon, &large_source).unwrap();
        std::fs::OpenOptions::new().write(true).open(&large_source).unwrap()
            .set_len(MAX_IMAGE_BYTES + 1).unwrap();
        let large_source = large_source.to_string_lossy();
        assert_eq!(image_size(&large_source).unwrap(), (32, 32));
        let (_, width, height) = image_data_uri(&large_source).unwrap();
        assert_eq!((width, height), (32, 32));
    }
}
