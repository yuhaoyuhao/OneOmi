// HTML 资源内联 —— 对应原版的 read_html_inlined / inline_html_assets /
// read_html_source。
//
// 🔴 为什么需要这一步：用户双击一个 HTML 文件时，它旁边的
//    `images/logo.png`、同目录的 CSS、WebFont 全都是**相对路径**。
//    如果直接塞进 iframe，WebView 会用自己的工作目录去解析相对路径，
//    结果是「图裂了、样式没了」—— 而用户看到的本该是完整的页面。
//
//    做法是把这些本地资源转成 data URI 内联进去，让 HTML 自包含。
//    这也是原版的能力：它有 read_html_inlined 这个命令。

use serde_json::{json, Value};
use std::collections::HashSet;
use std::ops::Range;
use std::path::{Path, PathBuf};

/// 单个资源的上限。整页 HTML 内联后要能塞进内存，
/// 太大反而会让 iframe 卡住。
const MAX_ASSET: u64 = 32 * 1024 * 1024;
const MAX_TOTAL: u64 = 96 * 1024 * 1024;
const MAX_HTML: u64 = 64 * 1024 * 1024;
const MAX_CSS_DEPTH: usize = 8;

#[derive(Default)]
struct InlineState {
    encoded_total: u64,
    bytes: u64,
    inlined: u32,
}

struct LoadedAsset {
    uri: String,
    source_bytes: u64,
    encoded_bytes: u64,
    inlined: u32,
    skipped: u32,
}

struct CssResult {
    text: String,
    source_bytes: u64,
    inlined: u32,
    skipped: u32,
}

struct CssRef {
    range: Range<usize>,
}

fn is_remote(url: &str) -> bool {
    let u = url.trim().to_ascii_lowercase();
    u.starts_with("http://")
        || u.starts_with("https://")
        || u.starts_with("//")
        || u.starts_with("data:")
        || u.starts_with("blob:")
        || u.starts_with("file:")
        || u.starts_with("ftp:")
        || u.starts_with("ws:")
        || u.starts_with("wss:")
        || u.starts_with("about:")
        || u.starts_with("javascript:")
        || u.starts_with("mailto:")
        || u.starts_with("tel:")
        || u.starts_with("#")
        || u.is_empty()
}

fn remote_counts_as_skipped(url: &str) -> bool {
    let u = url.trim().to_ascii_lowercase();
    u.starts_with("http://")
        || u.starts_with("https://")
        || u.starts_with("//")
        || u.starts_with("blob:")
        || u.starts_with("file:")
        || u.starts_with("ftp:")
        || u.starts_with("ws:")
        || u.starts_with("wss:")
}

