// 文档内容抽取 —— 后端负责"解包与取结构"，前端负责"排版"。
//
// 🔴 分工的理由：pptx/docx/xlsx 本质是 zip + XML，后端解包比前端快，
//    也避免把几十 MB 的 base64 塞进 WebView IPC。渲染仍在前端，因为
//    只有前端有排版能力。

use crate::store::decode_text_bytes;
use serde_json::{json, Value};
use std::collections::HashMap;

/// Office 包安全上限 —— 防止 zip bomb。
const MAX_ENTRIES: usize = 20_000;
const MAX_TOTAL_BYTES: u64 = 512 * 1024 * 1024;
const MAX_PART_BYTES: u64 = 64 * 1024 * 1024;
const MAX_EXPANDED_BYTES: u64 = 96 * 1024 * 1024;

#[derive(Debug)]
struct OfficeArchive<'a> {
    // Keep the archive backed by the command's already-owned input buffer.
    // `Cursor<Vec<u8>>` used to clone up to the full 512MB Office package
    // before zip parsing even started.
    zip: zip::ZipArchive<std::io::Cursor<&'a [u8]>>,
    remaining: u64,
    read_error: Option<String>,
}

impl<'a> std::ops::Deref for OfficeArchive<'a> {
    type Target = zip::ZipArchive<std::io::Cursor<&'a [u8]>>;
    fn deref(&self) -> &Self::Target { &self.zip }
}

impl<'a> std::ops::DerefMut for OfficeArchive<'a> {
    fn deref_mut(&mut self) -> &mut Self::Target { &mut self.zip }
}

impl<'a> OfficeArchive<'a> {
    fn read(&mut self, name: &str) -> Result<Vec<u8>, String> {
        self.finish()?;
        let entry = self.zip.by_name(name).map_err(|_| format!("包内缺少 {name}"))?;
        let result = read_budgeted_part(entry, &mut self.remaining);
        if let Err(error) = &result { self.read_error = Some(error.clone()); }
        result
    }

    fn finish(&self) -> Result<(), String> {
        match &self.read_error { Some(error) => Err(error.clone()), None => Ok(()) }
    }
}

fn read_budgeted_part(entry: impl std::io::Read, remaining: &mut u64) -> Result<Vec<u8>, String> {
    let limit = MAX_PART_BYTES.min(*remaining);
    let mut bytes = Vec::new();
    std::io::Read::read_to_end(&mut entry.take(limit + 1), &mut bytes).map_err(|e| e.to_string())?;
    *remaining = remaining.saturating_sub(bytes.len() as u64);
    if bytes.len() as u64 > limit {
        return Err("Office 解压内容超过单件 64MB 或累计 96MB 上限".into());
    }
    Ok(bytes)
}

fn open_zip<'a>(bytes: &'a [u8]) -> Result<OfficeArchive<'a>, String> {
    if bytes.len() as u64 > MAX_TOTAL_BYTES {
        return Err("Office 包超过 512MB 上限".into());
    }
    // 🔴 条目数要在 `ZipArchive::new` **之前**先按原始字节粗筛一遍：
    //    new() 会把整个中央目录解析完才返回，而中央目录的大小由攻击者
    //    自己决定。少数几个超大条目就能在上限判定之前先把内存吃光。
    if count_central_directory_entries(bytes) > MAX_ENTRIES {
        return Err("Office 包条目过多".into());
    }
    let cursor = std::io::Cursor::new(bytes);
    let mut archive =
        zip::ZipArchive::new(cursor).map_err(|e| format!("不是有效的 OOXML 包：{e}"))?;
    if archive.len() > MAX_ENTRIES {
        return Err("Office 包条目过多".into());
    }
    let mut declared_total = 0u64;
    for index in 0..archive.len() {
        let entry = archive.by_index(index).map_err(|e| e.to_string())?;
        declared_total = declared_total.saturating_add(entry.size());
        if entry.size() > MAX_PART_BYTES || declared_total > MAX_EXPANDED_BYTES {
            return Err("Office 解压内容超过单件 64MB 或累计 96MB 上限".into());
        }
    }
    Ok(OfficeArchive { zip: archive, remaining: MAX_EXPANDED_BYTES, read_error: None })
}

