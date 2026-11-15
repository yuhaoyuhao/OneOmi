//! EPUB 2/3 reader commands.
//!
//! The reader deliberately keeps no archive in process state.  Every command
//! opens the package it needs, validates the OCF container, and reads only the
//! metadata/current chapter/resources required for that response.  This keeps
//! a large EPUB from becoming a second in-memory copy of itself.

use quick_xml::events::{BytesStart, Event};
use quick_xml::Reader;
use serde_json::{json, Map, Value};
use sha1::{Digest, Sha1};
use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::{Cursor, Read};
use std::path::Path;
use zip::ZipArchive;

const MAX_METADATA_BYTES: u64 = 16 * 1024 * 1024;
const MAX_CHAPTER_BYTES: u64 = 32 * 1024 * 1024;
const MAX_RESOURCE_BYTES: u64 = 16 * 1024 * 1024;
const MAX_COVER_BYTES: u64 = 16 * 1024 * 1024;
const MAX_CURRENT_CHAPTER_EXPANSION: usize = 64 * 1024 * 1024;
const MAX_CSS_IMPORT_DEPTH: usize = 8;
const MAX_SEARCH_QUERY_CHARS: usize = 512;
const MAX_SEARCH_HITS: usize = 500;
const MAX_EXCERPT_CHARS: usize = 260;
const MAX_TOC_NODES: usize = 10_000;
const MAX_TOC_DEPTH: usize = 64;
const IDPF_FONT_OBFUSCATION: &str = "http://www.idpf.org/2008/embedding";
const ADOBE_FONT_OBFUSCATION: &str = "http://ns.adobe.com/pdf/enc#RC";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum FontObfuscation {
    Idpf,
    Adobe,
}

#[derive(Clone, Debug)]
struct ManifestItem {
    id: String,
    href: String,
    media_type: String,
    properties: String,
}

#[derive(Clone, Debug)]
struct Chapter {
    id: String,
    title: String,
    href: String,
}

#[derive(Clone, Debug)]
struct TocNode {
    title: String,
    href: String,
    children: Vec<TocNode>,
}

#[derive(Debug, Default)]
struct OpfData {
    title: String,
    author: String,
    unique_identifier: String,
    cover_id: Option<String>,
    nav_id: Option<String>,
    ncx_id: Option<String>,
    fixed_layout: bool,
    manifest: HashMap<String, ManifestItem>,
    spine: Vec<String>,
}

#[derive(Debug)]
struct EpubPackage {
    title: String,
    author: String,
    fixed_layout: bool,
    manifest: HashMap<String, ManifestItem>,
    chapters: Vec<Chapter>,
    toc: Vec<TocNode>,
    cover: Option<ManifestItem>,
    obfuscated_fonts: HashMap<String, FontObfuscation>,
    font_key: Option<[u8; 20]>,
    warnings: Vec<String>,
}

#[derive(Debug, Default)]
struct RenderBudget {
    expanded: usize,
    skipped: usize,
    css_stack: HashSet<String>,
}

/// Open and describe an EPUB without inflating the book's reading order.
#[tauri::command]
pub async fn epub_open(path: String) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || epub_open_impl(path))
        .await
        .map_err(|error| format!("EPUB 后台任务失败：{error}"))?
}

/// Read one spine document and inline only the assets referenced by it.
#[tauri::command]
pub async fn epub_chapter(path: String, href: String) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || epub_chapter_impl(path, href))
        .await
        .map_err(|error| format!("EPUB 后台任务失败：{error}"))?
}

/// Search spine documents one at a time.  A search never materializes the
/// entire book or its images/CSS.
#[tauri::command]
pub async fn epub_search(path: String, query: String) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || epub_search_impl(path, query))
        .await
        .map_err(|error| format!("EPUB 后台任务失败：{error}"))?
}

fn epub_open_impl(path: String) -> Result<Value, String> {
    let (mut archive, package) = load_package(&path)?;
    let chapters = package
        .chapters
        .iter()
        .map(|chapter| {
            json!({
                "id": chapter.id,
                "title": chapter.title,
                "href": chapter.href,
            })
        })
        .collect::<Vec<_>>();
    let toc = package
        .toc
        .iter()
        .map(toc_json)
        .collect::<Vec<_>>();

    let mut result = Map::new();
    result.insert("title".into(), json!(package.title));
    result.insert("author".into(), json!(package.author));
    result.insert("chapters".into(), Value::Array(chapters));
    result.insert("toc".into(), Value::Array(toc));
    result.insert("fixedLayout".into(), json!(package.fixed_layout));
    result.insert("warnings".into(), json!(package.warnings));

    // The frontend has no arbitrary ZIP-resource command by design.  Return
    // the optional cover as a data URI so the UI never needs to expose an
    // archive path to a webview URL loader.
    if let Some(cover) = package.cover.as_ref() {
        if is_image_media_type(&cover.media_type, &cover.href) {
            let bytes = read_entry_bytes(
                &mut archive,
                &cover.href,
                MAX_COVER_BYTES,
                "封面",
            )?;
            result.insert(
                "coverHref".into(),
                Value::String(data_uri(&media_type_for(&package, &cover.href), &bytes)),
            );
        }
    }

    Ok(Value::Object(result))
}

fn epub_chapter_impl(path: String, requested_href: String) -> Result<Value, String> {
    let (mut archive, package) = load_package(&path)?;
    let requested_path = normalize_zip_path("", split_reference(&requested_href).0.as_str())
        .ok_or_else(|| "章节路径不在 EPUB 根目录内".to_string())?;
    let chapter = package
        .chapters
        .iter()
        .find(|chapter| chapter.href == requested_path)
        .ok_or_else(|| "章节不在 EPUB spine 阅读顺序中".to_string())?;

    let bytes = read_entry_bytes(
        &mut archive,
        &chapter.href,
        MAX_CHAPTER_BYTES,
        "章节正文",
    )?;
    let source = decode_text(&bytes);
    let mut budget = RenderBudget {
        expanded: bytes.len(),
        ..RenderBudget::default()
    };
    if budget.expanded > MAX_CURRENT_CHAPTER_EXPANSION {
        return Err("当前章节展开后超过 64MB 上限".into());
    }
    let html = inline_html(
        &mut archive,
        &package,
        &source,
        &chapter.href,
        &mut budget,
    )?;

    Ok(json!({
        "html": html,
        "href": chapter.href,
        "skipped": budget.skipped,
        "warnings": package.warnings,
    }))
}

fn epub_search_impl(path: String, query: String) -> Result<Value, String> {
    let (mut archive, package) = load_package(&path)?;
    let query = query.trim().to_string();
    if query.is_empty() {
        return Ok(json!({ "hits": [], "truncated": false }));
    }
    if query.chars().count() > MAX_SEARCH_QUERY_CHARS {
        return Err(format!(
            "搜索词不能超过 {MAX_SEARCH_QUERY_CHARS} 个字符"
        ));
    }

    let folded_query = query.to_lowercase();
    let mut hits = Vec::new();
    let mut truncated = false;
    for (chapter_index, chapter) in package.chapters.iter().enumerate() {
        let bytes = read_entry_bytes(
            &mut archive,
            &chapter.href,
            MAX_CHAPTER_BYTES,
            "搜索章节",
        )?;
        let text = html_to_text(&decode_text(&bytes));
        let folded_text = text.to_lowercase();
        let mut cursor = 0usize;
        let mut occurrence = 0usize;
        while let Some(relative) = folded_text[cursor..].find(&folded_query) {
            let start = cursor + relative;
            let end = start + folded_query.len();
            let excerpt = excerpt_around(&text, start, end);
            hits.push(json!({
                "chapter": chapter_index + 1,
                "href": chapter.href,
                "title": chapter.title,
                "excerpt": excerpt,
                // 章内第几次命中（0 起）。前端据此跳到具体文字，而不是章首。
                "occurrence": occurrence,
            }));
            occurrence += 1;
            if hits.len() >= MAX_SEARCH_HITS {
                truncated = true;
                break;
            }
            cursor = end.max(start.saturating_add(1));
        }
        if truncated {
            break;
        }
    }

    Ok(json!({ "hits": hits, "truncated": truncated }))
}