/// 把 HTML 里的本地资源内联成 data URI。
///
/// 返回 `{ html, inlined, skipped, bytes }`。
pub fn inline_html(path: &str) -> Result<Value, String> {
    let meta = std::fs::metadata(path).map_err(|e| format!("读元信息失败：{e}"))?;
    if !meta.is_file() {
        return Err("HTML 只支持读取普通文件".into());
    }
    if meta.len() > MAX_HTML {
        return Err(format!(
            "HTML 文件超过 64MB 上限（{} MB）",
            meta.len() / 1024 / 1024
        ));
    }
    // metadata 与 open 之间文件可能被替换，实际读取也要截断在硬上限内。
    use std::io::Read;
    let file = std::fs::File::open(path).map_err(|e| format!("读文件失败：{e}"))?;
    let mut raw = Vec::new();
    file.take(MAX_HTML + 1)
        .read_to_end(&mut raw)
        .map_err(|e| format!("读文件失败：{e}"))?;
    if raw.len() as u64 > MAX_HTML {
        return Err("HTML 文件超过 64MB 上限".into());
    }
    let html = crate::store::decode_text_bytes(&raw);
    let base = Path::new(path)
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(Path::new("."))
        .canonicalize()
        .map_err(|e| format!("解析 HTML 所在目录失败：{e}"))?;

    let mut state = InlineState::default();
    let mut skipped = find_attr_values_with_tag(&html, "srcset").len() as u32;

    // HTML 属性、<style> 内容与 style 属性里的 CSS 资源都按原位处理。
    let mut spans: Vec<Range<usize>> = ["src", "href", "poster", "data", "xlink:href"]
        .into_iter()
        .flat_map(|attr| {
            find_attr_values_with_tag(&html, attr)
                .into_iter()
                .filter_map(move |(span, tag)| {
                    if attr != "href" || matches!(tag.as_str(), "link" | "use" | "image") {
                        Some(span)
                    } else {
                        // Navigational links are not dependencies of the displayed page.
                        None
                    }
                })
                .collect::<Vec<_>>()
        })
        .chain(find_css_urls(&html))
        .collect();
    spans.sort_by_key(|r| r.start);

    let mut out = String::with_capacity(html.len());
    let mut copied = 0usize;
    let mut active_css = HashSet::new();
    for span in spans {
        if span.start < copied {
            continue;
        }
        let target = &html[span.clone()];
        if is_remote(target) {
            if remote_counts_as_skipped(target) {
                skipped += 1;
            }
            continue;
        }
        if state.encoded_total >= MAX_TOTAL {
            skipped += 1;
            continue;
        }
        let Some(asset) = load_asset(&base, &base, target, 0, &mut active_css) else {
            skipped += 1;
            continue;
        };
        if asset.encoded_bytes > MAX_ASSET
            || asset.encoded_bytes > MAX_TOTAL.saturating_sub(state.encoded_total)
        {
            skipped += 1;
            continue;
        }
        out.push_str(&html[copied..span.start]);
        out.push_str(&asset.uri);
        copied = span.end;
        state.bytes = state.bytes.saturating_add(asset.source_bytes);
        state.encoded_total = state.encoded_total.saturating_add(asset.encoded_bytes);
        state.inlined = state.inlined.saturating_add(asset.inlined);
        skipped = skipped.saturating_add(asset.skipped);
    }
    out.push_str(&html[copied..]);

    Ok(json!({
        "html": out,
        "inlined": state.inlined,
        "skipped": skipped,
        "bytes": state.bytes,
        "selfContained": skipped == 0,
    }))
}

/// 读一个本地资源并编码成 data URI。
///
/// 🔴 HTML 是外来内容：只认 HTML 所在目录（含子目录）里、扩展名在
///    `mime_for` 白名单内的文件。绝对路径、`../` 越界、指向目录外的
///    符号链接一律拒绝，否则打开一个网页就能把任意本地文件内联出去。
fn load_asset(
    root: &Path,
    base_dir: &Path,
    target: &str,
    depth: usize,
    active_css: &mut HashSet<PathBuf>,
) -> Option<LoadedAsset> {
    let clean = target.trim().split(['?', '#']).next().unwrap_or("");
    let decoded = match urlencoding::decode(clean) {
        Ok(value) => value.into_owned(),
        Err(_) => clean.to_string(),
    };
    let rel = Path::new(&decoded);
    if clean.is_empty() || rel.is_absolute() {
        return None;
    }
    let mime = mime_for(rel)?;
    let abs = base_dir.join(rel).canonicalize().ok()?;
    if !abs.starts_with(root) {
        return None;
    }
    let st = std::fs::metadata(&abs).ok()?;
    if !st.is_file() || st.len() > MAX_ASSET {
        return None;
    }
    if mime == "text/css" {
        if depth >= MAX_CSS_DEPTH || active_css.contains(&abs) {
            return None;
        }
        let bytes = std::fs::read(&abs).ok()?;
        if bytes.len() as u64 > MAX_ASSET {
            return None;
        }
        let text = std::str::from_utf8(&bytes).ok()?.to_string();
        active_css.insert(abs.clone());
        let nested = inline_css(
            &text,
            abs.parent().unwrap_or(root),
            root,
            depth + 1,
            active_css,
        );
        active_css.remove(&abs);
        let nested = nested?;
        let uri = data_uri(mime, nested.text.as_bytes());
        if uri.len() as u64 > MAX_ASSET {
            return None;
        }
        return Some(LoadedAsset {
            encoded_bytes: uri.len() as u64,
            uri,
            source_bytes: (bytes.len() as u64).saturating_add(nested.source_bytes),
            inlined: 1u32.saturating_add(nested.inlined),
            skipped: nested.skipped,
        });
    }

    if is_media_image(mime) {
        let (uri, _, _) = crate::media::image_data_uri(&abs.to_string_lossy()).ok()?;
        if uri.len() as u64 > MAX_ASSET {
            return None;
        }
        return Some(LoadedAsset {
            encoded_bytes: uri.len() as u64,
            uri,
            source_bytes: st.len(),
            inlined: 1,
            skipped: 0,
        });
    }

    let bytes = std::fs::read(&abs).ok()?;
    if bytes.len() as u64 > MAX_ASSET {
        return None;
    }
    let uri = data_uri(mime, &bytes);
    if uri.len() as u64 > MAX_ASSET {
        return None;
    }
    Some(LoadedAsset {
        encoded_bytes: uri.len() as u64,
        uri,
        source_bytes: bytes.len() as u64,
        inlined: 1,
        skipped: 0,
    })
}