/// 中央目录文件头（`PK\x01\x02`）的个数，即包内条目数。
///
/// 签名可能偶然出现在压缩数据里，统计结果只可能偏大 —— 偏大只会更早
/// 拒绝，不会漏放，所以这个粗筛足够安全。
fn count_central_directory_entries(bytes: &[u8]) -> usize {
    bytes.windows(4).filter(|w| *w == b"PK\x01\x02").count()
}

fn read_zip_string(
    archive: &mut OfficeArchive,
    name: &str,
) -> Result<String, String> {
    let buf = archive.read(name)?;
    Ok(decode_text_bytes(&buf))
}

/// 极简 XML 文本抽取：只取元素文本，丢弃标签与实体。
///
/// 🔴 不引 XML 解析器：docx/pptx 的正文结构只需文本，
///    完整排版由前端 mammoth/pptxjs 负责，这里只做"快速看一眼"。
fn xml_text(xml: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut buf = String::new();
    let mut in_tag = false;
    let mut tag_buf = String::new();
    for ch in xml.chars() {
        match ch {
            '<' => {
                if !buf.trim().is_empty() {
                    out.push(buf.trim().to_string());
                }
                buf.clear();
                in_tag = true;
                tag_buf.clear();
            }
            '>' => {
                in_tag = false;
                let _ = &tag_buf;
                tag_buf.clear();
            }
            _ if in_tag => {
                tag_buf.push(ch);
            }
            _ => buf.push(ch),
        }
    }
    if !buf.trim().is_empty() {
        out.push(buf.trim().to_string());
    }
    out
}

fn unescape(s: &str) -> String {
    s.replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&amp;", "&")
}

/// PPTX：每张幻灯片一个数组。
pub fn parse_pptx(bytes: &[u8]) -> Result<Value, String> {
    let mut archive = open_zip(bytes)?;
    let mut names: Vec<String> = Vec::new();
    for i in 0..archive.len() {
        let e = archive.by_index(i).map_err(|e| e.to_string())?;
        let n = e.name().to_string();
        if n.starts_with("ppt/slides/slide") && n.ends_with(".xml") {
            names.push(n);
        }
    }
    // 自然序：slide10 不能排在 slide2 前面。
    names.sort_by_key(|n| {
        n.rsplit("slide")
            .next()
            .and_then(|s| s.trim_end_matches(".xml").parse::<u32>().ok())
            .unwrap_or(0)
    });

    // 🔴 展示顺序必须以 presentation.xml 的 `sldIdLst` 为准，不能用
    //    slideN.xml 的文件名词序 —— 用户把第 3 张拖到最前面，文件名
    //    不会跟着改，于是页序整个错位（而每页的图片关联也跟着错位）。
    let order = slide_order(&mut archive, &names)?;
    let slides: Vec<String> = order.unwrap_or(names.clone());

    let mut pages = Vec::with_capacity(slides.len());
    for name in &slides {
        let xml = read_zip_string(&mut archive, name)?;
        let paras = extract_paragraphs(&xml);
        let media = slide_media(&mut archive, name)?;
        pages.push(json!({
            "page": pages.len() + 1,
            "text": paras,
            // 🔴 按页关联（VW-15）。前端拿到 null 就整页不渲染图片 ——
            //    宁可不展示，也不展示另一页的图。
            "media": if media.is_empty() { Value::Null } else { Value::Array(media) },
        }));
    }
    archive.finish()?;
    Ok(json!({
        "kind": "paged",
        "unit": "幻灯片",
        "pageCount": pages.len(),
        "pages": pages,
    }))
}