fn load_package(path: &str) -> Result<(ZipArchive<File>, EpubPackage), String> {
    let mut archive = open_archive(path)?;
    let obfuscated_fonts = reject_protected_package(&mut archive)?;

    let container = read_entry_bytes(
        &mut archive,
        "META-INF/container.xml",
        MAX_METADATA_BYTES,
        "EPUB 容器",
    )?;
    let rootfile = parse_container(&container)?;
    let opf_bytes = read_entry_bytes(
        &mut archive,
        &rootfile,
        MAX_METADATA_BYTES,
        "EPUB OPF",
    )?;
    let opf_dir = parent_zip_path(&rootfile);
    let opf = parse_opf(&opf_bytes, &opf_dir)?;
    // Obfuscation is defined only for fonts. A recognized algorithm on a
    // chapter or another resource must not become a DRM bypass.
    for href in obfuscated_fonts.keys() {
        if !opf.manifest.values().any(|item| item.href == *href && is_font_item(item)) {
            return Err(format!("EPUB 加密项不是 manifest 字体资源：{href}"));
        }
    }
    let font_key: Option<[u8; 20]> = (!opf.unique_identifier.is_empty())
        .then(|| Sha1::digest(opf.unique_identifier.as_bytes()).into());
    let mut warnings = Vec::new();
    if obfuscated_fonts.values().any(|method| *method == FontObfuscation::Adobe) {
        warnings.push("暂不支持 Adobe 字体混淆，已跳过这些字体并使用系统字体；正文仍可阅读".to_string());
    }
    if font_key.is_none() && obfuscated_fonts.values().any(|method| *method == FontObfuscation::Idpf) {
        warnings.push("OPF 缺少有效的 unique-identifier，已跳过无法还原的混淆字体；正文仍可阅读".to_string());
    }
    if opf.spine.is_empty() {
        return Err("EPUB 没有可阅读的 spine 顺序".into());
    }

    let mut chapters = Vec::with_capacity(opf.spine.len());
    for id in &opf.spine {
        let item = opf
            .manifest
            .get(id)
            .ok_or_else(|| format!("spine 引用了不存在的 manifest 项：{id}"))?;
        if item.href.is_empty() {
            return Err(format!("spine 项没有有效路径：{id}"));
        }
        chapters.push(Chapter {
            id: item.id.clone(),
            title: format!("第 {} 章", chapters.len() + 1),
            href: item.href.clone(),
        });
    }

    let nav_item = opf
        .nav_id
        .as_ref()
        .and_then(|id| opf.manifest.get(id))
        .or_else(|| opf.manifest.values().find(|item| has_property(&item.properties, "nav")));
    let ncx_item = opf
        .ncx_id
        .as_ref()
        .and_then(|id| opf.manifest.get(id));

    let mut toc = Vec::new();
    if let Some(item) = nav_item {
        let bytes = read_entry_bytes(&mut archive, &item.href, MAX_METADATA_BYTES, "EPUB nav")?;
        if let Ok(parsed) = parse_nav(&bytes, &item.href) {
            toc = parsed;
        }
    }
    if toc.is_empty() {
        if let Some(item) = ncx_item {
            let bytes = read_entry_bytes(&mut archive, &item.href, MAX_METADATA_BYTES, "EPUB NCX")?;
            if let Ok(parsed) = parse_ncx(&bytes, &item.href) {
                toc = parsed;
            }
        }
    }
    apply_toc_titles(&mut chapters, &toc);

    let cover = opf
        .cover_id
        .as_ref()
        .and_then(|id| opf.manifest.get(id).cloned())
        .or_else(|| {
            opf.manifest
                .values()
                .find(|item| has_property(&item.properties, "cover-image"))
                .cloned()
        });

    Ok((
        archive,
        EpubPackage {
            title: if opf.title.is_empty() {
                "未命名 EPUB".into()
            } else {
                opf.title
            },
            author: opf.author,
            fixed_layout: opf.fixed_layout,
            manifest: opf.manifest,
            chapters,
            toc,
            cover,
            obfuscated_fonts,
            font_key,
            warnings,
        },
    ))
}

fn open_archive(path: &str) -> Result<ZipArchive<File>, String> {
    let metadata = fs::metadata(path).map_err(|error| format!("读取 EPUB 元信息失败：{error}"))?;
    if !metadata.is_file() {
        return Err("EPUB 路径不是普通文件".into());
    }
    let file = File::open(path).map_err(|error| format!("打开 EPUB 失败：{error}"))?;
    ZipArchive::new(file).map_err(|error| format!("不是有效的 EPUB ZIP：{error}"))
}

fn reject_protected_package<R: Read + std::io::Seek>(
    archive: &mut ZipArchive<R>,
) -> Result<HashMap<String, FontObfuscation>, String> {
    let protected = archive.file_names().any(|name| {
        let lower = name.to_ascii_lowercase();
        matches!(
            lower.as_str(),
            "meta-inf/rights.xml" | "meta-inf/lock.xml"
        )
    });
    if protected {
        return Err("这份 EPUB 受 DRM 或加密保护，无法在本地阅读；不会假装打开成功".into());
    }
    let encryption_path = archive.file_names()
        .find(|name| name.eq_ignore_ascii_case("META-INF/encryption.xml"))
        .map(str::to_string);
    let Some(encryption_path) = encryption_path else {
        return Ok(HashMap::new());
    };
    let bytes = read_entry_bytes(archive, &encryption_path, MAX_METADATA_BYTES, "EPUB encryption.xml")?;
    parse_font_obfuscation(&bytes)
}

fn parse_font_obfuscation(bytes: &[u8]) -> Result<HashMap<String, FontObfuscation>, String> {
    let xml = decode_xml(bytes);
    let mut reader = xml_reader(&xml);
    let mut buffer = Vec::new();
    let mut fonts = HashMap::new();
    let mut active = false;
    let mut algorithm = None;
    let mut href = None;
    let protected_error = || "这份 EPUB 含 DRM、未知加密或无效的字体混淆信息，无法在本地阅读".to_string();
    loop {
        match reader.read_event_into(&mut buffer) {
            Ok(Event::Start(event)) | Ok(Event::Empty(event)) => {
                match local_name_string(event.name().as_ref()).as_str() {
                    "EncryptedData" => {
                        if active {
                            return Err(protected_error());
                        }
                        active = true;
                        algorithm = None;
                        href = None;
                    }
                    "EncryptionMethod" => {
                        if !active || algorithm.is_some() {
                            return Err(protected_error());
                        }
                        algorithm = Some(match attr_value(&event, "Algorithm").as_deref() {
                            Some(IDPF_FONT_OBFUSCATION) => FontObfuscation::Idpf,
                            Some(ADOBE_FONT_OBFUSCATION) => FontObfuscation::Adobe,
                            _ => return Err(protected_error()),
                        });
                    }
                    "CipherReference" => {
                        if !active || href.is_some() {
                            return Err(protected_error());
                        }
                        let uri = attr_value(&event, "URI").ok_or_else(protected_error)?;
                        if is_external_reference(&uri) || uri.contains(['?', '#']) {
                            return Err(protected_error());
                        }
                        // META-INF references are relative to the ZIP root,
                        // not to the encryption.xml directory.
                        href = Some(normalize_zip_path("", &uri).ok_or_else(protected_error)?);
                    }
                    _ => {}
                }
            }
            Ok(Event::End(event)) if tag_is(event.name().as_ref(), "EncryptedData") => {
                if !active {
                    return Err(protected_error());
                }
                let path = href.take().ok_or_else(protected_error)?;
                let method = algorithm.take().ok_or_else(protected_error)?;
                if fonts.insert(path, method).is_some() {
                    return Err(protected_error());
                }
                active = false;
            }
            Ok(Event::Eof) => break,
            Err(error) => return Err(format!("解析 EPUB encryption.xml 失败：{error}")),
            _ => {}
        }
        buffer.clear();
    }
    if active {
        return Err(protected_error());
    }
    Ok(fonts)
}

fn is_font_item(item: &ManifestItem) -> bool {
    let media_type = item.media_type.to_ascii_lowercase();
    media_type.starts_with("font/") || matches!(media_type.as_str(),
        "application/vnd.ms-opentype" | "application/font-sfnt" |
        "application/font-woff" | "application/x-font-ttf" |
        "application/x-font-opentype" | "application/x-font-otf")
}

fn read_entry_bytes<R: Read + std::io::Seek>(
    archive: &mut ZipArchive<R>,
    name: &str,
    limit: u64,
    label: &str,
) -> Result<Vec<u8>, String> {
    let mut entry = archive
        .by_name(name)
        .map_err(|error| format!("{label}缺少或无法读取 `{name}`：{error}"))?;
    if entry.is_dir() {
        return Err(format!("{label}路径是目录：{name}"));
    }
    if entry.size() > limit {
        return Err(format!(
            "{label}超过 {}MB 单资源上限",
            limit / 1024 / 1024
        ));
    }
    let capacity = usize::try_from(entry.size())
        .unwrap_or(usize::MAX)
        .min(usize::try_from(limit).unwrap_or(usize::MAX));
    let mut bytes = Vec::with_capacity(capacity);
    entry
        .by_ref()
        .take(limit.saturating_add(1))
        .read_to_end(&mut bytes)
        .map_err(|error| format!("读取{label}失败：{error}"))?;
    if bytes.len() as u64 > limit {
        return Err(format!("{label}超过单资源上限"));
    }
    Ok(bytes)
}

fn parse_container(bytes: &[u8]) -> Result<String, String> {
    let xml = decode_xml(bytes);
    let mut reader = xml_reader(&xml);
    let mut buffer = Vec::new();
    loop {
        match reader.read_event_into(&mut buffer) {
            Ok(Event::Start(event)) | Ok(Event::Empty(event))
                if tag_is(event.name().as_ref(), "rootfile") =>
            {
                if let Some(path) = attr_value(&event, "full-path") {
                    return normalize_zip_path("", &path)
                        .ok_or_else(|| "container.xml 的 rootfile 路径越出 EPUB 根目录".into());
                }
            }
            Ok(Event::Eof) => break,
            Err(error) => return Err(format!("解析 container.xml 失败：{error}")),
            _ => {}
        }
        buffer.clear();
    }
    Err("container.xml 没有 rootfile".into())
}