fn inline_css(
    css: &str,
    css_dir: &Path,
    root: &Path,
    depth: usize,
    active_css: &mut HashSet<PathBuf>,
) -> Option<CssResult> {
    let mut out = String::with_capacity(css.len());
    let mut copied = 0usize;
    let mut source_bytes = 0u64;
    let mut inlined = 0u32;
    let mut skipped = 0u32;

    for css_ref in find_css_refs(css) {
        let span = css_ref.range;
        if span.start < copied {
            continue;
        }
        if out
            .len()
            .saturating_add(span.start.saturating_sub(copied))
            > MAX_ASSET as usize
        {
            return None;
        }
        out.push_str(&css[copied..span.start]);
        let target = &css[span.clone()];
        if is_remote(target) {
            out.push_str(target);
            if remote_counts_as_skipped(target) {
                skipped += 1;
            }
            copied = span.end;
            continue;
        }
        let Some(asset) = load_asset(root, css_dir, target, depth, active_css) else {
            out.push_str(target);
            skipped += 1;
            copied = span.end;
            continue;
        };
        if out.len().saturating_add(asset.encoded_bytes as usize) > MAX_ASSET as usize {
            return None;
        }
        out.push_str(&asset.uri);
        copied = span.end;
        source_bytes = source_bytes.saturating_add(asset.source_bytes);
        inlined = inlined.saturating_add(asset.inlined);
        skipped = skipped.saturating_add(asset.skipped);
    }
    if out
        .len()
        .saturating_add(css.len().saturating_sub(copied))
        > MAX_ASSET as usize
    {
        return None;
    }
    out.push_str(&css[copied..]);
    Some(CssResult {
        text: out,
        source_bytes,
        inlined,
        skipped,
    })
}

fn data_uri(mime: &str, bytes: &[u8]) -> String {
    format!(
        "data:{mime};base64,{}",
        base64::Engine::encode(&base64::engine::general_purpose::STANDARD, bytes)
    )
}

fn is_media_image(mime: &str) -> bool {
    matches!(
        mime,
        "image/png"
            | "image/jpeg"
            | "image/gif"
            | "image/webp"
            | "image/avif"
            | "image/x-icon"
            | "image/bmp"
            | "image/tiff"
            | "image/heic"
    )
}