/// presentation.xml 的 `sldIdLst` 顺序 → slideN.xml 路径列表。
///
/// 走 `sldId` 的 `r:id` → `ppt/_rels/presentation.xml.rels` 里的 Target。
/// 解析不出来时返回 None，调用方退回「按文件名词序」—— 老包与残包
/// 不至于整份打不开。
fn slide_order(
    archive: &mut OfficeArchive,
    fallback: &[String],
) -> Result<Option<Vec<String>>, String> {
    let Ok(xml) = read_zip_string(archive, "ppt/presentation.xml") else {
        return Ok(None);
    };
    let Ok(rels) = read_zip_string(archive, "ppt/_rels/presentation.xml.rels") else {
        return Ok(None);
    };

    // rId → Target（Target 形如 "slides/slide1.xml"，相对 ppt/）
    let mut targets: HashMap<String, String> = HashMap::new();
    for (id, target) in rel_entries(&rels) {
        // 只认幻灯片关系，别把 slideMaster/theme 混进来
        if target.starts_with("slides/") && target.ends_with(".xml") && !id.is_empty() {
            targets.insert(id, format!("ppt/{target}"));
        }
    }

    // sldIdLst 里的 r:id，顺序即页序
    let Some(list) = sld_id_list(&xml) else {
        return Ok(None);
    };
    let mut ordered = Vec::new();
    for rid in list {
        if let Some(t) = targets.get(&rid) {
            if !ordered.contains(t) {
                ordered.push(t.clone());
            }
        }
    }
    if ordered.is_empty() {
        return Ok(None);
    }
    // presentation 提到的页都必须在包里；缺了就整体退回，别给出半截页序
    if ordered.iter().any(|t| !fallback.contains(t)) {
        return Ok(None);
    }
    Ok(Some(ordered))
}

fn sld_id_list(xml: &str) -> Option<Vec<String>> {
    let start = xml.find("sldIdLst")?;
    let rest = &xml[start + "sldIdLst".len()..];
    let end = rest.find("/sldIdLst").unwrap_or(rest.len());
    Some(attr_values(&rest[..end], "r:id"))
}

/// 这一页引用到的图片（按 slide 的 `<a:blip r:embed>` → rels → media）。
///
/// 路径：`ppt/slides/slideN.xml` → `ppt/slides/_rels/slideN.xml.rels` → `../media/imageN.png`。
fn slide_media(
    archive: &mut OfficeArchive,
    slide: &str,
) -> Result<Vec<Value>, String> {
    let Ok(xml) = read_zip_string(archive, slide) else {
        return Ok(Vec::new());
    };
    let rels_name = format!(
        "ppt/slides/_rels/{}.rels",
        slide.rsplit('/').next().unwrap_or(slide)
    );
    let Ok(rels) = read_zip_string(archive, &rels_name) else {
        return Ok(Vec::new());
    };

    let rels_by_id = rel_entries(&rels);
    let mut rids = attr_values(&xml, "r:embed");
    rids.dedup();

    let mut out = Vec::new();
    let mut seen: Vec<String> = Vec::new();
    for rid in rids {
        let Some((_, target)) = rels_by_id.iter().find(|(id, _)| *id == rid) else {
            continue;
        };
        // `../media/image3.png` 是相对 ppt/slides/ 的，要归一化到 zip 根
        let Some(name) = normalize_zip_path(&format!("ppt/slides/{target}")) else {
            continue;
        };
        if !name.starts_with("ppt/media/") || seen.contains(&name) {
            continue;
        }
        seen.push(name.clone());
        if let Ok(v) = media_entry(archive, &name) {
            out.push(v);
        }
    }
    Ok(out)
}

// ── 迷你 XML 属性读取 ──────────────────────────────────────────
//
// 🔴 不引 regex crate（本项目不为此加依赖）：OOXML 这几种属性都是
//    固定形状的 `name="value"`，手写扫描足够，且比正则更好审计。

/// 列出 xml 中所有名为 `name` 的元素的起始标签内容。
///
/// `elements(xml, "Relationship")` 不会把 `Relationships` 或
/// `RelationshipFoo` 误当成 `Relationship` —— 紧跟标签名的字符必须是
/// 空白、`/` 或 `>`。
fn elements(xml: &str, name: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cursor = 0usize;
    while let Some(p) = find_sub(&xml.as_bytes()[cursor..], name.as_bytes()) {
        let at = cursor + p;
        let after = at + name.len();
        let ok = xml.as_bytes().get(after).map(|c| {
            matches!(c, b' ' | b'\t' | b'\r' | b'\n' | b'/' | b'>')
        });
        cursor = after;
        if !ok.unwrap_or(false) {
            continue;
        }
        // 只取标签本身（到 `>` 为止）：关系条目都是自闭合的
        match xml[after..].find('>') {
            Some(end) => out.push(xml[after..after + end].to_string()),
            None => break,
        }
    }
    out
}

/// 一个元素的某个属性值（第一个匹配）。
fn attr_value(el: &str, name: &str) -> Option<String> {
    attr_values(el, name).into_iter().next()
}