fn parse_opf(bytes: &[u8], opf_dir: &str) -> Result<OpfData, String> {
    let xml = decode_xml(bytes);
    let mut reader = xml_reader(&xml);
    let mut buffer = Vec::new();
    let mut data = OpfData::default();
    let mut capture: Option<XmlCapture> = None;
    let mut unique_identifier_id = None;

    loop {
        match reader.read_event_into(&mut buffer) {
            Ok(Event::Start(event)) => {
                let name = local_name_string(event.name().as_ref());
                match name.as_str() {
                    "package" => unique_identifier_id = attr_value(&event, "unique-identifier"),
                    "identifier" if capture.is_none() => {
                        let id = attr_value(&event, "id");
                        if id.is_some() && id == unique_identifier_id {
                            capture = Some(XmlCapture::Identifier(String::new()));
                        }
                    }
                    "item" => add_manifest_item(&event, opf_dir, &mut data)?,
                    "itemref" => {
                        if let Some(idref) = attr_value(&event, "idref") {
                            data.spine.push(idref);
                        }
                    }
                    "spine" => {
                        if let Some(toc_id) = attr_value(&event, "toc") {
                            data.ncx_id = Some(toc_id);
                        }
                    }
                    "title" if capture.is_none() => {
                        capture = Some(XmlCapture::Title(String::new()));
                    }
                    "creator" if capture.is_none() => {
                        capture = Some(XmlCapture::Author(String::new()));
                    }
                    "meta" if capture.is_none() => {
                        capture = Some(XmlCapture::Meta {
                            name: attr_value(&event, "name"),
                            property: attr_value(&event, "property"),
                            content: attr_value(&event, "content"),
                            text: String::new(),
                        });
                    }
                    _ => {}
                }
            }
            Ok(Event::Empty(event)) => {
                let name = local_name_string(event.name().as_ref());
                match name.as_str() {
                    "item" => add_manifest_item(&event, opf_dir, &mut data)?,
                    "itemref" => {
                        if let Some(idref) = attr_value(&event, "idref") {
                            data.spine.push(idref);
                        }
                    }
                    "meta" => apply_meta(
                        &mut data,
                        attr_value(&event, "name"),
                        attr_value(&event, "property"),
                        attr_value(&event, "content"),
                        String::new(),
                    ),
                    _ => {}
                }
            }
            Ok(Event::Text(event)) => {
                if let Some(capture) = capture.as_mut() {
                    capture.push(&event_text(&Event::Text(event)));
                }
            }
            Ok(Event::CData(event)) => {
                if let Some(capture) = capture.as_mut() {
                    capture.push(event.as_ref());
                }
            }
            Ok(Event::GeneralRef(event)) => {
                if let Some(capture) = capture.as_mut() {
                    let reference = format!("&{};", event.as_ref());
                    capture.push(&quick_xml::escape::unescape(&reference)
                        .map_err(|error| format!("解析 OPF 字符引用失败：{error}"))?);
                }
            }
            Ok(Event::End(event)) => {
                let name = local_name_string(event.name().as_ref());
                if matches!(name.as_str(), "identifier" | "title" | "creator" | "meta") {
                    if let Some(active) = capture.take() {
                        match active {
                            XmlCapture::Identifier(text) => {
                                // EPUB 3.3 section 4.4.3 removes XML whitespace
                                // only, not other Unicode whitespace.
                                data.unique_identifier = text.chars()
                                    .filter(|character| !matches!(character, ' ' | '\t' | '\r' | '\n'))
                                    .collect();
                            }
                            XmlCapture::Title(text) => {
                                if data.title.is_empty() && !text.trim().is_empty() {
                                    data.title = clean_xml_text(&text);
                                }
                            }
                            XmlCapture::Author(text) => {
                                if data.author.is_empty() && !text.trim().is_empty() {
                                    data.author = clean_xml_text(&text);
                                }
                            }
                            XmlCapture::Meta {
                                name,
                                property,
                                content,
                                text,
                            } => apply_meta(&mut data, name, property, content, text),
                        }
                    }
                }
            }
            Ok(Event::Eof) => break,
            Err(error) => return Err(format!("解析 OPF 失败：{error}")),
            _ => {}
        }
        buffer.clear();
    }

    if data.manifest.is_empty() {
        return Err("OPF 没有 manifest".into());
    }
    Ok(data)
}

#[derive(Debug)]
enum XmlCapture {
    Identifier(String),
    Title(String),
    Author(String),
    Meta {
        name: Option<String>,
        property: Option<String>,
        content: Option<String>,
        text: String,
    },
}

impl XmlCapture {
    fn push(&mut self, value: &str) {
        match self {
            Self::Identifier(text) | Self::Title(text) | Self::Author(text) => text.push_str(value),
            Self::Meta { text, .. } => text.push_str(value),
        }
    }
}

fn add_manifest_item(
    event: &BytesStart<'_>,
    opf_dir: &str,
    data: &mut OpfData,
) -> Result<(), String> {
    let id = attr_value(event, "id").unwrap_or_default();
    let raw_href = attr_value(event, "href").unwrap_or_default();
    let href = normalize_zip_path(opf_dir, split_reference(&raw_href).0.as_str())
        .ok_or_else(|| format!("manifest 项路径越出 EPUB 根目录：{raw_href}"))?;
    let media_type = attr_value(event, "media-type").unwrap_or_default();
    let properties = attr_value(event, "properties").unwrap_or_default();
    if id.is_empty() || href.is_empty() {
        return Err("manifest 项缺少 id 或 href".into());
    }
    if has_property(&properties, "nav") {
        data.nav_id = Some(id.clone());
    }
    if media_type.eq_ignore_ascii_case("application/x-dtbncx+xml") {
        data.ncx_id = Some(id.clone());
    }
    data.manifest.insert(
        id.clone(),
        ManifestItem {
            id,
            href,
            media_type,
            properties,
        },
    );
    Ok(())
}

fn apply_meta(
    data: &mut OpfData,
    name: Option<String>,
    property: Option<String>,
    content: Option<String>,
    text: String,
) {
    let key = property
        .as_deref()
        .or(name.as_deref())
        .unwrap_or_default()
        .to_ascii_lowercase();
    let value = content.unwrap_or_else(|| clean_xml_text(&text));
    if key == "cover" && !value.is_empty() {
        data.cover_id = Some(value.clone());
    }
    if key.contains("rendition:layout") {
        data.fixed_layout = value.eq_ignore_ascii_case("pre-paginated")
            || value.eq_ignore_ascii_case("fixed")
            || key.contains("pre-paginated");
    }
    if key == "fixed-layout" {
        data.fixed_layout = value.eq_ignore_ascii_case("true") || value == "1";
    }
}

fn parse_nav(bytes: &[u8], nav_href: &str) -> Result<Vec<TocNode>, String> {
    let xml = decode_xml(bytes);
    let mut reader = xml_reader(&xml);
    let mut buffer = Vec::new();
    let mut nav_seen = 0usize;
    let mut selected_nav = false;
    let mut nav_context: Vec<bool> = Vec::new();
    let mut li_stack: Vec<TocNode> = Vec::new();
    let mut roots = Vec::new();
    let mut toc_nodes = 0usize;
    let mut link_capture: Option<String> = None;
    let mut link_href: Option<String> = None;

    loop {
        match reader.read_event_into(&mut buffer) {
            Ok(Event::Start(event)) => {
                let name = local_name_string(event.name().as_ref());
                if name == "nav" {
                    nav_seen += 1;
                    let type_value = attr_value(&event, "type");
                    let is_toc = type_value
                        .as_deref()
                        .map(|value| value.split_whitespace().any(|part| part.eq_ignore_ascii_case("toc")))
                        .unwrap_or(false);
                    if is_toc && !selected_nav {
                        // A typed EPUB3 TOC wins over a first untyped/landmarks
                        // candidate collected earlier in the document.
                        roots.clear();
                        li_stack.clear();
                        toc_nodes = 0;
                        selected_nav = true;
                    }
                    nav_context.push(is_toc || (!selected_nav && nav_seen == 1 && type_value.is_none()));
                } else if name == "li" && nav_context.last().copied().unwrap_or(false) {
                    toc_nodes += 1;
                    if toc_nodes > MAX_TOC_NODES || li_stack.len() >= MAX_TOC_DEPTH {
                        return Err(format!(
                            "EPUB 目录超过限制（最多 {MAX_TOC_NODES} 项、{MAX_TOC_DEPTH} 层）"
                        ));
                    }
                    li_stack.push(TocNode {
                        title: String::new(),
                        href: String::new(),
                        children: Vec::new(),
                    });
                } else if name == "a" && !li_stack.is_empty() && nav_context.last().copied().unwrap_or(false) {
                    link_capture = Some(String::new());
                    link_href = attr_value(&event, "href");
                }
            }
            Ok(Event::Empty(event)) => {
                let name = local_name_string(event.name().as_ref());
                if name == "a" && !li_stack.is_empty() && nav_context.last().copied().unwrap_or(false) {
                    let href = attr_value(&event, "href").unwrap_or_default();
                    li_stack.last_mut().unwrap().href = resolve_nav_href(nav_href, &href);
                }
            }
            Ok(Event::Text(event)) => {
                if let Some(text) = link_capture.as_mut() {
                    text.push_str(&event_text(&Event::Text(event)));
                }
            }
            Ok(Event::CData(event)) => {
                if let Some(text) = link_capture.as_mut() {
                    text.push_str(event.as_ref());
                }
            }
            Ok(Event::End(event)) => {
                let name = local_name_string(event.name().as_ref());
                if name == "a" {
                    if let Some(text) = link_capture.take() {
                        if let Some(node) = li_stack.last_mut() {
                            node.title = clean_xml_text(&text);
                            node.href = resolve_nav_href(nav_href, link_href.as_deref().unwrap_or(""));
                        }
                    }
                    link_href = None;
                } else if name == "li" && !li_stack.is_empty() && nav_context.last().copied().unwrap_or(false) {
                    let node = li_stack.pop().unwrap();
                    if let Some(parent) = li_stack.last_mut() {
                        parent.children.push(node);
                    } else {
                        roots.push(node);
                    }
                } else if name == "nav" {
                    nav_context.pop();
                }
            }
            Ok(Event::Eof) => break,
            Err(error) => return Err(format!("解析 EPUB nav 失败：{error}")),
            _ => {}
        }
        buffer.clear();
    }

    roots.retain(|node| !node.title.is_empty() || !node.href.is_empty());
    if roots.is_empty() {
        return Err("nav 没有目录项".into());
    }
    Ok(roots)
}