/// Case-insensitive ASCII search without allocating a lower-case copy of the
/// complete HTML document.  Attribute names, tags, and CSS keywords are all
/// ASCII; non-ASCII bytes are compared unchanged.
fn find_ascii_ignore_case(haystack: &str, needle: &[u8], from: usize) -> Option<usize> {
    let bytes = haystack.as_bytes();
    if needle.is_empty() {
        return (from <= bytes.len()).then_some(from);
    }
    if from > bytes.len() || needle.len() > bytes.len().saturating_sub(from) {
        return None;
    }
    for start in from..=bytes.len() - needle.len() {
        if bytes[start..start + needle.len()]
            .iter()
            .zip(needle)
            .all(|(left, right)| left.eq_ignore_ascii_case(right))
        {
            return Some(start);
        }
    }
    None
}

#[derive(Clone, Copy)]
struct HtmlTag {
    end: usize,
    name_start: usize,
    name_end: usize,
    closing: bool,
}

fn find_html_tags(html: &str) -> Vec<HtmlTag> {
    let bytes = html.as_bytes();
    let mut tags = Vec::new();
    let mut from = 0usize;
    while from < bytes.len() {
        if bytes[from] != b'<' {
            from += 1;
            continue;
        }
        if bytes[from..].starts_with(b"<!--") {
            from = find_ascii_ignore_case(html, b"-->", from + 4)
                .map(|end| end + 3)
                .unwrap_or(bytes.len());
            continue;
        }
        let mut name_start = from + 1;
        let closing = bytes.get(name_start) == Some(&b'/');
        if closing {
            name_start += 1;
        }
        if !bytes
            .get(name_start)
            .copied()
            .map(is_tag_name_start)
            .unwrap_or(false)
        {
            from += 1;
            continue;
        }
        let mut name_end = name_start + 1;
        while bytes
            .get(name_end)
            .copied()
            .map(is_tag_name_byte)
            .unwrap_or(false)
        {
            name_end += 1;
        }
        let Some(end) = find_tag_end(bytes, from) else {
            break;
        };
        let tag = HtmlTag {
            end,
            name_start,
            name_end,
            closing,
        };
        tags.push(tag);
        let name = html[name_start..name_end].to_ascii_lowercase();
        from = end;
        if !closing && matches!(name.as_str(), "script" | "style") {
            from = find_closing_tag(html, from, &name).unwrap_or(bytes.len());
        }
    }
    tags
}

fn find_tag_end(bytes: &[u8], start: usize) -> Option<usize> {
    let mut quote = None;
    for i in start + 1..bytes.len() {
        match quote {
            Some(q) if bytes[i] == q => quote = None,
            Some(_) => {}
            None if bytes[i] == b'"' || bytes[i] == b'\'' => quote = Some(bytes[i]),
            None if bytes[i] == b'>' => return Some(i + 1),
            None => {}
        }
    }
    None
}

fn find_closing_tag(html: &str, from: usize, name: &str) -> Option<usize> {
    let needle = format!("</{name}");
    let mut cursor = from;
    while let Some(start) = find_ascii_ignore_case(html, needle.as_bytes(), cursor) {
        let after = start + needle.len();
        if html
            .as_bytes()
            .get(after)
            .copied()
            .map(|b| b.is_ascii_whitespace() || b == b'>' || b == b'/')
            .unwrap_or(false)
        {
            return Some(start);
        }
        cursor = after;
    }
    None
}

fn is_tag_name_start(byte: u8) -> bool {
    byte.is_ascii_alphabetic()
}

fn is_tag_name_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || byte == b'-' || byte == b':'
}

fn is_attr_name_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b':' | b'.')
}