/// 某个属性在 xml 里出现的所有值（双引号与单引号都认）。
///
/// 属性名左侧必须是空白或 `<`，否则 `Id=` 会命中 `masterId=`、
/// `sldMasterId=` 之类的尾巴上。
fn attr_values(xml: &str, name: &str) -> Vec<String> {
    let bytes = xml.as_bytes();
    let needle = name.as_bytes();
    let mut out = Vec::new();
    let mut cursor = 0usize;
    while let Some(p) = find_sub(&bytes[cursor..], needle) {
        let at = cursor + p;
        let before_ok = at == 0
            || matches!(bytes[at - 1], b' ' | b'\t' | b'\r' | b'\n' | b'<' | b'/');
        let mut i = at + needle.len();
        if !before_ok {
            cursor = i;
            continue;
        }
        i = skip_ws(bytes, i);
        if bytes.get(i) != Some(&b'=') {
            cursor = i;
            continue;
        }
        i = skip_ws(bytes, i + 1);
        let Some(&quote) = bytes.get(i).filter(|c| **c == b'"' || **c == b'\'') else {
            cursor = i;
            continue;
        };
        match bytes[i + 1..].iter().position(|c| *c == quote) {
            Some(len) => {
                if let Ok(s) = std::str::from_utf8(&bytes[i + 1..i + 1 + len]) {
                    out.push(s.to_string());
                }
                cursor = i + 1 + len;
            }
            None => break,
        }
    }
    out
}

fn skip_ws(bytes: &[u8], mut i: usize) -> usize {
    while i < bytes.len() && matches!(bytes[i], b' ' | b'\t' | b'\r' | b'\n') {
        i += 1;
    }
    i
}

fn find_sub(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || haystack.len() < needle.len() {
        return None;
    }
    haystack.windows(needle.len()).position(|w| w == needle)
}

/// `.rels` 里每个 `<Relationship Id=.. Target=..>` 的 (Id, Target)。
fn rel_entries(rels: &str) -> Vec<(String, String)> {
    let mut out = Vec::new();
    for el in elements(rels, "Relationship") {
        if let (Some(id), Some(target)) = (attr_value(&el, "Id"), attr_value(&el, "Target")) {
            out.push((id, target));
        }
    }
    out
}

/// 把 `ppt/slides/../media/image1.png` 归一化成 `ppt/media/image1.png`。
/// 越出 zip 根（`../../`）返回 None。
fn normalize_zip_path(raw: &str) -> Option<String> {
    let mut stack: Vec<&str> = Vec::new();
    for part in raw.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                stack.pop()?;
            }
            p => stack.push(p),
        }
    }
    if stack.is_empty() {
        None
    } else {
        Some(stack.join("/"))
    }
}

/// 单张内嵌图片 → `{ name, mime, dataUri }`，与 extract_media 的条目一致。
fn media_entry(
    archive: &mut OfficeArchive,
    name: &str,
) -> Result<Value, String> {
    let bytes = archive.read(name)?;
    let mime = mime_guess::from_path(name)
        .first_raw()
        .unwrap_or("application/octet-stream");
    let b64 = base64::Engine::encode(&base64::engine::general_purpose::STANDARD, &bytes);
    Ok(json!({
        "name": name,
        "mime": mime,
        "bytes": bytes.len(),
        "dataUri": format!("data:{mime};base64,{b64}"),
    }))
}

/// 从 slide/document XML 里按段落边界（`a:p` / `w:p`）取文本。
fn extract_paragraphs(xml: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut depth_in_para = 0usize;
    let mut tags = Vec::new();
    let bytes: Vec<char> = xml.chars().collect();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == '<' {
            let start = i;
            let mut in_quote = false;
            while i < bytes.len() {
                let c = bytes[i];
                if c == '"' {
                    in_quote = !in_quote;
                }
                if c == '>' && !in_quote {
                    break;
                }
                i += 1;
            }
            let raw: String = bytes[start..=i.min(bytes.len() - 1)].iter().collect();
            let name = raw
                .trim_start_matches('<')
                .trim_start_matches('/')
                .split(|c: char| c.is_whitespace() || c == '/' || c == '>')
                .next()
                .unwrap_or("")
                .to_string();
            let closing = raw.starts_with("</");
            let self_close = raw.ends_with("/>");
            if name.ends_with(":p") || name == "p" {
                if closing {
                    depth_in_para = depth_in_para.saturating_sub(1);
                    if depth_in_para == 0 {
                        let t = cur.trim().to_string();
                        if !t.is_empty() {
                            out.push(unescape(&t));
                        }
                        cur.clear();
                    }
                } else if !self_close {
                    depth_in_para += 1;
                }
            }
            tags.push((name, closing));
            i += 1;
            continue;
        }
        cur.push(bytes[i]);
        i += 1;
    }
    if !cur.trim().is_empty() {
        out.push(unescape(cur.trim()));
    }
    if out.is_empty() {
        out = xml_text(xml).into_iter().map(|s| unescape(&s)).collect();
    }
    out
}