fn parse_ncx(bytes: &[u8], ncx_href: &str) -> Result<Vec<TocNode>, String> {
    let xml = decode_xml(bytes);
    let mut reader = xml_reader(&xml);
    let mut buffer = Vec::new();
    let mut stack: Vec<TocNode> = Vec::new();
    let mut roots = Vec::new();
    let mut toc_nodes = 0usize;
    let mut text_capture = false;
    let mut text_value = String::new();

    loop {
        match reader.read_event_into(&mut buffer) {
            Ok(Event::Start(event)) => {
                let name = local_name_string(event.name().as_ref());
                match name.as_str() {
                    "navpoint" => {
                        toc_nodes += 1;
                        if toc_nodes > MAX_TOC_NODES || stack.len() >= MAX_TOC_DEPTH {
                            return Err(format!(
                                "EPUB 目录超过限制（最多 {MAX_TOC_NODES} 项、{MAX_TOC_DEPTH} 层）"
                            ));
                        }
                        stack.push(TocNode {
                            title: String::new(),
                            href: String::new(),
                            children: Vec::new(),
                        });
                    }
                    "text" if !stack.is_empty() => {
                        text_capture = true;
                        text_value.clear();
                    }
                    "content" if !stack.is_empty() => {
                        if let Some(src) = attr_value(&event, "src") {
                            stack.last_mut().unwrap().href = resolve_nav_href(ncx_href, &src);
                        }
                    }
                    _ => {}
                }
            }
            Ok(Event::Empty(event)) => {
                if tag_is(event.name().as_ref(), "content") && !stack.is_empty() {
                    if let Some(src) = attr_value(&event, "src") {
                        stack.last_mut().unwrap().href = resolve_nav_href(ncx_href, &src);
                    }
                }
            }
            Ok(Event::Text(event)) => {
                if text_capture {
                    text_value.push_str(&event_text(&Event::Text(event)));
                }
            }
            Ok(Event::CData(event)) => {
                if text_capture {
                    text_value.push_str(event.as_ref());
                }
            }
            Ok(Event::End(event)) => {
                let name = local_name_string(event.name().as_ref());
                if name == "text" {
                    if let Some(node) = stack.last_mut() {
                        node.title = clean_xml_text(&text_value);
                    }
                    text_capture = false;
                } else if name == "navpoint" && !stack.is_empty() {
                    let node = stack.pop().unwrap();
                    if let Some(parent) = stack.last_mut() {
                        parent.children.push(node);
                    } else {
                        roots.push(node);
                    }
                }
            }
            Ok(Event::Eof) => break,
            Err(error) => return Err(format!("解析 EPUB NCX 失败：{error}")),
            _ => {}
        }
        buffer.clear();
    }

    if roots.is_empty() {
        return Err("NCX 没有 navPoint".into());
    }
    Ok(roots)
}

fn apply_toc_titles(chapters: &mut [Chapter], toc: &[TocNode]) {
    fn visit<'a>(node: &'a TocNode, chapters: &mut [Chapter]) {
        let path = split_reference(&node.href).0;
        if !path.is_empty() && !node.title.is_empty() {
            if let Some((index, chapter)) = chapters
                .iter_mut()
                .enumerate()
                .find(|(_, chapter)| chapter.href == path)
            {
                // A nested footnote/annotation may point back to the same
                // XHTML file.  Keep the first spine-level title instead of
                // replacing it with "Note" or another descendant label.
                let fallback = format!("第 {} 章", index + 1);
                if chapter.title == fallback {
                    chapter.title = node.title.clone();
                }
            }
        }
        for child in &node.children {
            visit(child, chapters);
        }
    }
    for node in toc {
        visit(node, chapters);
    }
}

fn toc_json(node: &TocNode) -> Value {
    json!({
        "title": node.title,
        "href": node.href,
        "children": node.children.iter().map(toc_json).collect::<Vec<_>>(),
    })
}

fn inline_html<R: Read + std::io::Seek>(
    archive: &mut ZipArchive<R>,
    package: &EpubPackage,
    source: &str,
    chapter_href: &str,
    budget: &mut RenderBudget,
) -> Result<String, String> {
    let mut output = String::with_capacity(source.len().min(MAX_CHAPTER_BYTES as usize));
    let mut cursor = 0usize;
    while cursor < source.len() {
        let Some(relative_start) = source[cursor..].find('<') else {
            output.push_str(&escape_html_text(&source[cursor..]));
            break;
        };
        let start = cursor + relative_start;
        output.push_str(&escape_html_text(&source[cursor..start]));

        if source[start..].starts_with("<!--") {
            if let Some(end) = source[start + 4..].find("-->") {
                cursor = start + 4 + end + 3;
            } else {
                break;
            }
            continue;
        }
        let Some(tag_end) = find_tag_end(source, start) else {
            output.push_str("&lt;");
            cursor = start + 1;
            continue;
        };
        let raw_tag = &source[start..=tag_end];
        let Some(parsed) = parse_tag(raw_tag) else {
            output.push_str("&lt;");
            cursor = start + 1;
            continue;
        };
        let name = parsed.name.to_ascii_lowercase();
        if parsed.closing {
            if !matches!(name.as_str(), "script" | "iframe" | "object" | "embed" | "applet" | "form" | "base") {
                output.push_str(&format!("</{}>", parsed.name));
            }
            cursor = tag_end + 1;
            continue;
        }

        if matches!(name.as_str(), "script" | "iframe" | "object" | "embed" | "applet" | "form" | "base") {
            cursor = skip_tag_block(source, tag_end + 1, &name);
            continue;
        }
        if name == "style" {
            let content_start = tag_end + 1;
            let (content_end, after_close) = find_close_tag(source, content_start, "style");
            let css = &source[content_start..content_end];
            let css = rewrite_css(archive, package, css, chapter_href, budget, 0)?;
            output.push_str("<style>");
            output.push_str(&css);
            output.push_str("</style>");
            cursor = after_close;
            continue;
        }
        if name == "link" && is_stylesheet(&parsed.attrs) {
            if let Some(href) = attr_lookup(&parsed.attrs, "href") {
                if let Some(css_path) = resolve_internal_path(chapter_href, href) {
                    match load_css(archive, package, &css_path, budget, 0) {
                        Ok(css) => {
                            output.push_str("<style>");
                            output.push_str(&css);
                            output.push_str("</style>");
                        }
                        Err(_) => budget.skipped += 1,
                    }
                } else {
                    budget.skipped += 1;
                }
            }
            cursor = tag_end + 1;
            continue;
        }

        output.push_str(&render_tag(
            archive,
            package,
            &name,
            &parsed,
            chapter_href,
            budget,
        )?);
        cursor = tag_end + 1;
    }
    Ok(output)
}

fn render_tag<R: Read + std::io::Seek>(
    archive: &mut ZipArchive<R>,
    package: &EpubPackage,
    name: &str,
    tag: &ParsedTag,
    base_href: &str,
    budget: &mut RenderBudget,
) -> Result<String, String> {
    let mut attrs: Vec<(String, Option<String>)> = Vec::new();
    let mut internal_link: Option<String> = None;
    let mut external_link: Option<String> = None;
    for (raw_name, raw_value) in &tag.attrs {
        let lower = raw_name.to_ascii_lowercase();
        if lower.starts_with("on") || lower == "srcdoc" {
            continue;
        }
        let Some(value) = raw_value.as_deref() else {
            attrs.push((raw_name.clone(), None));
            continue;
        };
        if lower == "style" {
            let style = rewrite_css(archive, package, value, base_href, budget, 0)?;
            attrs.push((raw_name.clone(), Some(style)));
            continue;
        }
        if lower == "href" && name == "a" {
            if is_external_reference(value) {
                if is_http_url(value) {
                    external_link = Some(value.to_string());
                }
                attrs.push((raw_name.clone(), Some("#".into())));
            } else if let Some(target) = resolve_internal_link(base_href, value) {
                let fragment = split_reference(&target).1;
                internal_link = Some(target);
                attrs.push((raw_name.clone(), Some(if fragment.is_empty() {
                    "#".into()
                } else {
                    format!("#{fragment}")
                })));
            } else {
                attrs.push((raw_name.clone(), Some("#".into())));
            }
            continue;
        }
        if is_embedded_resource_attr(name, &lower) {
            if let Some(uri) = inline_resource_reference(
                archive,
                package,
                base_href,
                value,
                budget,
            ) {
                attrs.push((raw_name.clone(), Some(uri)));
            } else {
                attrs.push((raw_name.clone(), Some("about:blank".into())));
            }
            continue;
        }
        if lower == "srcset" {
            attrs.push((
                raw_name.clone(),
                Some(rewrite_srcset(archive, package, base_href, value, budget)),
            ));
            continue;
        }
        if (lower == "href" || lower == "src") && is_external_reference(value) {
            attrs.push((raw_name.clone(), Some("about:blank".into())));
            continue;
        }
        attrs.push((raw_name.clone(), Some(value.to_string())));
    }
    if let Some(target) = internal_link {
        attrs.push(("data-epub-href".into(), Some(target)));
    }
    if let Some(target) = external_link {
        attrs.push(("data-external-href".into(), Some(target)));
    }

    let mut out = String::new();
    out.push('<');
    out.push_str(&tag.name);
    for (attr_name, value) in attrs {
        out.push(' ');
        out.push_str(&attr_name);
        if let Some(value) = value {
            out.push_str("=\"");
            out.push_str(&escape_html_attr(&value));
            out.push('"');
        }
    }
    if tag.self_closing {
        out.push_str(" />");
    } else {
        out.push('>');
    }
    Ok(out)
}