fn tag_attributes(html: &str, tag: HtmlTag) -> Vec<(String, Range<usize>)> {
    if tag.closing {
        return Vec::new();
    }
    let bytes = html.as_bytes();
    let limit = tag.end.saturating_sub(1);
    let mut cursor = tag.name_end;
    let mut attrs = Vec::new();
    while cursor < limit {
        while cursor < limit
            && (bytes[cursor].is_ascii_whitespace() || bytes[cursor] == b'/')
        {
            cursor += 1;
        }
        let name_start = cursor;
        while cursor < limit && is_attr_name_byte(bytes[cursor]) {
            cursor += 1;
        }
        if name_start == cursor {
            cursor += 1;
            continue;
        }
        let name = html[name_start..cursor].to_ascii_lowercase();
        while cursor < limit && bytes[cursor].is_ascii_whitespace() {
            cursor += 1;
        }
        if cursor >= limit || bytes[cursor] != b'=' {
            continue;
        }
        cursor += 1;
        while cursor < limit && bytes[cursor].is_ascii_whitespace() {
            cursor += 1;
        }
        if cursor >= limit {
            break;
        }
        let range = match bytes[cursor] {
            q @ (b'"' | b'\'') => {
                let start = cursor + 1;
                cursor = start;
                while cursor < limit && bytes[cursor] != q {
                    cursor += 1;
                }
                if cursor >= limit {
                    break;
                }
                let range = start..cursor;
                cursor += 1;
                range
            }
            _ => {
                let start = cursor;
                while cursor < limit
                    && !bytes[cursor].is_ascii_whitespace()
                    && bytes[cursor] != b'>'
                {
                    cursor += 1;
                }
                let mut end = cursor;
                if end == limit && end > start && bytes[end - 1] == b'/' {
                    end -= 1;
                }
                start..end
            }
        };
        if !range.is_empty() {
            attrs.push((name, range));
        }
    }
    attrs
}

fn find_attr_values_with_tag(html: &str, attr: &str) -> Vec<(Range<usize>, String)> {
    let wanted = attr.to_ascii_lowercase();
    find_html_tags(html)
        .into_iter()
        .flat_map(|tag| {
            let tag_name = html[tag.name_start..tag.name_end].to_ascii_lowercase();
            tag_attributes(html, tag)
                .into_iter()
                .filter(|(name, range)| name == &wanted && !range.is_empty())
                .map(move |(_, range)| (range, tag_name.clone()))
        })
        .collect()
}

/// 找出 HTML 真实 CSS 上下文里的 `url(...)` / `@import` 值。
fn find_css_urls(html: &str) -> Vec<Range<usize>> {
    let mut out = Vec::new();
    for tag in find_html_tags(html) {
        if tag.closing {
            continue;
        }
        for (name, range) in tag_attributes(html, tag) {
            if name == "style" {
                for css_ref in find_css_refs(&html[range.clone()]) {
                    out.push(
                        (range.start + css_ref.range.start)..(range.start + css_ref.range.end),
                    );
                }
            }
        }
        let name = html[tag.name_start..tag.name_end].to_ascii_lowercase();
        if name == "style" {
            let from = tag.end;
            let to = find_closing_tag(html, from, "style").unwrap_or(html.len());
            for css_ref in find_css_refs(&html[from..to]) {
                out.push((from + css_ref.range.start)..(from + css_ref.range.end));
            }
        }
    }
    out.sort_by_key(|range| (range.start, range.end));
    out.dedup_by(|left, right| left.start == right.start && left.end == right.end);
    out
}

fn find_css_refs(css: &str) -> Vec<CssRef> {
    let bytes = css.as_bytes();
    let mut refs = Vec::new();
    let mut cursor = 0usize;
    while cursor < bytes.len() {
        if bytes[cursor..].starts_with(b"/*") {
            cursor = find_ascii_ignore_case(css, b"*/", cursor + 2)
                .map(|end| end + 2)
                .unwrap_or(bytes.len());
            continue;
        }
        if bytes[cursor] == b'"' || bytes[cursor] == b'\'' {
            cursor = skip_css_string(bytes, cursor).unwrap_or(bytes.len());
            continue;
        }
        if bytes[cursor..].len() >= 4
            && bytes[cursor..cursor + 4]
                .iter()
                .zip(b"url(")
                .all(|(left, right)| left.eq_ignore_ascii_case(right))
            && (cursor == 0 || !is_css_ident_byte(bytes[cursor - 1]))
        {
            if let Some((range, end)) = parse_css_url(css, cursor) {
                refs.push(CssRef { range });
                cursor = end;
                continue;
            }
        }
        if bytes[cursor] == b'@'
            && bytes[cursor..].len() >= 7
            && bytes[cursor + 1..cursor + 7]
                .iter()
                .zip(b"import")
                .all(|(left, right)| left.eq_ignore_ascii_case(right))
            && (cursor + 7 == bytes.len() || !is_css_ident_byte(bytes[cursor + 7]))
        {
            let start = skip_css_space_and_comments(bytes, cursor + 7);
            if let Some(q @ (b'"' | b'\'')) = bytes.get(start).copied() {
                if let Some((range, end)) = parse_css_quoted(bytes, start, q) {
                    refs.push(CssRef { range });
                    cursor = end;
                    continue;
                }
            }
        }
        cursor += 1;
    }
    refs.sort_by_key(|css_ref| (css_ref.range.start, css_ref.range.end));
    refs.dedup_by(|left, right| {
        left.range.start == right.range.start && left.range.end == right.range.end
    });
    refs
}