/// DOCX：按 `w:p` 段落抽取，并标记标题层级。
pub fn parse_docx(bytes: &[u8]) -> Result<Value, String> {
    let mut archive = open_zip(bytes)?;
    let xml = read_zip_string(&mut archive, "word/document.xml")?;
    let paragraphs = extract_docx_paragraphs(&xml);

    // 核心属性：标题与作者。
    // 🔴 core.xml 里 title / creator 是并列元素，靠顺序猜不可靠 ——
    //    分别按标签名取，取不到就是空字符串。
    let mut title = String::new();
    let mut creator = String::new();
    if let Ok(core) = read_zip_string(&mut archive, "docProps/core.xml") {
        title = between(&core, "<dc:title>", "</dc:title>");
        creator = between(&core, "<dc:creator>", "</dc:creator>");
    }

    archive.finish()?;
    Ok(json!({
        "kind": "paged",
        "unit": "段",
        "pageCount": paragraphs.len(),
        "paragraphs": paragraphs,
        "title": unescape(&title),
        "creator": unescape(&creator),
    }))
}

fn between(s: &str, a: &str, b: &str) -> String {
    let Some(i) = s.find(a) else { return String::new() };
    let rest = &s[i + a.len()..];
    rest.find(b).map(|j| rest[..j].to_string()).unwrap_or_default()
}

fn extract_docx_paragraphs(xml: &str) -> Vec<Value> {
    let mut out = Vec::new();
    // 以 <w:p ...> ... </w:p> 为单位切片
    let re_open = "<w:p";
    let mut cursor = 0usize;
    while let Some(rel) = xml[cursor..].find(re_open) {
        let s = cursor + rel;
        // 跳过 <w:pPr> / <w:pStyle> 这类前缀标签
        let after = &xml[s + re_open.len()..];
        let gt = match after.find('>') {
            Some(g) => g,
            None => break,
        };
        let tag_body = &after[..gt];
        if tag_body.contains('/') && !tag_body.contains(' ') {
            cursor = s + re_open.len() + gt + 1;
            continue;
        }
        let content_start = s + re_open.len() + gt + 1;
        let close = match xml[content_start..].find("</w:p>") {
            Some(c) => c,
            None => break,
        };
        let inner = &xml[content_start..content_start + close];

        // 样式 → 标题层级
        let style = between(inner, "<w:pStyle w:val=\"", "\"");
        let heading = style
            .strip_prefix("Heading")
            .and_then(|n| n.parse::<u32>().ok())
            .or_else(|| {
                style.strip_prefix('a').filter(|r| {
                    r.chars().all(|c| c.is_ascii_digit())
                })
                .and_then(|r| r.parse::<u32>().ok())
            });

        let text = docx_run_text(inner);
        let text = text.trim();
        if !text.is_empty() {
            out.push(json!({
                "text": text,
                "heading": heading,
                "style": style,
            }));
        }
        cursor = content_start + close + 6;
    }
    out
}

/// 拼接段落里所有 `<w:t>` 的原文。
///
/// 🔴 不能逐段 trim：Word 把一句话拆成多个 run，词间空格就落在
///    `<w:t xml:space="preserve"> world</w:t>` 这种 run 的首尾。
fn docx_run_text(inner: &str) -> String {
    let mut out = String::new();
    let mut rest = inner;
    while let Some(i) = rest.find("<w:t") {
        let after = &rest[i + 4..];
        let Some(gt) = after.find('>') else { break };
        let is_text_run = after.starts_with('>') || after.starts_with(char::is_whitespace);
        if !is_text_run || after[..gt].ends_with('/') {
            rest = &after[gt + 1..];
            continue;
        }
        let body = &after[gt + 1..];
        let Some(end) = body.find("</w:t>") else { break };
        out.push_str(&unescape(&body[..end]));
        rest = &body[end + "</w:t>".len()..];
    }
    out
}