fn rewrite_css<R: Read + std::io::Seek>(
    archive: &mut ZipArchive<R>,
    package: &EpubPackage,
    css: &str,
    base_href: &str,
    budget: &mut RenderBudget,
    depth: usize,
) -> Result<String, String> {
    if depth > MAX_CSS_IMPORT_DEPTH {
        budget.skipped += 1;
        return Ok(String::new());
    }
    let css = inline_css_imports(archive, package, css, base_href, budget, depth)?;
    let mut output = String::with_capacity(css.len());
    let mut cursor = 0usize;
    while let Some(relative) = find_ascii_case_insensitive(&css[cursor..], "url(") {
        let start = cursor + relative;
        output.push_str(&css[cursor..start + 4]);
        let (value, end) = parse_css_url(&css, start + 4);
        if value.trim().is_empty() || value.trim_start().starts_with('#') || is_data_url(value.trim()) {
            output.push_str(value);
        } else if let Some(uri) = inline_resource_reference(archive, package, base_href, value.trim(), budget) {
            output.push('"');
            output.push_str(&uri);
            output.push('"');
        } else {
            output.push_str("\"about:blank\"");
        }
        output.push(')');
        cursor = if end < css.len() { end + 1 } else { end };
    }
    output.push_str(&css[cursor..]);
    Ok(output)
}

fn inline_css_imports<R: Read + std::io::Seek>(
    archive: &mut ZipArchive<R>,
    package: &EpubPackage,
    css: &str,
    base_href: &str,
    budget: &mut RenderBudget,
    depth: usize,
) -> Result<String, String> {
    let mut output = String::new();
    let mut cursor = 0usize;
    while let Some(relative) = find_ascii_case_insensitive(&css[cursor..], "@import") {
        let start = cursor + relative;
        let Some(statement_end_rel) = css[start..].find(';') else {
            break;
        };
        let statement_end = start + statement_end_rel + 1;
        let tail = &css[start + 7..statement_end - 1];
        let (reference, _) = parse_css_reference(tail);
        output.push_str(&css[cursor..start]);
        if let Some(reference) = reference {
            if let Some(path) = resolve_internal_path(base_href, &reference) {
                if budget.css_stack.insert(path.clone()) {
                    match load_css_with_depth(archive, package, &path, budget, depth + 1) {
                        Ok(imported) => output.push_str(&imported),
                        Err(_) => budget.skipped += 1,
                    }
                    budget.css_stack.remove(&path);
                } else {
                    budget.skipped += 1;
                }
            } else {
                budget.skipped += 1;
            }
        } else {
            budget.skipped += 1;
        }
        cursor = statement_end;
    }
    output.push_str(&css[cursor..]);
    Ok(output)
}

fn load_css<R: Read + std::io::Seek>(
    archive: &mut ZipArchive<R>,
    package: &EpubPackage,
    path: &str,
    budget: &mut RenderBudget,
    depth: usize,
) -> Result<String, String> {
    load_css_with_depth(archive, package, path, budget, depth)
}

fn load_css_with_depth<R: Read + std::io::Seek>(
    archive: &mut ZipArchive<R>,
    package: &EpubPackage,
    path: &str,
    budget: &mut RenderBudget,
    depth: usize,
) -> Result<String, String> {
    if depth > MAX_CSS_IMPORT_DEPTH {
        return Err("CSS @import 嵌套过深".into());
    }
    let remaining = MAX_CURRENT_CHAPTER_EXPANSION.saturating_sub(budget.expanded) as u64;
    let limit = MAX_RESOURCE_BYTES.min(remaining);
    if limit == 0 {
        return Err("当前章节资源展开预算已用尽".into());
    }
    let bytes = read_entry_bytes(archive, path, limit, "CSS")?;
    reserve_budget(budget, bytes.len())?;
    let css = decode_text(&bytes);
    rewrite_css(archive, package, &css, path, budget, depth)
}

fn inline_resource_reference<R: Read + std::io::Seek>(
    archive: &mut ZipArchive<R>,
    package: &EpubPackage,
    base_href: &str,
    reference: &str,
    budget: &mut RenderBudget,
) -> Option<String> {
    if is_data_url(reference) || reference.starts_with('#') || is_external_reference(reference) {
        budget.skipped += 1;
        return None;
    }
    let path = resolve_internal_path(base_href, reference)?;
    match package.obfuscated_fonts.get(&path) {
        Some(FontObfuscation::Adobe) => {
            budget.skipped += 1;
            return None;
        }
        Some(FontObfuscation::Idpf) if package.font_key.is_none() => {
            budget.skipped += 1;
            return None;
        }
        _ => {}
    }
    let remaining = MAX_CURRENT_CHAPTER_EXPANSION.saturating_sub(budget.expanded) as u64;
    let limit = MAX_RESOURCE_BYTES.min(remaining);
    if limit == 0 {
        budget.skipped += 1;
        return None;
    }
    let mut bytes = match read_entry_bytes(archive, &path, limit, "EPUB 资源") {
        Ok(bytes) => bytes,
        Err(_) => {
            budget.skipped += 1;
            return None;
        }
    };
    if reserve_budget(budget, bytes.len()).is_err() {
        budget.skipped += 1;
        return None;
    }
    if package.obfuscated_fonts.get(&path) == Some(&FontObfuscation::Idpf) {
        if let Some(key) = package.font_key.as_ref() {
            // ZIP decompression happens first. Only the first 1040 bytes are
            // XORed; the remaining font payload is copied unchanged.
            for (index, byte) in bytes.iter_mut().take(1040).enumerate() {
                *byte ^= key[index % key.len()];
            }
        }
    }
    let mime = media_type_for(package, &path);
    Some(data_uri(&mime, &bytes))
}

fn rewrite_srcset<R: Read + std::io::Seek>(
    archive: &mut ZipArchive<R>,
    package: &EpubPackage,
    base_href: &str,
    srcset: &str,
    budget: &mut RenderBudget,
) -> String {
    srcset
        .split(',')
        .map(|candidate| {
            let mut pieces = candidate.split_whitespace();
            let Some(reference) = pieces.next() else {
                return String::new();
            };
            let rendered = inline_resource_reference(archive, package, base_href, reference, budget)
                .unwrap_or_else(|| "about:blank".into());
            let descriptor = pieces.collect::<Vec<_>>().join(" ");
            if descriptor.is_empty() {
                rendered
            } else {
                format!("{rendered} {descriptor}")
            }
        })
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join(", ")
}

fn reserve_budget(budget: &mut RenderBudget, size: usize) -> Result<(), String> {
    let next = budget
        .expanded
        .checked_add(size)
        .ok_or_else(|| "当前章节资源展开预算溢出".to_string())?;
    if next > MAX_CURRENT_CHAPTER_EXPANSION {
        return Err("当前章节资源展开后超过 64MB 上限".into());
    }
    budget.expanded = next;
    Ok(())
}

#[derive(Debug)]
struct ParsedTag {
    name: String,
    attrs: Vec<(String, Option<String>)>,
    closing: bool,
    self_closing: bool,
}

fn parse_tag(raw: &str) -> Option<ParsedTag> {
    if raw.starts_with("<!") || raw.starts_with("<?") {
        return None;
    }
    let inner = raw.strip_prefix('<')?.strip_suffix('>')?;
    let inner = inner.trim();
    let closing = inner.starts_with('/');
    if closing {
        let name = inner[1..]
            .split_whitespace()
            .next()
            .unwrap_or_default()
            .to_string();
        return (!name.is_empty()).then_some(ParsedTag {
            name,
            attrs: Vec::new(),
            closing: true,
            self_closing: false,
        });
    }
    let self_closing = inner.ends_with('/');
    let body = inner.trim_end_matches('/').trim();
    let mut index = 0usize;
    let name = take_token(body, &mut index);
    if name.is_empty() {
        return None;
    }
    let mut attrs = Vec::new();
    while index < body.len() {
        skip_spaces(body, &mut index);
        if index >= body.len() {
            break;
        }
        let attr_name = take_attr_name(body, &mut index);
        if attr_name.is_empty() {
            index += 1;
            continue;
        }
        skip_spaces(body, &mut index);
        let value = if body.as_bytes().get(index) == Some(&b'=') {
            index += 1;
            skip_spaces(body, &mut index);
            Some(take_attr_value(body, &mut index))
        } else {
            None
        };
        attrs.push((attr_name, value));
    }
    Some(ParsedTag {
        name,
        attrs,
        closing: false,
        self_closing,
    })
}

fn take_token(value: &str, index: &mut usize) -> String {
    let start = *index;
    while *index < value.len() && !value.as_bytes()[*index].is_ascii_whitespace() {
        *index += 1;
    }
    value[start..*index].to_string()
}