fn parse_css_url(css: &str, start: usize) -> Option<(Range<usize>, usize)> {
    let bytes = css.as_bytes();
    let value_start = skip_css_space_and_comments(bytes, start + 4);
    if let Some(q @ (b'"' | b'\'')) = bytes.get(value_start).copied() {
        return parse_css_quoted(bytes, value_start, q).map(|(range, end)| {
            let end = skip_css_space_and_comments(bytes, end);
            (range, if bytes.get(end) == Some(&b')') { end + 1 } else { end })
        });
    }
    let mut end = value_start;
    while end < bytes.len() && bytes[end] != b')' {
        end += 1;
    }
    if end >= bytes.len() {
        return None;
    }
    let mut start = value_start;
    while start < end && bytes[start].is_ascii_whitespace() {
        start += 1;
    }
    while end > start && bytes[end - 1].is_ascii_whitespace() {
        end -= 1;
    }
    Some((start..end, end.saturating_add(1)))
}

fn parse_css_quoted(bytes: &[u8], start: usize, quote: u8) -> Option<(Range<usize>, usize)> {
    let mut cursor = start + 1;
    while cursor < bytes.len() {
        if bytes[cursor] == b'\\' {
            cursor = cursor.saturating_add(2);
            continue;
        }
        if bytes[cursor] == quote {
            return Some((start + 1..cursor, cursor + 1));
        }
        cursor += 1;
    }
    None
}

fn skip_css_string(bytes: &[u8], start: usize) -> Option<usize> {
    let quote = bytes.get(start).copied()?;
    parse_css_quoted(bytes, start, quote).map(|(_, end)| end)
}

fn skip_css_space_and_comments(bytes: &[u8], mut cursor: usize) -> usize {
    loop {
        while cursor < bytes.len() && bytes[cursor].is_ascii_whitespace() {
            cursor += 1;
        }
        if bytes.get(cursor..).map(|r| r.starts_with(b"/*")) != Some(true) {
            return cursor;
        }
        cursor = match bytes[cursor + 2..].windows(2).position(|w| w == b"*/") {
            Some(offset) => cursor + 2 + offset + 2,
            None => bytes.len(),
        };
    }
}

fn is_css_ident_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_')
}