/// XLSX：走前端 SheetJS；后端只给工作表清单与尺寸，
/// 避免把整个工作簿搬过 IPC。
pub fn parse_xlsx_index(bytes: &[u8]) -> Result<Value, String> {
    let mut archive = open_zip(bytes)?;
    let mut names: Vec<String> = Vec::new();
    for i in 0..archive.len() {
        let e = archive.by_index(i).map_err(|e| e.to_string())?;
        let n = e.name().to_string();
        if n.starts_with("xl/worksheets/sheet") && n.ends_with(".xml") {
            names.push(n);
        }
    }
    let mut sheets = Vec::new();
    for (idx, name) in names.iter().enumerate() {
        if let Ok(xml) = read_zip_string(&mut archive, name) {
            let rows = xml.matches("<row>").count() + xml.matches("<row ").count();
            let dim = between(&xml, "<dimension ref=\"", "\"");
            sheets.push(json!({
                "index": idx + 1,
                "name": format!("Sheet{}", idx + 1),
                "rows": rows,
                "dimension": dim,
            }));
        }
    }
    archive.finish()?;
    Ok(json!({ "kind": "paged", "unit": "工作表", "pageCount": sheets.len(), "sheets": sheets }))
}

/// 提取图片为 data URI（前端直接可用的 img src）。
pub fn extract_media(bytes: &[u8], limit: usize) -> Result<Vec<Value>, String> {
    let mut archive = open_zip(bytes)?;
    let mut names: Vec<String> = Vec::new();
    for i in 0..archive.len() {
        let e = archive.by_index(i).map_err(|e| e.to_string())?;
        let n = e.name().to_string();
        if n.starts_with("ppt/media/") || n.starts_with("word/media/") {
            if n.ends_with(".png") || n.ends_with(".jpeg") || n.ends_with(".jpg") {
                names.push(n);
            }
        }
    }
    let mut out = Vec::new();
    for n in names.into_iter().take(limit) {
        let buf = archive.read(&n)?;
        let mime = if n.ends_with(".png") {
            "image/png"
        } else {
            "image/jpeg"
        };
        out.push(json!({
            "name": n.rsplit('/').next().unwrap_or(""),
            "mime": mime,
            "dataUri": format!("data:{};base64,{}", mime, base64::Engine::encode(
                &base64::engine::general_purpose::STANDARD, &buf)),
        }));
    }
    Ok(out)
}