fn take_attr_name(value: &str, index: &mut usize) -> String {
    let start = *index;
    while *index < value.len() {
        let byte = value.as_bytes()[*index];
        if byte.is_ascii_whitespace() || byte == b'=' || byte == b'/' {
            break;
        }
        *index += 1;
    }
    value[start..*index].to_string()
}

fn take_attr_value(value: &str, index: &mut usize) -> String {
    if *index >= value.len() {
        return String::new();
    }
    let quote = value.as_bytes()[*index];
    if quote == b'"' || quote == b'\'' {
        *index += 1;
        let start = *index;
        while *index < value.len() && value.as_bytes()[*index] != quote {
            *index += 1;
        }
        let result = value[start..*index].to_string();
        if *index < value.len() {
            *index += 1;
        }
        result
    } else {
        let start = *index;
        while *index < value.len() && !value.as_bytes()[*index].is_ascii_whitespace() {
            *index += 1;
        }
        value[start..*index].trim_end_matches('/').to_string()
    }
}

fn skip_spaces(value: &str, index: &mut usize) {
    while *index < value.len() && value.as_bytes()[*index].is_ascii_whitespace() {
        *index += 1;
    }
}

fn find_tag_end(value: &str, start: usize) -> Option<usize> {
    let mut quote = None;
    for (offset, byte) in value.as_bytes()[start + 1..].iter().enumerate() {
        let index = start + 1 + offset;
        if let Some(active) = quote {
            if *byte == active {
                quote = None;
            }
        } else if *byte == b'"' || *byte == b'\'' {
            quote = Some(*byte);
        } else if *byte == b'>' {
            return Some(index);
        }
    }
    None
}

fn find_close_tag(value: &str, start: usize, name: &str) -> (usize, usize) {
    let needle = format!("</{name}");
    if let Some(relative) = find_ascii_case_insensitive(&value[start..], &needle) {
        let close_start = start + relative;
        if let Some(end) = find_tag_end(value, close_start) {
            return (close_start, end + 1);
        }
    }
    (value.len(), value.len())
}

fn skip_tag_block(value: &str, start: usize, name: &str) -> usize {
    let (_, after) = find_close_tag(value, start, name);
    after
}

fn is_stylesheet(attrs: &[(String, Option<String>)]) -> bool {
    attr_lookup(attrs, "rel")
        .map(|value| value.split_whitespace().any(|part| part.eq_ignore_ascii_case("stylesheet")))
        .unwrap_or(false)
}

fn is_embedded_resource_attr(tag: &str, attr: &str) -> bool {
    matches!(
        (tag, attr),
        ("img", "src")
            | ("image", "href")
            | ("image", "xlink:href")
            | ("source", "src")
            | ("video", "poster")
            | ("audio", "src")
            | ("object", "data")
            | ("body", "background")
    )
}

fn attr_lookup<'a>(attrs: &'a [(String, Option<String>)], key: &str) -> Option<&'a str> {
    attrs.iter().find_map(|(name, value)| {
        name.eq_ignore_ascii_case(key)
            .then_some(value.as_deref())
            .flatten()
    })
}

fn resolve_internal_link(base_href: &str, reference: &str) -> Option<String> {
    if reference.trim().starts_with('#') {
        return Some(format!("{}{}", base_href, reference.trim()));
    }
    if is_external_reference(reference) {
        return None;
    }
    resolve_internal_path(base_href, reference).map(|path| {
        let fragment = split_reference(reference).1;
        if fragment.is_empty() {
            path
        } else {
            format!("{path}#{fragment}")
        }
    })
}

fn resolve_internal_path(base_href: &str, reference: &str) -> Option<String> {
    let path = split_reference(reference).0;
    normalize_zip_path(parent_zip_path(base_href).as_str(), path.as_str())
}

fn resolve_nav_href(base_href: &str, reference: &str) -> String {
    let (path, fragment) = split_reference(reference);
    let normalized = normalize_zip_path(parent_zip_path(base_href).as_str(), path.as_str())
        .unwrap_or_default();
    if fragment.is_empty() {
        normalized
    } else {
        format!("{normalized}#{fragment}")
    }
}

fn normalize_zip_path(base_dir: &str, raw_path: &str) -> Option<String> {
    let decoded = percent_decode(raw_path.trim())?;
    if decoded.starts_with('/') || decoded.contains('\\') {
        return None;
    }
    let mut parts = Vec::new();
    if !base_dir.is_empty() {
        for component in base_dir.split('/') {
            if !component.is_empty() && component != "." {
                parts.push(component.to_string());
            }
        }
    }
    for component in decoded.split('/') {
        match component {
            "" | "." => {}
            ".." => {
                parts.pop()?;
            }
            value => parts.push(value.to_string()),
        }
    }
    (!parts.is_empty()).then(|| parts.join("/"))
}

fn parent_zip_path(path: &str) -> String {
    path.rsplit_once('/').map(|(parent, _)| parent).unwrap_or_default().to_string()
}

fn split_reference(reference: &str) -> (String, String) {
    let (path_and_query, fragment) = reference
        .split_once('#')
        .map(|(path, fragment)| (path, fragment.to_string()))
        .unwrap_or((reference, String::new()));
    let path = path_and_query
        .split_once('?')
        .map(|(path, _)| path)
        .unwrap_or(path_and_query);
    (percent_decode(path).unwrap_or_default(), fragment)
}

fn percent_decode(value: &str) -> Option<String> {
    let bytes = value.as_bytes();
    let mut output = Vec::with_capacity(bytes.len());
    let mut index = 0usize;
    while index < bytes.len() {
        if bytes[index] == b'%' {
            if index + 2 >= bytes.len() {
                return None;
            }
            let high = hex_digit(bytes[index + 1])?;
            let low = hex_digit(bytes[index + 2])?;
            output.push((high << 4) | low);
            index += 3;
        } else {
            output.push(bytes[index]);
            index += 1;
        }
    }
    String::from_utf8(output).ok()
}

fn hex_digit(value: u8) -> Option<u8> {
    match value {
        b'0'..=b'9' => Some(value - b'0'),
        b'a'..=b'f' => Some(value - b'a' + 10),
        b'A'..=b'F' => Some(value - b'A' + 10),
        _ => None,
    }
}

fn is_external_reference(value: &str) -> bool {
    let value = value.trim();
    if value.starts_with('#') || value.starts_with("./") || value.starts_with("../") || value.starts_with('/') {
        return false;
    }
    value
        .find(':')
        .map(|colon| value[..colon].chars().all(|c| c.is_ascii_alphanumeric() || "+.-".contains(c)))
        .unwrap_or(false)
}

fn is_http_url(value: &str) -> bool {
    value.trim_start().to_ascii_lowercase().starts_with("http://")
        || value.trim_start().to_ascii_lowercase().starts_with("https://")
}

fn is_data_url(value: &str) -> bool {
    value.trim_start().to_ascii_lowercase().starts_with("data:")
}

fn media_type_for(package: &EpubPackage, path: &str) -> String {
    package
        .manifest
        .values()
        .find(|item| item.href == path)
        .map(|item| item.media_type.clone())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| mime_guess::from_path(path).first_or_octet_stream().essence_str().to_string())
}

fn is_image_media_type(media_type: &str, path: &str) -> bool {
    media_type.to_ascii_lowercase().starts_with("image/")
        || matches!(
            Path::new(path).extension().and_then(|value| value.to_str()).unwrap_or_default().to_ascii_lowercase().as_str(),
            "jpg" | "jpeg" | "png" | "gif" | "webp" | "svg" | "avif"
        )
}

fn has_property(properties: &str, wanted: &str) -> bool {
    properties
        .split_whitespace()
        .any(|value| value.eq_ignore_ascii_case(wanted))
}

fn data_uri(media_type: &str, bytes: &[u8]) -> String {
    use base64::Engine;
    format!(
        "data:{};base64,{}",
        if media_type.is_empty() { "application/octet-stream" } else { media_type },
        base64::engine::general_purpose::STANDARD.encode(bytes)
    )
}

fn html_to_text(html: &str) -> String {
    let mut text = String::with_capacity(html.len());
    let mut index = 0usize;
    let mut in_script = false;
    let mut in_style = false;
    while index < html.len() {
        if html[index..].starts_with("<!--") {
            if let Some(end) = html[index + 4..].find("-->") {
                index += end + 7;
            } else {
                break;
            }
            continue;
        }
        if html.as_bytes()[index] == b'<' {
            if let Some(end) = find_tag_end(html, index) {
                let raw = &html[index..=end];
                let lower = raw.to_ascii_lowercase();
                if lower.starts_with("<script") {
                    in_script = true;
                } else if lower.starts_with("</script") {
                    in_script = false;
                } else if lower.starts_with("<style") {
                    in_style = true;
                } else if lower.starts_with("</style") {
                    in_style = false;
                } else if !in_script && !in_style && (lower.starts_with("<br") || lower.starts_with("</p") || lower.starts_with("</div") || lower.starts_with("</li") || lower.starts_with("</h")) {
                    text.push('\n');
                }
                index = end + 1;
                continue;
            }
        }
        let rest = &html[index..];
        let ch = rest.chars().next().expect("index is on a character boundary");
        if !in_script && !in_style {
            text.push(ch);
        }
        index += ch.len_utf8();
    }
    decode_html_entities(&text)
}