/// 扩展名白名单兼 MIME 表：不在表里的文件不内联。
fn mime_for(p: &Path) -> Option<&'static str> {
    let mime = match p
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase()
        .as_str()
    {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "avif" => "image/avif",
        "heic" | "heif" => "image/heic",
        "svg" => "image/svg+xml",
        "ico" => "image/x-icon",
        "bmp" => "image/bmp",
        "css" => "text/css",
        "js" | "mjs" => "text/javascript",
        "json" => "application/json",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "ttf" => "font/ttf",
        "otf" => "font/otf",
        "eot" => "application/vnd.ms-fontobject",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "mp4" => "video/mp4",
        "webm" => "video/webm",
        "wasm" => "application/wasm",
        "pdf" => "application/pdf",
        _ => return None,
    };
    Some(mime)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_png() -> Vec<u8> {
        base64::Engine::decode(
            &base64::engine::general_purpose::STANDARD,
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
        )
        .unwrap()
    }

    #[cfg(unix)]
    #[test]
    fn inlines_local_assets_and_rejects_paths_outside_the_html_dir() {
        let root = std::env::temp_dir().join(format!(
            "oneomi-htmlinline-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let site = root.join("site");
        std::fs::create_dir_all(site.join("img")).unwrap();
        let png = test_png();
        std::fs::write(site.join("img/a.png"), &png).unwrap();
        std::fs::write(site.join("notes.txt"), b"TEXT").unwrap();
        std::fs::write(root.join("outside.png"), b"SECRET").unwrap();
        std::os::unix::fs::symlink(root.join("outside.png"), site.join("link.png")).unwrap();
        let abs_outside = root.join("outside.png").canonicalize().unwrap();

        let html = format!(
            concat!(
                "<img src=\"img/a.png?v=1\">",
                "<div style=\"background:url( 'img/a.png' )\"></div>",
                "<img src='../outside.png'>",
                "<img src=\"{}\">",
                "<img src=\"link.png\">",
                "<a href=\"notes.txt\">n</a>",
                "<a href=\"https://example.com/a.png\">r</a>",
                "<script>img.src = \"img/a.png\"</script>"
            ),
            abs_outside.display()
        );
        let page = site.join("index.html");
        std::fs::write(&page, &html).unwrap();

        let r = inline_html(page.to_str().unwrap()).unwrap();
        let png_uri = data_uri("image/png", &png);
        let expected = format!(
            concat!(
                "<img src=\"{}\">",
                "<div style=\"background:url( '{}' )\"></div>",
                "<img src='../outside.png'>",
                "<img src=\"{}\">",
                "<img src=\"link.png\">",
                "<a href=\"notes.txt\">n</a>",
                "<a href=\"https://example.com/a.png\">r</a>",
                "<script>img.src = \"img/a.png\"</script>"
            ),
            png_uri,
            png_uri,
            abs_outside.display()
        );
        assert_eq!(r["html"], expected);
        assert_eq!(r["inlined"], 2);
        assert_eq!(r["skipped"], 3);
        assert_eq!(r["bytes"], (png.len() * 2) as u64);
        assert!(!r["html"].as_str().unwrap().contains("U0VDUkVU"));

        std::fs::write(&page, "<a href='https://example.com'>link</a><img src='data:image/png;base64,AA=='>").unwrap();
        let local = inline_html(page.to_str().unwrap()).unwrap();
        assert_eq!(local["skipped"], 0);
        assert_eq!(local["selfContained"], true);
        std::fs::write(&page, "<img src='https://example.com/a.png'><link href='//example.com/a.css'>").unwrap();
        let remote = inline_html(page.to_str().unwrap()).unwrap();
        assert_eq!(remote["skipped"], 2);
        assert_eq!(remote["selfContained"], false);

        std::fs::remove_dir_all(&root).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn inline_html_rejects_fifo_and_oversized_files() {
        let root = std::env::temp_dir().join(format!(
            "oneomi-htmlinline-guard-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&root).unwrap();
        let fifo = root.join("pipe.html");
        let cpath = std::ffi::CString::new(fifo.to_string_lossy().as_bytes()).unwrap();
        assert_eq!(unsafe { libc::mkfifo(cpath.as_ptr(), 0o600) }, 0);
        let err = inline_html(fifo.to_str().unwrap()).unwrap_err();
        assert!(err.contains("普通文件"), "unexpected error: {err}");

        let big = root.join("big.html");
        std::fs::File::create(&big).unwrap().set_len(MAX_HTML + 1).unwrap();
        let err = inline_html(big.to_str().unwrap()).unwrap_err();
        assert!(err.contains("64MB"), "unexpected error: {err}");
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn decodes_encoded_paths_and_ignores_script_or_comment_pseudo_attributes() {
        let root = std::env::temp_dir().join(format!(
            "oneomi-htmlinline-encoded-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let site = root.join("site");
        std::fs::create_dir_all(site.join("img")).unwrap();
        let png = test_png();
        std::fs::write(site.join("img/my image.png"), &png).unwrap();
        let page = site.join("index.html");
        std::fs::write(
            &page,
            concat!(
                "<!-- <img src=\"img/my%20image.png\"> -->",
                "<script>const fake = '<img src=\"img/my%20image.png\">';</script>",
                "<img src = \"img/my%20image.png\">",
                "<style>.hero { background: url('img/my%20image.png') }</style>"
            ),
        )
        .unwrap();

        let r = inline_html(page.to_str().unwrap()).unwrap();
        let out = r["html"].as_str().unwrap();
        let png_uri = data_uri("image/png", &png);
        assert!(out.contains(&format!("<img src = \"{png_uri}\">")));
        assert!(out.contains("<!-- <img src=\"img/my%20image.png\"> -->"));
        assert!(out.contains("<script>const fake = '<img src=\"img/my%20image.png\">';</script>"));
        assert!(out.contains(&format!("background: url('{png_uri}')")));
        assert_eq!(r["inlined"], 2);
        assert_eq!(r["skipped"], 0);
        assert_eq!(r["bytes"], (png.len() * 2) as u64);

        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn recursively_inlines_css_relative_to_each_css_file_and_marks_cycles_skipped() {
        let root = std::env::temp_dir().join(format!(
            "oneomi-htmlinline-css-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let site = root.join("site");
        std::fs::create_dir_all(site.join("styles/theme")).unwrap();
        std::fs::create_dir_all(site.join("img")).unwrap();
        let png = test_png();
        std::fs::write(site.join("img/bg image.png"), &png).unwrap();
        std::fs::write(site.join("img/icon.png"), &png).unwrap();
        std::fs::write(
            site.join("styles/main.css"),
            "@import \"theme/colors.css\"; body { background: url('../img/bg%20image.png') }",
        )
        .unwrap();
        std::fs::write(
            site.join("styles/theme/colors.css"),
            ".icon { background: url('../../img/icon.png') }",
        )
        .unwrap();
        let page = site.join("index.html");
        std::fs::write(&page, "<link rel = 'stylesheet' href = 'styles/main.css'>").unwrap();

        let r = inline_html(page.to_str().unwrap()).unwrap();
        let out = r["html"].as_str().unwrap();
        let css_uri = out
            .split("data:text/css;base64,")
            .nth(1)
            .and_then(|value| value.split('\'').next().or_else(|| value.split('"').next()))
            .unwrap();
        let css = String::from_utf8(
            base64::Engine::decode(&base64::engine::general_purpose::STANDARD, css_uri).unwrap(),
        )
        .unwrap();
        assert!(css.contains("@import \"data:text/css;base64,"));
        assert!(!css.contains("theme/colors.css"));
        assert_eq!(css.matches("data:image/png;base64,").count(), 1);
        let nested_uri = css
            .split("@import \"data:text/css;base64,")
            .nth(1)
            .and_then(|value| value.split('"').next())
            .unwrap();
        let nested_css = String::from_utf8(
            base64::Engine::decode(&base64::engine::general_purpose::STANDARD, nested_uri).unwrap(),
        )
        .unwrap();
        assert_eq!(nested_css.matches("data:image/png;base64,").count(), 1);
        assert_eq!(r["inlined"], 4);
        assert_eq!(r["skipped"], 0);
        assert_eq!(r["selfContained"], true);

        std::fs::write(site.join("styles/main.css"), "@import 'theme/cycle.css';").unwrap();
        std::fs::write(
            site.join("styles/theme/cycle.css"),
            "@import '../main.css';",
        )
        .unwrap();
        let cycle = inline_html(page.to_str().unwrap()).unwrap();
        assert_eq!(cycle["selfContained"], false);
        assert!(cycle["skipped"].as_u64().unwrap() >= 1);

        std::fs::remove_dir_all(&root).unwrap();
    }
}
