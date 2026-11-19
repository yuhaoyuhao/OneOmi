//! 文档导图（2.0 B3）：文档的章节骨架，以及每条摘录归属的章节。
//!
//! 章节来自提取时保存的章节结构（Markdown 标题、PDF 目录；PDF 没有目录时按页）。
//! 摘录先按精确的 UTF-16 位置落到正文片段；位置对不上时，在同一页的片段里找摘录原文，
//! 取离原位置最近的一处。都找不到时不归入任何章节，由前端放进「未归入章节」。
//! 只读本机索引，不调用任何模型。

use super::*;

/// 一次最多给多少条摘录定位章节。
pub(crate) const OUTLINE_MAX_SOURCES: usize = 5_000;
/// 位置对不上时，用摘录开头这么多个字符在正文里查找。
const OUTLINE_PROBE_CHARS: usize = 48;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct OutlineSection {
    pub id: String,
    pub heading: String,
    /// 从最外层到本节的标题，最后一项是本节自己。
    pub heading_path: Vec<String>,
    pub pages: Vec<usize>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DocumentOutline {
    pub file_name: String,
    pub document_hash: String,
    /// 按提取顺序（即原文顺序）排列。
    pub sections: Vec<OutlineSection>,
    /// 与请求里的摘录一一对应：所属章节的 id；找不到时为 null。
    pub placements: Vec<Option<String>>,
}

/// 读出文档的章节骨架，并给每条摘录定位章节。
/// 文档必须已经提取过正文，且磁盘上的文件与索引一致；前端必须先调用 `knowledge_ensure_document`。
pub(crate) fn document_outline(path: &str, sources: &[ReadingSourceWire]) -> Result<DocumentOutline, String> {
    validate_path_input(path, "文档路径")?;
    if sources.len() > OUTLINE_MAX_SOURCES {
        return Err(format!("一篇文档一次最多整理 {OUTLINE_MAX_SOURCES} 条摘录"));
    }
    if sources.iter().any(|source| source.path != path) {
        return Err("摘录不属于这篇文档".into());
    }
    let label = Path::new(path).file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_default();
    let document = with_global_db(|db| db.current_document_for_path(path))?
        .ok_or_else(|| format!("「{label}」还没有提取正文，请稍后重试"))?;
    if document.extraction_version.is_none() {
        return Err(format!("「{}」还没有可用的正文", document.name));
    }
    if sha256_file(Path::new(&document.path))? != document.hash {
        return Err(format!("「{}」在提取后被修改过，请等重新提取完成后再试", document.name));
    }
    with_global_db(|db| {
        let current = db.current_document_for_path(path)?;
        let unchanged = current.as_ref().is_some_and(|row| {
            row.id == document.id && row.hash == document.hash && row.extraction_version == document.extraction_version
        });
        if !unchanged {
            return Err("文档索引在整理期间发生变化，请重试".into());
        }
        db.document_outline(&document, sources)
    })
}

/// 摘录所在的章节 id。先用精确位置，再用原文查找；都失败时返回 None。
pub(crate) fn place_source(segments: &[ExtractionSegment], source: &ReadingSourceWire) -> Option<String> {
    if source.quote.trim().is_empty() || source.quote.chars().count() > 12_000 {
        return None;
    }
    let page = source.pdf.as_ref().map(|pdf| pdf.page);
    let on_page = |segment: &&ExtractionSegment| page.map_or(true, |page| segment.page == Some(page));
    if source_locator_in_segments(segments, source).is_some() {
        let exact = segments
            .iter()
            .filter(on_page)
            .find(|segment| segment.locator.start <= source.start && source.start < segment.locator.end)
            .and_then(|segment| segment.section_id.clone());
        if exact.is_some() {
            return exact;
        }
    }
    let probe: String = source.quote.trim().chars().take(OUTLINE_PROBE_CHARS).collect();
    segments
        .iter()
        .filter(on_page)
        .filter(|segment| segment.section_id.is_some() && segment.text.contains(probe.as_str()))
        .min_by_key(|segment| segment.locator.start.abs_diff(source.start))
        .and_then(|segment| segment.section_id.clone())
}

fn load_outline_sections(
    conn: &Connection,
    document_id: &str,
    document_hash: &str,
    extraction_version: &str,
) -> Result<Vec<OutlineSection>, String> {
    let mut statement = conn
        .prepare(
            "SELECT id, heading, heading_path_json, page_numbers_json
             FROM sections WHERE document_id = ?1 AND document_hash = ?2 AND extraction_version = ?3
             ORDER BY rowid",
        )
        .map_err(|error| format!("准备读取章节失败：{error}"))?;
    let rows = statement
        .query_map(params![document_id, document_hash, extraction_version], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, String>(2)?, row.get::<_, String>(3)?))
        })
        .map_err(|error| format!("读取章节失败：{error}"))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|error| format!("读取章节失败：{error}"))?;
    rows.into_iter()
        .map(|(id, heading, path_json, pages_json)| {
            let mut heading_path: Vec<String> = json_parse(&path_json, "section heading path")?;
            if heading_path.is_empty() {
                heading_path.push(heading.clone());
            }
            Ok(OutlineSection { id, heading, heading_path, pages: json_parse(&pages_json, "section page numbers")? })
        })
        .collect()
}