fn excerpt_around(text: &str, folded_start: usize, folded_end: usize) -> String {
    let folded = text.to_lowercase();
    let start_chars = folded[..folded_start.min(folded.len())].chars().count();
    let end_chars = folded[..folded_end.min(folded.len())].chars().count();
    let chars = text.chars().collect::<Vec<_>>();
    let start = start_chars.saturating_sub(MAX_EXCERPT_CHARS / 2);
    let end = (end_chars + MAX_EXCERPT_CHARS / 2).min(chars.len());
    let mut excerpt = chars[start..end].iter().collect::<String>();
    if start > 0 {
        excerpt.insert_str(0, "…");
    }
    if end < chars.len() {
        excerpt.push('…');
    }
    excerpt
}

fn decode_html_entities(value: &str) -> String {
    quick_xml::escape::unescape(value)
        .map(|decoded| decoded.into_owned())
        .unwrap_or_else(|_| value.to_string())
}

fn escape_html_text(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

fn escape_html_attr(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('"', "&quot;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

fn clean_xml_text(value: &str) -> String {
    decode_html_entities(value).split_whitespace().collect::<Vec<_>>().join(" ")
}

fn decode_text(bytes: &[u8]) -> String {
    if bytes.starts_with(&[0xFF, 0xFE]) {
        let words = bytes[2..]
            .chunks_exact(2)
            .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
            .collect::<Vec<_>>();
        return String::from_utf16_lossy(&words);
    }
    if bytes.starts_with(&[0xFE, 0xFF]) {
        let words = bytes[2..]
            .chunks_exact(2)
            .map(|pair| u16::from_be_bytes([pair[0], pair[1]]))
            .collect::<Vec<_>>();
        return String::from_utf16_lossy(&words);
    }
    String::from_utf8_lossy(bytes).trim_start_matches('\u{feff}').to_string()
}

fn decode_xml(bytes: &[u8]) -> String {
    decode_text(bytes)
}

fn xml_reader(xml: &str) -> Reader<Cursor<&[u8]>> {
    let mut reader = Reader::from_reader(Cursor::new(xml.as_bytes()));
    reader.config_mut().trim_text(false);
    reader
}

fn event_text(event: &Event<'_>) -> String {
    match event {
        Event::Text(value) => quick_xml::escape::unescape(value.as_ref())
            .map(|text| text.into_owned())
            .unwrap_or_else(|_| value.as_ref().to_string()),
        Event::CData(value) => value.as_ref().to_string(),
        _ => String::new(),
    }
}

fn attr_value(event: &BytesStart<'_>, wanted: &str) -> Option<String> {
    event
        .attributes()
        .with_checks(false)
        .filter_map(Result::ok)
        .find_map(|attribute| {
            let name = local_name_string(attribute.key.as_ref());
            if !name.eq_ignore_ascii_case(wanted) {
                return None;
            }
            let raw = attribute.value.as_ref();
            Some(
                quick_xml::escape::unescape(raw)
                    .map(|value| value.into_owned())
                    .unwrap_or_else(|_| raw.to_string()),
            )
        })
}

fn tag_is(name: &str, wanted: &str) -> bool {
    local_name_string(name).eq_ignore_ascii_case(wanted)
}

fn local_name_string(name: &str) -> String {
    name.rsplit(':').next().unwrap_or(name).to_string()
}

fn find_ascii_case_insensitive(value: &str, needle: &str) -> Option<usize> {
    value
        .char_indices()
        .find_map(|(index, _)| value.get(index..)?.get(..needle.len()).filter(|part| part.eq_ignore_ascii_case(needle)).map(|_| index))
}

fn parse_css_url(value: &str, start: usize) -> (&str, usize) {
    let mut index = start;
    while index < value.len() && value.as_bytes()[index].is_ascii_whitespace() {
        index += 1;
    }
    let quote = value.as_bytes().get(index).copied().filter(|byte| *byte == b'"' || *byte == b'\'');
    if let Some(quote) = quote {
        index += 1;
        let content_start = index;
        while index < value.len() && value.as_bytes()[index] != quote {
            index += 1;
        }
        let content_end = index;
        while index < value.len() && value.as_bytes()[index] != b')' {
            index += 1;
        }
        return (&value[content_start..content_end], index.min(value.len()));
    }
    let content_start = index;
    while index < value.len() && value.as_bytes()[index] != b')' {
        index += 1;
    }
    (&value[content_start..index].trim_end(), index.min(value.len()))
}

fn parse_css_reference(value: &str) -> (Option<String>, usize) {
    let value = value.trim();
    if value.starts_with("url(") {
        let (reference, end) = parse_css_url(value, 4);
        return (Some(reference.trim().to_string()), end);
    }
    let unquoted = value.trim_matches(|character| character == '"' || character == '\'');
    let reference = unquoted.split_whitespace().next().unwrap_or_default();
    if reference.is_empty() {
        (None, 0)
    } else {
        (Some(reference.to_string()), reference.len())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use zip::write::SimpleFileOptions;

    struct FontFixture {
        path: std::path::PathBuf,
    }

    impl Drop for FontFixture {
        fn drop(&mut self) {
            let _ = fs::remove_file(&self.path);
        }
    }

    fn font_fixture(algorithm: &str, font: &[u8], rights: bool, reference: &str) -> FontFixture {
        let path = std::env::temp_dir().join(format!(
            "oneomi-epub-font-{}-{}.epub", std::process::id(),
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()
        ));
        let file = File::create(&path).unwrap();
        let mut writer = zip::ZipWriter::new(file);
        let opf = concat!(
            "<opf:package xmlns:opf=\"http://www.idpf.org/2007/opf\" unique-identifier=\"book-id\" version=\"3.0\">",
            "<opf:metadata xmlns:dc=\"http://purl.org/dc/elements/1.1/\"><dc:title>Font fixture</dc:title>",
            "<dc:identifier id=\"other-id\">wrong-first-identifier</dc:identifier>",
            "<dc:identifier id=\"book-id\"> \t urn:uuid:\n fixture&#xD;id&#xA;\u{00a0}&amp;é </dc:identifier></opf:metadata>",
            "<opf:manifest><opf:item id=\"chapter\" href=\"Text/one.xhtml\" media-type=\"application/xhtml+xml\"/>",
            "<opf:item id=\"font\" href=\"Fonts/obfuscated.ttf\" media-type=\"font/ttf\"/></opf:manifest>",
            "<opf:spine><opf:itemref idref=\"chapter\"/></opf:spine></opf:package>"
        );
        let encryption = format!(
            "<encryption xmlns=\"urn:oasis:names:tc:opendocument:xmlns:container\" xmlns:enc=\"http://www.w3.org/2001/04/xmlenc#\"><enc:EncryptedData><enc:EncryptionMethod Algorithm=\"{algorithm}\"/><enc:CipherData><enc:CipherReference URI=\"{reference}\"/></enc:CipherData></enc:EncryptedData></encryption>"
        );
        let entries = [
            ("mimetype", b"application/epub+zip".as_slice()),
            ("META-INF/container.xml", br#"<container><rootfiles><rootfile full-path="OPS/package.opf"/></rootfiles></container>"#),
            ("OPS/package.opf", opf.as_bytes()),
            ("META-INF/encryption.xml", encryption.as_bytes()),
            ("OPS/Text/one.xhtml", br#"<html><head><style>@font-face{font-family:Book;src:url('../Fonts/obfuscated.ttf')}</style></head><body><p>Readable body needle</p></body></html>"#),
            ("OPS/Fonts/obfuscated.ttf", font),
        ];
        for (name, bytes) in entries {
            writer.start_file(name, SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated)).unwrap();
            writer.write_all(bytes).unwrap();
        }
        if rights {
            writer.start_file("META-INF/rights.xml", SimpleFileOptions::default()).unwrap();
            writer.write_all(b"<rights/>").unwrap();
        }
        writer.finish().unwrap();
        FontFixture { path }
    }

    #[test]
    fn html_to_text_preserves_multibyte_text_and_skips_scripts() {
        let html = "<body><p>中文搜索关键词</p><script>ignore 中文</script><p>café</p></body>";
        assert_eq!(html_to_text(html), "中文搜索关键词\ncafé\n");
    }

    #[test]
    fn restores_idpf_font_bytes_from_real_zip_using_unique_identifier() {
        use base64::Engine;
        // Reference SHA-1 generated independently with Node's crypto module.
        let key = [0xc2, 0xdd, 0xf8, 0xf1, 0xa1, 0xfe, 0xe8, 0x12, 0xbf, 0x77,
            0x47, 0xf2, 0x1e, 0xbf, 0xb2, 0x96, 0x49, 0x88, 0x4c, 0xa3];
        for length in [12, 1040, 1300] {
            let mut original = (0..length).map(|index| (index % 251) as u8).collect::<Vec<_>>();
            original[..4].copy_from_slice(&[0, 1, 0, 0]);
            let mut obfuscated = original.clone();
            for (index, byte) in obfuscated.iter_mut().take(1040).enumerate() {
                *byte ^= key[index % key.len()];
            }
            let fixture = font_fixture(IDPF_FONT_OBFUSCATION, &obfuscated, false, "OPS/Fonts/obfuscated.ttf");
            let path = fixture.path.to_string_lossy().into_owned();
            let (_, package) = load_package(&path).unwrap();
            assert_eq!(package.font_key, Some(key));
            assert_eq!(epub_open_impl(path.clone()).unwrap()["chapters"][0]["href"], "OPS/Text/one.xhtml");
            let chapter = epub_chapter_impl(path.clone(), "OPS/Text/one.xhtml".into()).unwrap();
            let html = chapter["html"].as_str().unwrap();
            assert!(html.contains("Readable body needle"));
            assert_eq!(chapter["skipped"], 0);
            let base64 = html.split("data:font/ttf;base64,").nth(1).unwrap().split('"').next().unwrap();
            let restored = base64::engine::general_purpose::STANDARD.decode(base64).unwrap();
            assert_eq!(restored, original, "restored font length {length}");
            assert_eq!(epub_search_impl(path, "needle".into()).unwrap()["hits"].as_array().unwrap().len(), 1);
        }
    }

    #[test]
    fn skips_adobe_fonts_but_keeps_body_and_refuses_actual_drm() {
        let fixture = font_fixture(ADOBE_FONT_OBFUSCATION, &[1, 2, 3, 4], false, "OPS/Fonts/obfuscated.ttf");
        let path = fixture.path.to_string_lossy().into_owned();
        let opened = epub_open_impl(path.clone()).unwrap();
        assert!(opened["warnings"][0].as_str().unwrap().contains("Adobe"));
        let chapter = epub_chapter_impl(path, "OPS/Text/one.xhtml".into()).unwrap();
        assert!(chapter["html"].as_str().unwrap().contains("Readable body needle"));
        assert!(!chapter["html"].as_str().unwrap().contains("data:font/"));
        assert_eq!(chapter["skipped"], 1);
        assert!(chapter["warnings"][0].as_str().unwrap().contains("Adobe"));

        for (algorithm, rights) in [
            ("http://www.w3.org/2001/04/xmlenc#aes128-cbc", false),
            (IDPF_FONT_OBFUSCATION, true),
        ] {
            let fixture = font_fixture(algorithm, &[1, 2, 3, 4], rights, "OPS/Fonts/obfuscated.ttf");
            let path = fixture.path.to_string_lossy().into_owned();
            assert!(epub_open_impl(path.clone()).unwrap_err().contains("DRM"));
            assert!(epub_chapter_impl(path.clone(), "OPS/Text/one.xhtml".into()).is_err());
            assert!(epub_search_impl(path, "needle".into()).is_err());
        }
    }

    #[test]
    fn rejects_obfuscation_on_non_fonts_and_invalid_encryption_references() {
        for uri in ["../../outside.ttf", "https://example.test/font.ttf"] {
            let xml = format!(
                "<encryption><EncryptedData><EncryptionMethod Algorithm=\"{IDPF_FONT_OBFUSCATION}\"/><CipherData><CipherReference URI=\"{uri}\"/></CipherData></EncryptedData></encryption>"
            );
            assert!(parse_font_obfuscation(xml.as_bytes()).is_err());
        }
        let fixture = font_fixture(IDPF_FONT_OBFUSCATION, &[1, 2, 3, 4], false, "OPS/Text/one.xhtml");
        assert!(epub_open_impl(fixture.path.to_string_lossy().into_owned())
            .unwrap_err().contains("不是 manifest 字体资源"));
    }

    #[test]
    fn normalizes_root_bounded_paths_and_percent_encoding() {
        assert_eq!(normalize_zip_path("OEBPS/Text", "../Images/a%20b.png"), Some("OEBPS/Images/a b.png".into()));
        assert_eq!(normalize_zip_path("OEBPS", "../../outside.xhtml"), None);
        assert_eq!(normalize_zip_path("OEBPS", "/outside.xhtml"), None);
    }

    #[test]
    fn opens_spine_order_inlines_assets_and_searches_real_chapters() {
        let path = std::env::temp_dir().join(format!(
            "oneomi-epub-reader-{}-{}.epub",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let entries: [(&str, &[u8]); 10] = [
            ("mimetype", b"application/epub+zip"),
            ("META-INF/container.xml", br#"<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/package.opf"/></rootfiles></container>"#),
            ("OEBPS/package.opf", br#"<package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Unit Fixture</dc:title><dc:creator>Unit Author</dc:creator></metadata><manifest><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/><item id="css" href="Styles/base.css" media-type="text/css"/><item id="one" href="Text/one.xhtml" media-type="application/xhtml+xml"/><item id="two" href="Text/two.xhtml" media-type="application/xhtml+xml"/><item id="image" href="Images/pixel.png" media-type="image/png"/><item id="font" href="Fonts/font.woff2" media-type="font/woff2"/></manifest><spine><itemref idref="two"/><itemref idref="one"/></spine></package>"#),
            ("OEBPS/nav.xhtml", br#"<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><body><nav epub:type="toc"><ol><li><a href="Text/two.xhtml#top">Two</a><ol><li><a href="Text/one.xhtml#note">Note</a></li></ol></li></ol></nav><nav epub:type="landmarks"><ol><li><a href="Text/one.xhtml">Wrong extra nav</a></li></ol></nav></body></html>"#),
            ("OEBPS/Styles/base.css", br#"@import "nested/theme.css"; @font-face{src:url("../Fonts/font.woff2")} body{background:url("../Images/pixel.png")}"#),
            ("OEBPS/Styles/nested/theme.css", br#".nested{background:url("../../Images/pixel.png")}"#),
            ("OEBPS/Text/two.xhtml", br#"<html><head><link rel="stylesheet" href="../Styles/base.css"/></head><body><h1 id="top">Two</h1><img src="../Images/pixel.png"/><script>bad()</script><p>needle</p><a href="../Text/one.xhtml#note">footnote</a></body></html>"#),
            ("OEBPS/Text/one.xhtml", br##"<html><body><p id="note">One needle</p><a href="#note">footnote</a></body></html>"##),
            ("OEBPS/Images/pixel.png", &[137, 80, 78, 71]),
            ("OEBPS/Fonts/font.woff2", &[119, 79, 70, 50]),
        ];
        {
            let file = File::create(&path).unwrap();
            let mut writer = zip::ZipWriter::new(file);
            for (name, bytes) in entries {
                writer.start_file(name, SimpleFileOptions::default()).unwrap();
                writer.write_all(bytes).unwrap();
            }
            writer.start_file("unused.bin", SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored)).unwrap();
            let block = [0u8; 64 * 1024];
            for _ in 0..(193 * 16) {
                writer.write_all(&block).unwrap();
            }
            writer.finish().unwrap();
        }
        assert!(fs::metadata(&path).unwrap().len() > 192 * 1024 * 1024);

        let opened = epub_open_impl(path.to_string_lossy().into_owned()).unwrap();
        assert_eq!(opened["title"], "Unit Fixture");
        assert_eq!(opened["chapters"][0]["href"], "OEBPS/Text/two.xhtml");
        assert_eq!(opened["chapters"][1]["href"], "OEBPS/Text/one.xhtml");
        assert!(opened["toc"][0]["children"][0]["title"] == "Note");
        assert!(opened["toc"].as_array().unwrap().iter().all(|node| node["title"] != "Wrong extra nav"));

        let chapter = epub_chapter_impl(path.to_string_lossy().into_owned(), "OEBPS/Text/two.xhtml".into()).unwrap();
        let html = chapter["html"].as_str().unwrap();
        assert!(html.contains("data:image/png;base64,"));
        assert!(html.contains("data:font/woff2;base64,"));
        assert!(html.contains("data-epub-href"));
        assert!(!html.to_ascii_lowercase().contains("<script"));

        let search = epub_search_impl(path.to_string_lossy().into_owned(), "needle".into()).unwrap();
        let hits = search["hits"].as_array().unwrap();
        assert_eq!(hits.len(), 2);
        assert_eq!(hits[0]["occurrence"], 0);
        assert_eq!(hits[1]["occurrence"], 0);
        assert!(!search["truncated"].as_bool().unwrap());
        fs::remove_file(path).unwrap();
    }

    #[test]
    fn parses_namespaced_local_names() {
        assert!(tag_is("dc:title", "title"));
        assert!(tag_is("opf:meta", "meta"));
    }

    fn lying_size_zip(declared: u32, chunks: usize) -> Vec<u8> {
        let mut buf = Vec::new();
        {
            let mut writer = zip::ZipWriter::new(Cursor::new(&mut buf));
            writer
                .start_file("bomb.bin", SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated))
                .unwrap();
            let block = [0u8; 64 * 1024];
            for _ in 0..chunks {
                writer.write_all(&block).unwrap();
            }
            writer.finish().unwrap();
        }
        let eocd = buf.windows(4).rposition(|w| w == b"PK\x05\x06".as_slice()).unwrap();
        let cd = u32::from_le_bytes(buf[eocd + 16..eocd + 20].try_into().unwrap()) as usize;
        buf[cd + 24..cd + 28].copy_from_slice(&declared.to_le_bytes());
        buf
    }

    #[test]
    fn read_entry_bytes_rejects_zip_bomb_with_lying_declared_size() {
        let bomb = lying_size_zip(32, 512);
        let mut archive = ZipArchive::new(Cursor::new(bomb)).unwrap();
        let error = read_entry_bytes(&mut archive, "bomb.bin", 64 * 1024, "测试").unwrap_err();
        assert!(error.contains("上限"), "{error}");
    }

    #[test]
    fn read_entry_bytes_accepts_entry_at_exact_limit() {
        let data = vec![7u8; 4096];
        let mut buf = Vec::new();
        {
            let mut writer = zip::ZipWriter::new(Cursor::new(&mut buf));
            writer
                .start_file("ok.bin", SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated))
                .unwrap();
            writer.write_all(&data).unwrap();
            writer.finish().unwrap();
        }
        let mut archive = ZipArchive::new(Cursor::new(buf)).unwrap();
        assert_eq!(read_entry_bytes(&mut archive, "ok.bin", 4096, "测试").unwrap(), data);
    }
}