/// 统一入口：按扩展名分发。
pub fn extract(bytes: &[u8], ext: &str) -> Result<Value, String> {
    match ext {
        "pptx" => parse_pptx(bytes),
        "docx" => parse_docx(bytes),
        "xlsx" | "xlsm" => parse_xlsx_index(bytes),
        "zip" | "epub" | "xmind" => Ok(json!({ "kind": "tree" })),
        _ => Err(format!("后端不认识 .{ext}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn zip_with(entries: &[(&str, &str)]) -> Vec<u8> {
        let mut w = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
        for (name, body) in entries {
            w.start_file(*name, zip::write::SimpleFileOptions::default()).unwrap();
            w.write_all(body.as_bytes()).unwrap();
        }
        w.finish().unwrap().into_inner()
    }

    #[test]
    fn pptx_splits_every_paragraph() {
        let slide = "<p:sld><p:txBody>\
            <a:p><a:r><a:t>First</a:t></a:r></a:p>\
            <a:p><a:r><a:t>Second &amp; more</a:t></a:r></a:p>\
            <a:p/>\
            <a:p><a:r><a:t>Third</a:t></a:r></a:p>\
            </p:txBody></p:sld>";
        let r = parse_pptx(&zip_with(&[("ppt/slides/slide1.xml", slide)])).unwrap();
        assert_eq!(r["pages"][0]["text"], json!(["First", "Second & more", "Third"]));
    }

    #[test]
    fn docx_keeps_spaces_at_run_boundaries() {
        let doc = "<w:document><w:body>\
            <w:p><w:pPr><w:pStyle w:val=\"Heading1\"/></w:pPr>\
            <w:r><w:t>Hello</w:t></w:r><w:r><w:tab/><w:t xml:space=\"preserve\"> big </w:t></w:r>\
            <w:r><w:t>world</w:t></w:r></w:p>\
            </w:body></w:document>";
        let r = parse_docx(&zip_with(&[("word/document.xml", doc)])).unwrap();
        assert_eq!(r["paragraphs"][0]["text"], "Hello big world");
        assert_eq!(r["paragraphs"][0]["heading"], 1);
    }

    #[test]
    fn unescape_decodes_ampersand_last() {
        assert_eq!(unescape("&amp;lt;"), "&lt;");
        assert_eq!(unescape("&amp;amp;"), "&amp;");
        assert_eq!(unescape("&lt;"), "<");
        assert_eq!(unescape("&amp;"), "&");
        assert_eq!(unescape("&quot;&gt;&apos;"), "\">'" );
    }

    #[test]
    fn xlsx_row_count_ignores_row_breaks() {
        let sheet = "<worksheet><sheetData>\
            <row r=\"1\"><c r=\"A1\"><v>1</v></c></row>\
            <row></row>\
            </sheetData><rowBreaks count=\"1\"><brk id=\"1\"/></rowBreaks></worksheet>";
        let r = parse_xlsx_index(&zip_with(&[("xl/worksheets/sheet1.xml", sheet)])).unwrap();
        assert_eq!(r["sheets"][0]["rows"], 2);
    }

    /// 造一个最小的两页 pptx：每页各引用一张不同的图。
    fn zip_with_binary(entries: &[(&str, &[u8])]) -> Vec<u8> {
        let mut w = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
        for (name, body) in entries {
            w.start_file(*name, zip::write::SimpleFileOptions::default()).unwrap();
            w.write_all(body).unwrap();
        }
        w.finish().unwrap().into_inner()
    }

    fn minimal_pptx_two_slides() -> Vec<u8> {
        // 字节不是合法 PNG 也无妨：mime 是按路径猜的，测试只关心关联关系
        let png_a: &[u8] = &[0x89, 0x50, 0x4E, 0x47, b'A'];
        let png_b: &[u8] = &[0x89, 0x50, 0x4E, 0x47, b'B'];

        // 每页：rId1 是版式，rId2 才是图片
        let slide = |rid: &str, text: &str| {
            format!(
                concat!(
                    "<p:sld><p:cSld><p:spTree>",
                    "<p:sp><p:txBody><a:p><a:r><a:t>{text}</a:t></a:r></a:p></p:txBody></p:sp>",
                    "<p:pic><p:blipFill><a:blip r:embed=\"{rid}\"/></p:blipFill></p:pic>",
                    "</p:spTree></p:cSld></p:sld>"
                ),
                text = text,
                rid = rid
            )
        };
        let slide_rels = |target: &str| {
            format!(
                concat!(
                    "<Relationships>",
                    "<Relationship Id=\"rId1\" Type=\"t/slideLayout\" Target=\"../slideLayouts/slideLayout1.xml\"/>",
                    "<Relationship Id=\"rId2\" Type=\"t/image\" Target=\"{target}\"/>",
                    "</Relationships>"
                ),
                target = target
            )
        };

        // 🔴 sldIdLst 把 slide2 排在最前 —— 用来证明页序取自 sldIdLst，
        //    而不是 slideN.xml 的文件名词序。
        let presentation = concat!(
            "<p:presentation><p:sldIdLst>",
            "<p:sldId id=\"256\" r:id=\"rIdA\"/>",
            "<p:sldId id=\"257\" r:id=\"rIdB\"/>",
            "</p:sldIdLst></p:presentation>"
        );
        let presentation_rels = concat!(
            "<Relationships>",
            "<Relationship Id=\"rIdslideMaster\" Type=\"t/slideMaster\" Target=\"slideMasters/slideMaster1.xml\"/>",
            "<Relationship Id=\"rIdA\" Type=\"t/slide\" Target=\"slides/slide2.xml\"/>",
            "<Relationship Id=\"rIdB\" Type=\"t/slide\" Target=\"slides/slide1.xml\"/>",
            "</Relationships>"
        );

        zip_with_binary(&[
            ("ppt/presentation.xml", presentation.as_bytes()),
            ("ppt/_rels/presentation.xml.rels", presentation_rels.as_bytes()),
            ("ppt/slides/slide1.xml", slide("rId2", "PAGE-ONE").as_bytes()),
            ("ppt/slides/_rels/slide1.xml.rels", slide_rels("../media/image1.png").as_bytes()),
            ("ppt/slides/slide2.xml", slide("rId2", "PAGE-TWO").as_bytes()),
            ("ppt/slides/_rels/slide2.xml.rels", slide_rels("../media/image2.png").as_bytes()),
            ("ppt/media/image1.png", png_a),
            ("ppt/media/image2.png", png_b),
        ])
    }

    /// 🔴 每页只能渲染**自己那张**图（VW-15）。
    ///
    /// 之前 `extract_media` 只按 `ppt/media/` 前缀取整包前 N 张，没有任何
    /// slide 关联，前端只能在每一页都渲染同一批图。
    #[test]
    fn pptx_media_is_associated_per_slide() {
        let r = parse_pptx(&minimal_pptx_two_slides()).unwrap();
        let pages = r["pages"].as_array().unwrap();
        assert_eq!(pages.len(), 2);

        // sldIdLst 里 slide2 在前 → 第 1 页是 PAGE-TWO / image2
        assert_eq!(pages[0]["text"], json!(["PAGE-TWO"]));
        assert_eq!(pages[1]["text"], json!(["PAGE-ONE"]));

        let name_of = |p: &Value| p["media"][0]["name"].as_str().unwrap().to_string();
        assert_eq!(name_of(&pages[0]), "ppt/media/image2.png");
        assert_eq!(name_of(&pages[1]), "ppt/media/image1.png");
        assert_ne!(name_of(&pages[0]), name_of(&pages[1]));

        // dataUri 要能直接当 img src 用，且两页内容确实不同
        for p in pages {
            let uri = p["media"][0]["dataUri"].as_str().unwrap();
            assert!(uri.starts_with("data:image/png;base64,"), "{uri}");
            assert_eq!(p["media"][0]["mime"], "image/png");
        }
        assert_ne!(
            pages[0]["media"][0]["dataUri"],
            pages[1]["media"][0]["dataUri"]
        );
    }

    /// 没有图片的页必须给 null（前端约定：不展示，而不是展示错的）。
    #[test]
    fn pptx_slide_without_images_reports_null_media() {
        let slide = "<p:sld><p:txBody><a:p><a:r><a:t>TEXT</a:t></a:r></a:p></p:txBody></p:sld>";
        let r = parse_pptx(&zip_with(&[("ppt/slides/slide1.xml", slide)])).unwrap();
        assert!(r["pages"][0]["media"].is_null());
    }

    #[test]
    fn read_part_caps_actual_decompressed_bytes() {
        let mut remaining = 5;
        assert_eq!(read_budgeted_part(&b"abc"[..], &mut remaining).unwrap(), b"abc");
        assert_eq!(remaining, 2);
        assert!(read_budgeted_part(std::io::repeat(0), &mut remaining).is_err());
        assert_eq!(remaining, 0);
        assert!(read_budgeted_part(&b"x"[..], &mut remaining).is_err());
    }

    /// 🔴 条目数必须在解析中央目录**之前**就粗筛一遍。
    ///
    /// 几个超大条目就能让中央目录本身撑爆内存，而 `ZipArchive::new`
    /// 是解析完才返回的 —— 那时上限检查已经太晚了。
    #[test]
    fn entry_count_is_bounded_before_the_archive_is_parsed() {
        assert_eq!(count_central_directory_entries(&zip_with(&[("a.xml", "x")])), 1);
        assert_eq!(count_central_directory_entries(b"not a zip"), 0);

        // 伪造 2 万+ 个中央目录头：不必构造合法包，open_zip 就该先拒绝
        let forged = b"PK\x01\x02".repeat(MAX_ENTRIES + 10);
        assert!(count_central_directory_entries(&forged) > MAX_ENTRIES);
        let err = open_zip(&forged).unwrap_err();
        assert!(err.contains("条目过多"), "实际：{err}");
    }
}