impl KnowledgeDb {
    pub(super) fn document_outline(
        &self,
        document: &DbDocumentRow,
        sources: &[ReadingSourceWire],
    ) -> Result<DocumentOutline, String> {
        let version = document
            .extraction_version
            .as_deref()
            .ok_or_else(|| format!("「{}」还没有可用的正文", document.name))?;
        let sections = load_outline_sections(&self.conn, &document.id, &document.hash, version)?;
        let segments = load_segment_rows(&self.conn, &document.id, &document.hash, version)?;
        let placements = sources.iter().map(|source| place_source(&segments, source)).collect();
        Ok(DocumentOutline { file_name: document.name.clone(), document_hash: document.hash.clone(), sections, placements })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn segment(id: &str, section: &str, page: Option<usize>, start: usize, text: &str) -> ExtractionSegment {
        let end = start + utf16_len(text);
        ExtractionSegment {
            id: id.into(),
            page,
            section_id: Some(section.into()),
            text_source: SegmentTextSource::Text,
            text: text.into(),
            locator: QuoteLocator { start, end, quote: text.into(), prefix: String::new(), suffix: String::new() },
            pdf_rects: Vec::new(),
        }
    }

    fn source(quote: &str, start: usize) -> ReadingSourceWire {
        ReadingSourceWire {
            path: "/doc.md".into(),
            quote: quote.into(),
            start,
            end: start + utf16_len(quote),
            prefix: String::new(),
            suffix: String::new(),
            heading: String::new(),
            annotation_id: Some("a1".into()),
            pdf: None,
        }
    }

    #[test]
    fn exact_offsets_pick_the_containing_section() {
        let segments = vec![segment("s1", "intro", None, 0, "灯塔在海边。"), segment("s2", "body", None, 6, "灯塔在海边。")];
        assert_eq!(place_source(&segments, &source("海边", 9)).as_deref(), Some("body"));
        assert_eq!(place_source(&segments, &source("海边", 3)).as_deref(), Some("intro"));
    }

    #[test]
    fn shifted_offsets_fall_back_to_the_nearest_matching_text() {
        let segments = vec![
            segment("s1", "one", None, 0, "第一章讲航标。"),
            segment("s2", "two", None, 100, "第二章也讲航标。"),
        ];
        // 位置偏了几个字：精确定位失败，按原文找到离原位置最近的一处。
        assert_eq!(place_source(&segments, &source("也讲航标", 96)).as_deref(), Some("two"));
        assert_eq!(place_source(&segments, &source("讲航标", 90)).as_deref(), Some("two"));
        assert_eq!(place_source(&segments, &source("讲航标", 4)).as_deref(), Some("one"));
        assert_eq!(place_source(&segments, &source("找不到的话", 0)), None);
        assert_eq!(place_source(&segments, &source("   ", 0)), None);
    }

    #[test]
    fn pdf_sources_only_look_at_their_own_page() {
        let segments = vec![segment("p1", "page-1", Some(1), 0, "重复的句子"), segment("p2", "page-2", Some(2), 0, "重复的句子")];
        let mut on_second = source("重复的句子", 0);
        on_second.pdf = Some(PdfAnchorWire {
            page: 2,
            document_hash: "a".repeat(64),
            text_source: PdfTextSource::Text,
            rects: Vec::new(),
        });
        assert_eq!(place_source(&segments, &on_second).as_deref(), Some("page-2"));
    }
}
