//! knowledge.rs 的单元测试。原来内联在 knowledge.rs 里，占了约 2300 行。
use crate::knowledge_ai;
use super::*;
use std::fs;
use std::path::Path;

fn temp_root(label: &str) -> PathBuf {
    let path = std::env::temp_dir().join(format!(
        "oneomi-knowledge-{label}-{}-{}",
        std::process::id(),
        now_ms()
    ));
    fs::create_dir_all(&path).unwrap();
    path
}

fn write_file(path: &Path, text: &str) {
    if let Some(parent) = path.parent() { fs::create_dir_all(parent).unwrap(); }
    fs::write(path, text.as_bytes()).unwrap();
}

fn segment(id: &str, text: &str, section_id: &str) -> ExtractionSegment {
    ExtractionSegment {
        id: id.into(),
        page: Some(1),
        section_id: Some(section_id.into()),
        text_source: SegmentTextSource::Text,
        text: text.into(),
        locator: QuoteLocator {
            start: 0,
            end: utf16_len(text),
            quote: text.into(),
            prefix: String::new(),
            suffix: String::new(),
        },
        pdf_rects: Vec::new(),
    }
}

fn upsert_one(
    db: &mut KnowledgeDb,
    document: &DocumentSummary,
    text: &str,
    section_id: &str,
) {
    db.upsert_document(ExtractionUpsert {
        contract_version: KNOWLEDGE_CONTRACT_VERSION,
        document_id: document.id.clone(),
        document_hash: document.hash.clone(),
        extraction_version: "test-extractor-v1".into(),
        segments: vec![segment("segment-1", text, section_id)],
        sections: vec![ExtractionSectionStructure {
            id: section_id.into(),
            heading: section_id.into(),
            heading_path: vec![section_id.into()],
            page_numbers: vec![1],
        }],
        processed_pages: 1,
        total_pages: Some(1),
        issues: Vec::new(),
        complete: true,
    }).unwrap();
}

fn request_for(
    db: &KnowledgeDb,
    library_id: &str,
    path: &str,
    quote: &str,
    start: usize,
    mode: RetrievalMode,
) -> RetrievalRequest {
    let library_ids = if library_id == "unused" { Vec::new() } else { vec![library_id.to_owned()] };
    let scope = db.scope_hash(Some(path), &library_ids).unwrap();
    let hash = sha256_file(Path::new(path)).unwrap();
    RetrievalRequest {
        contract_version: KNOWLEDGE_CONTRACT_VERSION,
        request_id: "test-request".into(),
        mode,
        focus_section_id: None,
        source: ReadingSourceWire {
            path: path.into(),
            quote: quote.into(),
            start,
            end: start + utf16_len(quote),
            prefix: if quote.is_empty() { String::new() } else { "前言🙂\n关键".into() },
            suffix: if quote.is_empty() { String::new() } else { "是".into() },
            heading: "正文".into(),
            annotation_id: None,
            pdf: None,
        },
        source_version: SourceVersion {
            document_hash: Some(hash),
            extraction_version: Some("test-extractor-v1".into()),
        },
        understanding: "请检查定义和条件".into(),
        library_ids,
        scope_version_hash: scope,
        budget: RetrievalBudget {
            first_round_input_tokens: 8_000,
            cumulative_input_tokens: 16_000,
            max_app_calls: 2,
        },
        retrieval: RetrievalOptions {
            method: RetrievalMethod::Lexical,
            max_candidates: 32,
            max_evidence: 8,
        },
    }
}

#[test]
fn utf16_offsets_preserve_emoji_and_cjk_units() {
    let text = "前🙂后定义";
    let quote = "🙂后";
    let start = utf16_len("前");
    let locator = QuoteLocator {
        start,
        end: start + utf16_len(quote),
        quote: quote.into(),
        prefix: "前".into(),
        suffix: "定义".into(),
    };
    validate_locator(&locator, text, "fixture").unwrap();
    assert_eq!(utf16_len(text), 6);
}

#[test]
fn lexical_scope_over_900_chunks_uses_one_global_rank_sequence() {
    let conn = Connection::open_in_memory().unwrap();
    conn.execute_batch(
        "CREATE VIRTUAL TABLE chunks_fts USING fts5(
            chunk_key UNINDEXED, document_id UNINDEXED, document_hash UNINDEXED,
            extraction_version UNINDEXED, tokens
        );",
    )
    .unwrap();
    let mut chunks = Vec::new();
    for index in 0..901 {
        let id = format!("chunk-{index:04}");
        conn.execute(
            "INSERT INTO chunks_fts(chunk_key, document_id, document_hash, extraction_version, tokens)
             VALUES (?1, ?2, ?3, ?4, ?5)",
            params![id, "doc", "hash", "extract", "scope-marker"],
        )
        .unwrap();
        chunks.push(ChunkRow {
            id,
            document_id: "doc".into(),
            document_hash: "hash".into(),
            extraction_version: "extract".into(),
            section_id: None,
            page: None,
            text: "scope-marker".into(),
            locator: QuoteLocator { start: 0, end: 12, quote: "scope-marker".into(), prefix: String::new(), suffix: String::new() },
        });
    }
    let ranked = lexical_rank(
        &conn,
        &chunks,
        &[QuerySpec { text: "scope-marker".into(), role: EvidenceRole::CurrentClaim }],
        10,
    )
    .unwrap();
    assert_eq!(ranked.len(), 10);
    assert_eq!(ranked[0].chunk.id, "chunk-0000");
}

#[test]
fn only_known_production_extraction_versions_are_invalidated() {
    let pdf = Some("pdf");
    let markdown = Some("markdown");
    assert!(is_legacy_extraction_for(Some("oneomi-knowledge-extraction-v1"), pdf));
    assert!(is_legacy_extraction_for(Some("oneomi-knowledge-extraction-v2"), pdf));
    // v4 只改了 Markdown 渲染：v3 的 PDF 继续可用，v3 的 Markdown 要重建。
    assert!(!is_legacy_extraction_for(Some("oneomi-knowledge-extraction-v3"), pdf));
    assert!(is_legacy_extraction_for(Some("oneomi-knowledge-extraction-v3"), markdown));
    assert!(is_legacy_extraction_for(Some("oneomi-knowledge-extraction-v3"), Some("text")));
    assert!(!is_legacy_extraction_for(Some(CURRENT_EXTRACTION_VERSION), markdown));
    assert!(!is_legacy_extraction_for(Some("test-extractor-v1"), markdown));
    assert!(!is_legacy_extraction_for(None, markdown));
    // 当前版本必须满足所有格式的下限，否则刚提取完就会被判为过期。
    let current = production_extraction_number(CURRENT_EXTRACTION_VERSION).unwrap();
    for format in ["pdf", "markdown", "text", "unsupported"] {
        assert!(current >= min_extraction_version(Some(format)), "{format}");
    }
}

#[test]
fn markdown_extracted_before_v4_is_rebuilt_on_reopen() {
    let root = temp_root("legacy-markdown");
    let path = root.join("formula.md");
    write_file(&path, "公式 $E=mc^2$ 与脚注");
    let mut db = KnowledgeDb::open_in_memory().unwrap();
    let library = db.add_library(root.to_str().unwrap(), "legacy", Vec::new()).unwrap();
    let document = db.documents(Some(&library.id)).unwrap().pop().unwrap();
    db.upsert_document(ExtractionUpsert {
        contract_version: KNOWLEDGE_CONTRACT_VERSION,
        document_id: document.id.clone(),
        document_hash: document.hash.clone(),
        extraction_version: "oneomi-knowledge-extraction-v3".into(),
        segments: vec![segment("legacy-1", "公式 $E=mc^2$ 与脚注", "legacy-section")],
        sections: vec![ExtractionSectionStructure {
            id: "legacy-section".into(),
            heading: "legacy".into(),
            heading_path: vec!["legacy".into()],
            page_numbers: vec![1],
        }],
        processed_pages: 1,
        total_pages: Some(1),
        issues: Vec::new(),
        complete: true,
    })
    .unwrap();
    db.invalidate_legacy_documents().unwrap();
    let after = db.documents(Some(&library.id)).unwrap().pop().unwrap();
    assert!(matches!(after.status, DocumentStatus::Pending), "{:?}", after.status);
    assert_eq!(after.chunk_count, 0);
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn opening_a_store_invalidates_ready_v2_snapshots_and_old_chunks() {
    let root = temp_root("legacy-extraction");
    let path = root.join("article.md");
    let text = "旧版提取正文";
    write_file(&path, text);
    let mut db = KnowledgeDb::open_in_memory().unwrap();
    let library = db.add_library(root.to_str().unwrap(), "旧版库", Vec::new()).unwrap();
    let document = db.documents(Some(&library.id)).unwrap().pop().unwrap();
    upsert_one(&mut db, &document, text, "body");
    db.conn
        .execute(
            "UPDATE documents SET extraction_version = 'oneomi-knowledge-extraction-v2', status_json = ?2 WHERE id = ?1",
            params![document.id, json_string(&DocumentStatus::Ready).unwrap()],
        )
        .unwrap();
    db.invalidate_legacy_documents().unwrap();
    let summary = db.document_summary_by_id(&document.id).unwrap();
    assert!(matches!(summary.status, DocumentStatus::Pending));
    assert_eq!(summary.extraction_version, None);
    assert_eq!(summary.chunk_count, 0);
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn long_document_with_trailing_whitespace_produces_valid_ai_packet() {
    let root = temp_root("whitespace-chunk");
    let path = root.join("article.md");
    let text = format!("{}\n", "定".repeat(MAX_INDEX_CHUNK_SCALARS));
    write_file(&path, &text);
    let mut db = KnowledgeDb::open_in_memory().unwrap();
    let document = db.ensure_document(path.to_str().unwrap()).unwrap();
    upsert_one(&mut db, &document, &text, "body");
    let mut request = request_for(&db, "unused", path.to_str().unwrap(), "", 0, RetrievalMode::Document);
    request.library_ids.clear();
    request.scope_version_hash = db.scope_hash(Some(path.to_str().unwrap()), &[]).unwrap();
    request.source.prefix.clear();
    request.source.suffix.clear();
    let packet = db.retrieve_request(&request).unwrap();
    assert!(!packet.evidence.is_empty());
    db.validate_packet_public(&reading_source_from_wire(&request.source), &[], &packet).unwrap();
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn chunk_limit_uses_split_index_chunk_count() {
    let text = "定".repeat((MAX_SEGMENTS_PER_UPSERT + 1) * MAX_INDEX_CHUNK_SCALARS);
    let segment = segment("long", &text, "body");
    let parts = index_chunk_parts(&segment);
    assert!(parts.len() > MAX_SEGMENTS_PER_UPSERT);
    let input = ExtractionUpsert {
        contract_version: KNOWLEDGE_CONTRACT_VERSION,
        document_id: "doc".into(),
        document_hash: "a".repeat(64),
        extraction_version: "test-extractor-v1".into(),
        segments: vec![segment],
        sections: vec![ExtractionSectionStructure {
            id: "body".into(),
            heading: "正文".into(),
            heading_path: vec!["正文".into()],
            page_numbers: vec![1],
        }],
        processed_pages: 1,
        total_pages: Some(1),
        issues: Vec::new(),
        complete: true,
    };
    let limits = document_limits_for_upsert(&input, parts.len());
    assert!(limits.truncated);
    assert!(limits.reasons.iter().any(|reason| matches!(reason, LimitReason::ChunkCount)));
}

#[test]
fn native_pdf_text_segment_may_carry_normalized_text_run_rects() {
    let root = temp_root("native-pdf-text-rects");
    let path = root.join("native.pdf");
    write_file(&path, "placeholder");
    let mut db = KnowledgeDb::open_in_memory().unwrap();
    let library = db.add_library(root.to_str().unwrap(), "PDF", Vec::new()).unwrap();
    let document = db.documents(Some(&library.id)).unwrap().pop().unwrap();
    let text = "原生 PDF 文字";
    let mut extracted = segment("native-text", text, "pdf-page");
    extracted.pdf_rects = vec![PdfRectWire { x: 0.1, y: 0.2, width: 0.5, height: 0.08 }];
    let next_text = "续行🙂 OCR";
    let mut next = segment("ocr-text", next_text, "pdf-page");
    next.text_source = SegmentTextSource::Ocr;
    next.locator.start = utf16_len(text);
    next.locator.end = utf16_len(text) + utf16_len(next_text);
    next.pdf_rects = vec![PdfRectWire { x: 0.1, y: 0.3, width: 0.5, height: 0.08 }];
    db.upsert_document(ExtractionUpsert {
        contract_version: KNOWLEDGE_CONTRACT_VERSION,
        document_id: document.id.clone(),
        document_hash: document.hash.clone(),
        extraction_version: "native-pdf-v1".into(),
        segments: vec![extracted, next],
        sections: vec![ExtractionSectionStructure {
            id: "pdf-page".into(),
            heading: "PDF".into(),
            heading_path: vec!["PDF".into()],
            page_numbers: vec![1],
        }],
        processed_pages: 1,
        total_pages: Some(1),
        issues: Vec::new(),
        complete: true,
    }).unwrap();
    let stored = load_segment_rows(&db.conn, &document.id, &document.hash, "native-pdf-v1").unwrap();
    assert_eq!(stored[0].pdf_rects.len(), 1);
    assert!(matches!(stored[0].text_source, SegmentTextSource::Text));
    let mut request = request_for(&db, &library.id, path.to_str().unwrap(), "", 0, RetrievalMode::Document);
    request.source.prefix.clear();
    request.source.suffix.clear();
    request.source_version.extraction_version = Some("native-pdf-v1".into());
    let packet = db.retrieve_request(&request).unwrap();
    assert!(packet.evidence.iter().all(|evidence| evidence.pdf.as_ref().is_some_and(|pdf| pdf.page == 1 && pdf.document_hash == document.hash)));
    assert!(packet.evidence.iter().any(|evidence| matches!(evidence.pdf.as_ref().unwrap().text_source, PdfTextSource::Ocr)));
    let mut same_text_other_page = load_chunk_rows(&db.conn, &document.id, &document.hash, "native-pdf-v1").unwrap().remove(0);
    same_text_other_page.page = Some(2);
    assert!(covered_chunk_ids(&packet.evidence, &[same_text_other_page]).is_empty());
    let source = reading_source_from_wire(&request.source);
    db.validate_packet_public(&source, &[library.id.clone()], &packet).unwrap();
    for field in ["page", "hash", "textSource", "rect", "missing"] {
        let mut forged = packet.clone();
        let anchor = forged.evidence[0].pdf.as_mut().unwrap();
        match field {
            "page" => anchor.page = 2,
            "hash" => anchor.document_hash = "f".repeat(64),
            "textSource" => anchor.text_source = match anchor.text_source { PdfTextSource::Text => PdfTextSource::Ocr, PdfTextSource::Ocr => PdfTextSource::Text },
            "rect" => anchor.rects[0].x += 0.01,
            _ => forged.evidence[0].pdf = None,
        }
        assert!(db.validate_packet_public(&source, &[library.id.clone()], &forged).is_err(), "must reject {field}");
    }
    request.mode = RetrievalMode::Selection;
    request.source.quote = format!("{text}{next_text}");
    request.source.end = utf16_len(&request.source.quote);
    request.source.pdf = Some(PdfAnchorWire { page: 1, document_hash: document.hash.clone(), text_source: PdfTextSource::Ocr, rects: vec![] });
    request.retrieval.max_evidence = 1;
    let selected = db.retrieve_request(&request).unwrap();
    let primary = selected.evidence.iter().find(|evidence| evidence.id.starts_with("source_")).unwrap();
    assert_eq!(primary.pdf.as_ref().unwrap().rects.len(), 2);
    assert!(matches!(primary.pdf.as_ref().unwrap().text_source, PdfTextSource::Ocr));
    assert!(matches!(selected.coverage.selected_evidence.status, CoverageStatus::Complete));
    db.validate_packet_public(&reading_source_from_wire(&request.source), &[library.id.clone()], &selected).unwrap();
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn rendered_segment_join_preserves_utf16_gaps_and_page_resets() {
    let first = segment("first", "前", "section");
    let mut second = segment("second", "后", "section");
    second.locator.start = 3;
    second.locator.end = 4;
    let joined = join_segment_texts([&first, &second].into_iter());
    assert_eq!(joined, "前  后");
    let mut next_page = segment("next", "页", "section");
    next_page.locator.start = 0;
    next_page.locator.end = 1;
    let continued = join_segment_texts([&first, &next_page].into_iter());
    assert_eq!(continued, "前页");
}

#[test]
fn rendered_segment_join_rebases_the_base_after_a_page_reset() {
    // 第 1 页：两段，页内坐标 0 与 4。
    let page_one_first = segment("p1-a", "AAAA", "section");
    let mut page_one_second = segment("p1-b", "BBBB", "section");
    page_one_second.locator.start = 4;
    page_one_second.locator.end = 8;
    // 第 2 页：坐标重新从 0 开始。页内非首段 start=4 小于已累计长度，
    // 旧实现会用第 1 页的 base=0 算出 target=4，整段被当作重叠丢掉。
    let mut page_two_first = segment("p2-a", "CCCC", "section");
    page_two_first.page = Some(2);
    let mut page_two_second = segment("p2-b", "DDDD", "section");
    page_two_second.page = Some(2);
    page_two_second.locator.start = 4;
    page_two_second.locator.end = 8;
    let joined = join_segment_texts(
        [&page_one_first, &page_one_second, &page_two_first, &page_two_second].into_iter(),
    );
    assert_eq!(
        joined, "AAAABBBBCCCCDDDD",
        "跨页章节里页内非首段被整段丢弃"
    );
}

#[test]
fn extracting_status_reports_page_progress_on_both_sides() {
    let input = ExtractionUpsert {
        contract_version: KNOWLEDGE_CONTRACT_VERSION,
        document_id: "doc-progress".into(),
        document_hash: "a".repeat(64),
        extraction_version: "test-extractor-v1".into(),
        // 本批只有 3 个段，但文档有 10 页、已处理 2 页。
        segments: vec![
            segment("segment-1", "第一批", "section"),
            segment("segment-2", "第二批", "section"),
            segment("segment-3", "第三批", "section"),
        ],
        sections: vec![ExtractionSectionStructure {
            id: "section".into(),
            heading: "章节".into(),
            heading_path: vec!["章节".into()],
            page_numbers: vec![1],
        }],
        processed_pages: 2,
        total_pages: Some(10),
        issues: Vec::new(),
        complete: false,
    };
    let status = document_status_for_upsert(&input);
    match status {
        DocumentStatus::Extracting { completed_segments, total_segments } => {
            assert_eq!(completed_segments, 2, "进度分子必须是累计已处理页数");
            assert_eq!(total_segments, Some(10), "进度分母是总页数");
            assert!(
                completed_segments <= total_segments.unwrap(),
                "进度分子分母必须同口径，不能出现「12/120」这种段/页混算"
            );
        }
        other => panic!("期望 extracting，实际 {other:?}"),
    }
}

#[test]
fn partial_status_merges_every_issue_instead_of_only_the_first() {
    let issue = |kind: ExtractionIssueKind, detail: &str, retryable: bool| ExtractionIssue {
        kind,
        page: Some(1),
        detail: detail.into(),
        retryable,
    };
    let input = ExtractionUpsert {
        contract_version: KNOWLEDGE_CONTRACT_VERSION,
        document_id: "doc-issues".into(),
        document_hash: "a".repeat(64),
        extraction_version: "test-extractor-v1".into(),
        segments: vec![segment("segment-1", "正文", "section")],
        sections: vec![ExtractionSectionStructure {
            id: "section".into(),
            heading: "章节".into(),
            heading_path: vec!["章节".into()],
            page_numbers: vec![1],
        }],
        processed_pages: 1,
        total_pages: Some(1),
        // 首条不可重试，第二条可重试：只看首条会漏掉后台自动重试。
        issues: vec![
            issue(ExtractionIssueKind::PageFailed, "第一页 OCR 失败", false),
            issue(ExtractionIssueKind::Truncated, "第三页文本被截断", true),
        ],
        complete: true,
    };
    match document_status_for_upsert(&input) {
        DocumentStatus::Partial { detail, retryable, .. } => {
            assert!(retryable, "任一 issue 可重试，整体就必须可重试");
            assert!(detail.contains("第一页 OCR 失败"), "detail 缺少首条 issue：{detail}");
            assert!(detail.contains("第三页文本被截断"), "detail 缺少后续 issue：{detail}");
        }
        other => panic!("期望 partial，实际 {other:?}"),
    }
}

#[test]
fn packet_claiming_complete_coverage_must_carry_matching_evidence() {
    let root = temp_root("validate-packet");
    let article_path = root.join("article.md");
    let article_text = "主要观点是先定义范围，再检查条件。";
    write_file(&article_path, article_text);
    let mut db = KnowledgeDb::open_in_memory().unwrap();
    let library = db.add_library(root.to_str().unwrap(), "校验库", Vec::new()).unwrap();
    let article = db.documents(Some(&library.id)).unwrap().pop().unwrap();
    upsert_one(&mut db, &article, article_text, "section-main");
    let mut request = request_for(&db, &library.id, article_path.to_str().unwrap(), "范围", 8, RetrievalMode::Selection);
    request.source.prefix.clear();
    request.source.suffix.clear();
    let packet = db.retrieve_request(&request).unwrap();
    let source = reading_source_from_wire(&request.source);
    // 正常 packet 通过。
    db.validate_packet_public(&source, &request.library_ids, &packet)
        .expect("未篡改的 packet 必须通过校验");

    // 证据被清空却仍声称覆盖完整（既有校验会拦下，这里只确认不通过）。
    let mut empty = packet.clone();
    empty.evidence.clear();
    empty.estimated_tokens = 0;
    empty.coverage.selected_evidence.evidence_ids.clear();
    assert!(
        db.validate_packet_public(&source, &request.library_ids, &empty).is_err(),
        "空 evidence 不能声称选区覆盖完整"
    );

    // estimatedTokens 远小于 evidence 实际体量。
    let mut understated = packet.clone();
    understated.estimated_tokens = 1;
    let error = db
        .validate_packet_public(&source, &request.library_ids, &understated)
        .expect_err("estimatedTokens 与 evidence 体量不一致必须被拦下");
    assert!(error.contains("estimatedTokens"), "实际错误：{error}");
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn source_locator_segments_preserve_long_newline_emoji_and_pdf_runs() {
    let first = format!("{}🙂\n", "甲".repeat(180));
    let second = format!("{}反例", "乙".repeat(80));
    let segments = vec![
        ExtractionSegment {
            id: "md-1".into(), page: None, section_id: Some("md".into()), text_source: SegmentTextSource::Text,
            text: first.clone(), locator: QuoteLocator { start: 0, end: utf16_len(&first), quote: first.clone(), prefix: String::new(), suffix: String::new() }, pdf_rects: vec![],
        },
        ExtractionSegment {
            id: "md-2".into(), page: None, section_id: Some("md".into()), text_source: SegmentTextSource::Text,
            text: second.clone(), locator: QuoteLocator { start: utf16_len(&first), end: utf16_len(&first) + utf16_len(&second), quote: second.clone(), prefix: String::new(), suffix: String::new() }, pdf_rects: vec![],
        },
    ];
    let source = ReadingSourceWire {
        path: "/tmp/md.md".into(), quote: format!("🙂\n{}反例", "乙".repeat(80)),
        start: utf16_len(&"甲".repeat(180)), end: utf16_len(&first) + utf16_len(&second),
        prefix: String::new(), suffix: String::new(), heading: "md".into(), annotation_id: None, pdf: None,
    };
    assert!(source_locator_in_segments(&segments, &source).is_some());

    let pdf_first = "A".repeat(120);
    let pdf_second = "B".repeat(120);
    let pdf_segments = vec![
        ExtractionSegment {
            id: "pdf-1".into(), page: Some(2), section_id: Some("pdf-page-2".into()), text_source: SegmentTextSource::Text,
            text: pdf_first.clone(), locator: QuoteLocator { start: 0, end: 120, quote: pdf_first.clone(), prefix: String::new(), suffix: String::new() }, pdf_rects: vec![],
        },
        ExtractionSegment {
            id: "pdf-2".into(), page: Some(2), section_id: Some("pdf-page-2".into()), text_source: SegmentTextSource::Text,
            text: pdf_second.clone(), locator: QuoteLocator { start: 120, end: 240, quote: pdf_second.clone(), prefix: String::new(), suffix: String::new() }, pdf_rects: vec![],
        },
    ];
    let pdf_source = ReadingSourceWire {
        path: "/tmp/native.pdf".into(), quote: format!("{}{}", pdf_first, pdf_second), start: 0, end: 240,
        prefix: String::new(), suffix: String::new(), heading: "p2".into(), annotation_id: None,
        pdf: Some(PdfAnchorWire { page: 2, document_hash: "a".repeat(64), text_source: PdfTextSource::Text, rects: Vec::new() }),
    };
    assert!(source_locator_in_segments(&pdf_segments, &pdf_source).is_some());
}

#[test]
fn evidence_packet_json_roundtrip_is_camel_case_and_strict() {
    let alias = EvidenceAlias {
        doc_id: "doc_alias".into(),
        doc_hash: "a".repeat(64),
        extraction_version: "extract-v1".into(),
        file_name: "copy.md".into(),
        section: Some("复制".into()),
        page: Some(2),
        text: "中文定义".into(),
        source_kind: SourceKind::PersonalNote,
        role: EvidenceRole::Supplement,
        path: "/tmp/copy.md".into(),
        locator: QuoteLocator {
            start: 4,
            end: 8,
            quote: "中文定义".into(),
            prefix: "前".into(),
            suffix: "后".into(),
        },
    };
    let evidence = Evidence {
        id: "evidence_1".into(),
        doc_id: "doc_main".into(),
        doc_hash: "b".repeat(64),
        extraction_version: "extract-v1".into(),
        file_name: "main.md".into(),
        section: Some("定义".into()),
        page: Some(1),
        text: "正文中文定义".into(),
        source_kind: SourceKind::Original,
        role: EvidenceRole::Definition,
        path: "/tmp/main.md".into(),
        pdf: None,
        aliases: vec![alias],
        locator: QuoteLocator {
            start: 2,
            end: 6,
            quote: "中文".into(),
            prefix: "正文".into(),
            suffix: "定义".into(),
        },
    };
    let packet = RetrievalPacket {
        contract_version: KNOWLEDGE_CONTRACT_VERSION,
        request_id: "request_1".into(),
        scope_version_hash: "c".repeat(64),
        evidence: vec![evidence],
        coverage: Coverage {
            extraction: ExtractionCoverage {
                status: CoverageStatus::Partial,
                document_count: 1,
                page_count: CountPair { ready: 1, total: Some(2) },
                section_count: CountPair { ready: 1, total: Some(2) },
                gaps: vec![CoverageGap::NotExtracted {
                    document_id: "doc_pending".into(),
                    detail: "pending".into(),
                }],
            },
            selected_evidence: SelectedEvidenceCoverage {
                status: CoverageStatus::Partial,
                evidence_ids: vec!["evidence_1".into()],
                roles: vec![RoleCount { role: EvidenceRole::Definition, count: 1 }],
                gaps: vec![CoverageGap::Budget { detail: "budget".into() }],
            },
        },
        estimated_tokens: 42,
        queries: vec!["定义".into()],
        gaps: vec![RetrievalGap::NoIndex {
            library_id: "semantic".into(),
            detail: "notReady".into(),
        }],
    };
    let json = serde_json::to_string(&packet).unwrap();
    assert!(json.contains("docHash"));
    assert!(json.contains("extractionVersion"));
    assert!(json.contains("selectedEvidence"));
    assert!(json.contains("sourceKind"));
    assert!(json.contains("personalNote"));
    assert!(json.contains("notExtracted"));
    assert!(!json.contains("doc_hash"));
    let decoded: RetrievalPacket = serde_json::from_str(&json).unwrap();
    let decoded_json = serde_json::to_string(&decoded).unwrap();
    assert_eq!(json, decoded_json);
    let mut unknown: serde_json::Value = serde_json::from_str(&json).unwrap();
    unknown["evidence"][0]["unexpected"] = serde_json::json!(true);
    assert!(serde_json::from_value::<RetrievalPacket>(unknown).is_err());
}

#[test]
fn preview_excludes_symlink_and_requested_subtree() {
    let root = temp_root("preview");
    write_file(&root.join("keep.md"), "保留");
    write_file(&root.join("private/skip.md"), "排除");
    #[cfg(unix)]
    std::os::unix::fs::symlink("/tmp", root.join("escape")).unwrap();
    let db = KnowledgeDb::open_in_memory().unwrap();
    let preview = preview_library(root.to_str().unwrap(), vec!["private".into()]).unwrap();
    assert!(preview.entries.iter().any(|entry| entry.relative_path == "keep.md" && entry.included));
    assert!(preview.entries.iter().any(|entry| entry.relative_path == "private" && !entry.included));
    #[cfg(unix)]
    assert!(preview.entries.iter().any(|entry| entry.relative_path == "escape" && !entry.included));
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn exclusion_patterns_are_normalized_before_matching() {
    let root = temp_root("exclusion-normalize");
    write_file(&root.join("keep.md"), "保留");
    write_file(&root.join("Archive/secret.md"), "归档区");
    // `./Archive`、`archive//` 与 `ARCHIVE` 在规范化后都必须命中同一个目录。
    for raw in ["./Archive", "archive//", "ARCHIVE", "./archive/"] {
        let preview = preview_library(root.to_str().unwrap(), vec![raw.to_owned()]).unwrap();
        assert!(
            !preview.entries.iter().any(|entry| entry.relative_path == "Archive/secret.md"),
            "排除项 {raw:?} 未命中 Archive/secret.md"
        );
        assert!(
            preview.entries.iter().any(|entry| entry.relative_path == "keep.md" && entry.included),
            "排除项 {raw:?} 误伤了 keep.md"
        );
    }
    // 未规范化的旧实现会让 `./Archive` 与 `ARCHIVE` 静默失效。
    let loose = preview_library(root.to_str().unwrap(), vec!["nope".into()]).unwrap();
    assert!(loose.entries.iter().any(|entry| entry.relative_path == "Archive/secret.md" && entry.included));
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn unsupported_formats_do_not_consume_the_scan_budget() {
    let root = temp_root("scan-budget");
    // 稀疏文件：不真的落 512MB 磁盘内容就能把字节预算顶满。
    for name in ["a-big.bin", "b-big.bin"] {
        let file = fs::File::create(root.join(name)).unwrap();
        file.set_len(MAX_SCAN_BYTES + 1).unwrap();
    }
    write_file(&root.join("z-note.md"), "真正要索引的正文");
    let scan = scan_root(root.to_str().unwrap(), &[]).unwrap();
    assert!(
        !scan.limits.truncated,
        "不支持格式不应把扫描预算顶满：{:?}",
        scan.limits.reasons
    );
    let hashed: Vec<&str> = scan.files.iter().map(|file| file.relative_path.as_str()).collect();
    assert!(hashed.contains(&"z-note.md"), "受支持文档未进入 files：{hashed:?}");
    let unsupported = scan
        .files
        .iter()
        .find(|file| file.relative_path == "a-big.bin")
        .expect("不支持格式仍需登记，避免每次同步都被判为已删除");
    assert_eq!(unsupported.hash, "", "不支持的格式不应再做 SHA-256");
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn unreadable_items_are_skipped_instead_of_failing_the_whole_scan() {
    let root = temp_root("scan-unreadable");
    write_file(&root.join("readable.md"), "可读正文");
    write_file(&root.join("locked/inner.md"), "不可读正文");
    let locked = root.join("locked");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&locked, fs::Permissions::from_mode(0o000)).unwrap();
    }
    let result = scan_root(root.to_str().unwrap(), &[]);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let scan = result.expect("单个目录不可读不应让整库扫描失败");
        assert!(scan
            .files
            .iter()
            .any(|file| file.relative_path == "readable.md"));
        let entry = scan
            .entries
            .iter()
            .find(|entry| entry.relative_path == "locked")
            .expect("不可读目录必须记录原因");
        assert!(!entry.included);
        assert!(entry.reason.as_deref().unwrap_or_default().contains("目录不可读"));
        fs::set_permissions(&locked, fs::Permissions::from_mode(0o755)).unwrap();
    }
    #[cfg(not(unix))]
    {
        assert!(result.is_ok());
    }
    fs::remove_dir_all(root).unwrap();
}

/// 注意：这条不是「补一条会红的回归测试」。扫描时的符号链接静态过滤
/// （`symlink_metadata`）本来就挡住了确定性复现的越界情况，所以 KN-A14 修的是
/// 「过滤之后、登记之前」的时间窗口，无法在单测里确定性触发。本测试把不变量钉住：
/// 任何被登记为库内文档的路径，重新 canonicalize 后都必须仍在库根之下。
#[test]
fn scan_registers_only_paths_that_are_still_inside_the_root() {
    let root = temp_root("scan-toctou");
    let outside = temp_root("scan-toctou-outside");
    write_file(&root.join("inside.md"), "库内正文");
    write_file(&outside.join("secret.md"), "库外秘密");
    // 库内的一个符号链接目录指向库外：遍历它会读到库外文件。
    #[cfg(unix)]
    std::os::unix::fs::symlink(&outside, root.join("leak")).unwrap();
    let scan = scan_root(root.to_str().unwrap(), &[]).unwrap();
    #[cfg(unix)]
    assert!(
        !scan.files.iter().any(|file| file.relative_path.starts_with("leak/")),
        "指向库外的符号链接目录被登记进库：{:?}",
        scan.files.iter().map(|f| &f.relative_path).collect::<Vec<_>>()
    );
    assert!(scan
        .files
        .iter()
        .all(|file| paths::is_within(&scan.root, &file.path)));
    fs::remove_dir_all(root).unwrap();
    fs::remove_dir_all(outside).unwrap();
}

#[test]
fn upsert_is_idempotent_and_cjk_retrieval_keeps_source_offset() {
    let root = temp_root("retrieve");
    let article_path = root.join("article.md");
    let supplement_path = root.join("supplement.md");
    let article_text = "前言🙂\n关键定义是中文检索的核心。条件是满足范围后才成立。";
    let supplement_text = "补充材料给出中文检索定义与反例，说明条件范围。";
    write_file(&article_path, article_text);
    write_file(&supplement_path, supplement_text);
    let mut db = KnowledgeDb::open_in_memory().unwrap();
    let library = db.add_library(root.to_str().unwrap(), "测试库", Vec::new()).unwrap();
    let documents = db.documents(Some(&library.id)).unwrap();
    let article_canonical = article_path.canonicalize().unwrap().to_string_lossy().into_owned();
    let supplement_canonical = supplement_path.canonicalize().unwrap().to_string_lossy().into_owned();
    let article = documents.iter().find(|doc| doc.path == article_canonical).unwrap().clone();
    let supplement = documents.iter().find(|doc| doc.path == supplement_canonical).unwrap().clone();
    upsert_one(&mut db, &article, article_text, "section-definition");
    upsert_one(&mut db, &supplement, supplement_text, "section-supplement");
    let scope_before_label = db.scope_hash(Some(article_path.to_str().unwrap()), &[library.id.clone()]).unwrap();
    let labeled = db.set_document_source_kind(&supplement.id, SourceKind::PersonalNote).unwrap();
    assert!(matches!(labeled.source_kind, SourceKind::PersonalNote));
    let scope_after_label = db.scope_hash(Some(article_path.to_str().unwrap()), &[library.id.clone()]).unwrap();
    assert_ne!(scope_before_label, scope_after_label);
    let article_after = db.document_summary_by_id(&article.id).unwrap();
    upsert_one(&mut db, &article_after, article_text, "section-definition");
    let stable = db.document_summary_by_id(&article.id).unwrap();
    assert_eq!(stable.chunk_count, 1);
    let fts_rows: i64 = db.conn
        .query_row(
            "SELECT COUNT(*) FROM chunks_fts WHERE document_id = ?1",
            params![article.id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(fts_rows, 1);
    let chunk_id: String = db.conn
        .query_row(
            "SELECT id FROM chunks WHERE document_id = ?1",
            params![article.id],
            |row| row.get(0),
        )
        .unwrap();
    db.store_chunk_vectors(
        &article.id,
        &article.hash,
        "test-extractor-v1",
        embedding::EMBEDDING_MODEL_ID,
        embedding::EMBEDDING_MODEL_REVISION,
        &[(chunk_id, vec![1.0; embedding::EMBEDDING_DIMENSION])],
    ).unwrap();
    let vector_rows: i64 = db.conn
        .query_row(
            "SELECT COUNT(*) FROM chunk_vectors WHERE document_id = ?1",
            params![article.id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(vector_rows, 1);
    let start = utf16_len("前言🙂\n关键");
    let request = request_for(
        &db,
        &library.id,
        article_path.to_str().unwrap(),
        "定义",
        start,
        RetrievalMode::Selection,
    );
    let packet = db.retrieve_request(&request).unwrap();
    let primary = packet.evidence.iter().find(|e| e.role.as_str() == "currentClaim").unwrap();
    assert_eq!(primary.locator.start, start);
    assert_eq!(primary.locator.end - primary.locator.start, utf16_len("定义"));
    assert!(packet.evidence.iter().any(|e| e.text.contains("中文检索")));
    let mut hybrid = request.clone();
    hybrid.retrieval.method = RetrievalMethod::Hybrid;
    let query_vectors = vec![vec![1.0; embedding::EMBEDDING_DIMENSION]; build_query_specs(&hybrid).len()];
    let hybrid_packet = db.retrieve_with_vectors(&hybrid, &query_vectors).unwrap();
    assert!(!hybrid_packet.gaps.iter().any(|gap| matches!(gap, RetrievalGap::NoIndex { library_id, .. } if library_id == "semantic")));
    let source = reading_ai::ReadingSource {
        path: article_path.to_string_lossy().into_owned(),
        quote: "定义".into(),
        start: start as i64,
        end: (start + utf16_len("定义")) as i64,
        prefix: "前言🙂\n关键".into(),
        suffix: "是".into(),
        heading: "正文".into(),
        annotation_id: None,
        pdf: None,
    };
    db.validate_packet_public(&source, &[library.id.clone()], &packet).unwrap();
    let mut tampered_packet = packet.clone();
    tampered_packet.evidence[0].text = "伪造正文定义".into();
    assert!(db.validate_packet_public(&source, &[library.id.clone()], &tampered_packet).is_err());
    let mut wrong_source_kind = packet.clone();
    wrong_source_kind.evidence[0].source_kind = SourceKind::AiGenerated;
    assert!(db.validate_packet_public(&source, &[library.id.clone()], &wrong_source_kind).is_err());
    if let Some(index) = packet.evidence.iter().position(|evidence| evidence.page.is_some()) {
        let mut wrong_page = packet.clone();
        wrong_page.evidence[index].page = Some(99);
        assert!(db.validate_packet_public(&source, &[library.id.clone()], &wrong_page).is_err());
    }
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn text_search_hits_cjk_body_when_filename_has_no_query() {
    let root = temp_root("text-search-cjk");
    let path = root.join("meeting-notes.md");
    let text = "本段正文讨论机器学习的训练数据与评估方法。";
    write_file(&path, text);
    let mut db = KnowledgeDb::open_in_memory().unwrap();
    let library = db.add_library(root.to_str().unwrap(), "正文搜索库", Vec::new()).unwrap();
    let document = db.documents(Some(&library.id)).unwrap().pop().unwrap();
    upsert_one(&mut db, &document, text, "chapter-ml");
    db.conn
        .execute(
            "UPDATE sections SET heading = ?1, heading_path_json = ?2
             WHERE document_id = ?3 AND document_hash = ?4 AND extraction_version = ?5 AND id = ?6",
            params![
                "机器学习原理",
                json_string(&vec!["机器学习原理"] ).unwrap(),
                document.id,
                document.hash,
                "test-extractor-v1",
                "chapter-ml",
            ],
        )
        .unwrap();
    let request = TextSearchRequest { query: "机器学习".into(), library_ids: vec![library.id.clone()], max_results: 10 };
    let response = db.search_text(&request).unwrap();
    assert!(matches!(response.status, TextSearchStatus::Ready));
    assert_eq!(response.indexed_documents, 1);
    assert_eq!(response.results.len(), 1);
    assert_eq!(response.results[0].file_name, "meeting-notes.md");
    assert_eq!(response.results[0].section.as_deref(), Some("机器学习原理"));
    assert!(response.results[0].text.contains("机器学习"));
    fs::remove_dir_all(root).unwrap();
}

/// 全库问答按问题里的任意词检索（正文搜索要求全部词命中），只返回所选库，
/// 并把章节 id 换成标题。
#[test]
fn question_retrieval_matches_any_token_and_respects_library_scope() {
    let root = temp_root("question-retrieval");
    let selected_root = root.join("selected");
    let other_root = root.join("other");
    fs::create_dir_all(&selected_root).unwrap();
    fs::create_dir_all(&other_root).unwrap();
    let text = "潮汐灯塔在夜间用闪光周期区分航道。";
    let other_text = "潮汐灯塔的另一份记录，不在所选范围。";
    write_file(&selected_root.join("lighthouse.md"), text);
    write_file(&other_root.join("other.md"), other_text);
    let mut db = KnowledgeDb::open_in_memory().unwrap();
    let selected = db.add_library(selected_root.to_str().unwrap(), "所选库", Vec::new()).unwrap();
    let other = db.add_library(other_root.to_str().unwrap(), "其他库", Vec::new()).unwrap();
    let document = db.documents(Some(&selected.id)).unwrap().pop().unwrap();
    upsert_one(&mut db, &document, text, "chapter-light");
    let other_document = db.documents(Some(&other.id)).unwrap().pop().unwrap();
    upsert_one(&mut db, &other_document, other_text, "chapter-other");
    db.conn
        .execute(
            "UPDATE sections SET heading = ?1, heading_path_json = ?2
             WHERE document_id = ?3 AND document_hash = ?4 AND extraction_version = ?5 AND id = ?6",
            params!["航标", json_string(&vec!["航标"]).unwrap(), document.id, document.hash, "test-extractor-v1", "chapter-light"],
        )
        .unwrap();
    // 问题里的「为什么」「闪光」不全在正文里；正文搜索会返回空，问答检索必须命中。
    let request = QuestionRetrievalRequest {
        question: "灯塔为什么要用闪光周期？".into(),
        library_ids: vec![selected.id.clone()],
        max_evidence: 0,
    };
    let packet = db.question_retrieve(&request, None).unwrap();
    assert_eq!(packet.indexed_documents, 1);
    assert_eq!(packet.evidence.len(), 1, "{:?}", packet.gaps);
    assert_eq!(packet.evidence[0].file_name, "lighthouse.md");
    assert_eq!(packet.evidence[0].section.as_deref(), Some("航标"));
    assert!(!packet.semantic);
    assert!(packet.gaps.iter().any(|gap| matches!(gap, RetrievalGap::NoIndex { library_id, .. } if library_id == "semantic")));
    assert!(packet.estimated_tokens > 0);
    // 逐条估算与证据一一对应，合计等于全部候选的估算：界面据此按勾选范围求和（QA-08）。
    assert_eq!(packet.evidence_tokens.len(), packet.evidence.len());
    assert_eq!(packet.evidence_tokens.iter().sum::<usize>(), packet.estimated_tokens);

    let unrelated = QuestionRetrievalRequest {
        question: "量子纠缠".into(),
        library_ids: vec![selected.id.clone()],
        max_evidence: 0,
    };
    let packet = db.question_retrieve(&unrelated, None).unwrap();
    assert!(packet.evidence.is_empty());
    assert!(packet.gaps.iter().any(|gap| matches!(gap, RetrievalGap::NoMatch { .. })));
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn document_question_only_ranks_the_current_document() {
    let root = temp_root("document-question");
    let current_text = "潮汐灯塔在夜间用闪光周期区分航道。";
    let sibling_text = "潮汐灯塔的闪光周期在另一篇文章里也有记录。";
    write_file(&root.join("current.md"), current_text);
    write_file(&root.join("sibling.md"), sibling_text);
    let mut db = KnowledgeDb::open_in_memory().unwrap();
    let library = db.add_library(root.to_str().unwrap(), "库", Vec::new()).unwrap();
    for document in db.documents(Some(&library.id)).unwrap() {
        let text = if document.path.ends_with("current.md") { current_text } else { sibling_text };
        upsert_one(&mut db, &document, text, "chapter");
    }
    let current = db.current_document_for_path(root.join("current.md").to_str().unwrap()).unwrap().unwrap();
    let packet = db.rank_question_evidence("灯塔的闪光周期", 6, std::slice::from_ref(&current), None).unwrap();
    assert_eq!(packet.indexed_documents, 1);
    assert_eq!(packet.evidence.len(), 1, "{:?}", packet.gaps);
    assert_eq!(packet.evidence[0].file_name, "current.md", "同库的其他文档不能进入单文档对话");
    let validation = DocumentQuestionRequest { question: " ".into(), path: "/tmp/a.md".into(), max_evidence: 0 };
    assert!(validate_document_question_request(&validation).is_err());
    let too_many = DocumentQuestionRequest { question: "问".into(), path: "/tmp/a.md".into(), max_evidence: QUESTION_MAX_EVIDENCE + 1 };
    assert!(validate_document_question_request(&too_many).is_err());
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn studio_sample_covers_every_document_with_heading_labels() {
    let root = temp_root("studio-sample");
    let first_text = "潮汐灯塔在夜间用闪光周期区分航道。";
    let second_text = "守塔人每周三检查一次透镜。";
    write_file(&root.join("a.md"), first_text);
    write_file(&root.join("b.md"), second_text);
    write_file(&root.join("pending.md"), "还没有提取。");
    let mut db = KnowledgeDb::open_in_memory().unwrap();
    let library = db.add_library(root.to_str().unwrap(), "库", Vec::new()).unwrap();
    for document in db.documents(Some(&library.id)).unwrap() {
        if document.path.ends_with("a.md") {
            upsert_one(&mut db, &document, first_text, "chapter-a");
            db.conn
                .execute(
                    "UPDATE sections SET heading = ?1, heading_path_json = ?2 WHERE document_id = ?3 AND id = ?4",
                    params!["航标", json_string(&vec!["航标"]).unwrap(), document.id, "chapter-a"],
                )
                .unwrap();
        } else if document.path.ends_with("b.md") {
            upsert_one(&mut db, &document, second_text, "chapter-b");
        }
    }
    let mut documents = db.selected_documents(&[library.id.clone()]).unwrap();
    documents.sort_by(|a, b| a.path.cmp(&b.path));
    let sample = db.studio_sample(&documents, 40, 12_000).unwrap();
    assert_eq!(sample.evidence.len(), 2);
    assert_eq!(sample.evidence[0].file_name, "a.md");
    assert_eq!(sample.evidence[0].section.as_deref(), Some("航标"), "章节写标题，不写内部 id");
    assert_eq!(sample.coverage.len(), 2);
    assert!(sample.coverage.iter().all(|item| item.sampled_chunks == item.chunks));
    assert!(sample.gaps.iter().any(|gap| matches!(gap, RetrievalGap::NoIndex { detail, .. } if detail.contains("1 篇"))), "{:?}", sample.gaps);
    assert!(sample.estimated_tokens > 0 && sample.total_tokens > 0);
    let tight = db.studio_sample(&documents, 1, 12_000).unwrap();
    assert_eq!(tight.evidence.len(), 1);
    assert!(tight.gaps.iter().any(|gap| matches!(gap, RetrievalGap::Budget { .. })));
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn document_outline_lists_sections_and_places_excerpts() {
    let root = temp_root("document-outline");
    let text = "潮汐灯塔在夜间用闪光周期区分航道。";
    let path = root.join("a.md");
    write_file(&path, text);
    let mut db = KnowledgeDb::open_in_memory().unwrap();
    let library = db.add_library(root.to_str().unwrap(), "库", Vec::new()).unwrap();
    let summary = db.documents(Some(&library.id)).unwrap().pop().unwrap();
    upsert_one(&mut db, &summary, text, "chapter-a");
    db.conn
        .execute(
            "UPDATE sections SET heading = ?1, heading_path_json = ?2 WHERE document_id = ?3 AND id = ?4",
            params!["航标", json_string(&vec!["第一部分", "航标"]).unwrap(), summary.id, "chapter-a"],
        )
        .unwrap();
    let document = db.current_document_for_path(path.to_str().unwrap()).unwrap().unwrap();
    let quote = "闪光周期";
    let start = utf16_len("潮汐灯塔在夜间用");
    let source = |quote: &str, start: usize| ReadingSourceWire {
        path: document.path.clone(),
        quote: quote.into(),
        start,
        end: start + utf16_len(quote),
        prefix: String::new(),
        suffix: String::new(),
        heading: String::new(),
        annotation_id: Some("note-1".into()),
        pdf: None,
    };
    let outline = db.document_outline(&document, &[source(quote, start), source("原文里没有", 0)]).unwrap();
    assert_eq!(outline.file_name, "a.md");
    assert_eq!(outline.document_hash, document.hash);
    assert_eq!(outline.sections.len(), 1);
    assert_eq!(outline.sections[0].heading, "航标");
    assert_eq!(outline.sections[0].heading_path, vec!["第一部分".to_string(), "航标".to_string()]);
    assert_eq!(outline.placements, vec![Some("chapter-a".to_string()), None]);
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn text_search_requires_all_query_tokens() {
    let root = temp_root("text-search-all-tokens");
    let exact_path = root.join("exact.md");
    let weak_path = root.join("weak.md");
    write_file(&exact_path, "潮汐灯塔记录");
    write_file(&weak_path, "潮位变化记录");
    let mut db = KnowledgeDb::open_in_memory().unwrap();
    let library = db.add_library(root.to_str().unwrap(), "完整匹配库", Vec::new()).unwrap();
    let documents = db.documents(Some(&library.id)).unwrap();
    let exact = documents.iter().find(|item| item.path.ends_with("exact.md")).unwrap();
    let weak = documents.iter().find(|item| item.path.ends_with("weak.md")).unwrap();
    upsert_one(&mut db, exact, "潮汐灯塔记录", "body");
    upsert_one(&mut db, weak, "潮位变化记录", "body");
    let request = TextSearchRequest { query: "潮汐灯塔".into(), library_ids: vec![library.id], max_results: 10 };
    let response = db.search_text(&request).unwrap();
    assert_eq!(response.results.len(), 1);
    assert!(response.results[0].path.ends_with("exact.md"));
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn text_search_returns_pdf_page_and_current_document_hash() {
    let root = temp_root("text-search-pdf");
    let path = root.join("reference.pdf");
    write_file(&path, "pdf placeholder");
    let mut db = KnowledgeDb::open_in_memory().unwrap();
    let library = db.add_library(root.to_str().unwrap(), "PDF 搜索库", Vec::new()).unwrap();
    let document = db.documents(Some(&library.id)).unwrap().pop().unwrap();
    upsert_one(&mut db, &document, "机器学习 PDF 正文", "pdf-page-1");
    let request = TextSearchRequest { query: "机器学习".into(), library_ids: vec![library.id.clone()], max_results: 10 };
    let response = db.search_text(&request).unwrap();
    let result = response.results.first().expect("PDF 正文应命中");
    assert_eq!(result.page, Some(1));
    let pdf = result.pdf.as_ref().expect("PDF 正文结果应有页码定位");
    assert_eq!(pdf.document_hash, document.hash);
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn text_search_reports_no_index_and_stale_index_separately() {
    let root = temp_root("text-search-state");
    let path = root.join("source.md");
    write_file(&path, "原始正文");
    let mut db = KnowledgeDb::open_in_memory().unwrap();
    let library = db.add_library(root.to_str().unwrap(), "状态库", Vec::new()).unwrap();
    let document = db.documents(Some(&library.id)).unwrap().pop().unwrap();
    let no_index = TextSearchRequest { query: "正文".into(), library_ids: vec![library.id.clone()], max_results: 10 };
    let response = db.search_text(&no_index).unwrap();
    assert!(matches!(response.status, TextSearchStatus::NoIndex));
    upsert_one(&mut db, &document, "原始正文", "body");
    write_file(&path, "文件已经被修改，旧索引不能继续使用");
    let stale = TextSearchRequest { query: "原始".into(), library_ids: vec![library.id.clone()], max_results: 10 };
    let stale_response = db.search_text(&stale).unwrap();
    assert!(matches!(stale_response.status, TextSearchStatus::Stale));
    assert_eq!(stale_response.results.len(), 0);
    assert_eq!(stale_response.stale_documents.len(), 1);
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn tampered_primary_snippet_is_rejected_and_document_mode_can_be_whole() {
    let root = temp_root("tamper");
    let article_path = root.join("article.md");
    let article_text = "主要观点是先定义范围，再检查条件。";
    write_file(&article_path, article_text);
    let mut db = KnowledgeDb::open_in_memory().unwrap();
    let library = db.add_library(root.to_str().unwrap(), "测试库", Vec::new()).unwrap();
    let article = db.documents(Some(&library.id)).unwrap().pop().unwrap();
    upsert_one(&mut db, &article, article_text, "section-main");
    let mut whole = request_for(&db, &library.id, article_path.to_str().unwrap(), "", 0, RetrievalMode::Document);
    whole.source.prefix.clear();
    whole.source.suffix.clear();
    let packet = db.retrieve_request(&whole).unwrap();
    assert!(packet.evidence.iter().any(|e| e.text == article_text));
    whole.library_ids.clear();
    whole.scope_version_hash = db.scope_hash(Some(article_path.to_str().unwrap()), &[]).unwrap();
    let source_only_packet = db.retrieve_request(&whole).unwrap();
    assert!(source_only_packet.evidence.iter().any(|e| e.text == article_text));
    let mut tampered = request_for(&db, &library.id, article_path.to_str().unwrap(), "范围", 0, RetrievalMode::Selection);
    tampered.source.prefix.clear();
    tampered.source.suffix.clear();
    assert!(db.retrieve_request(&tampered).is_err());
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn budget_and_max_evidence_are_hard_caps() {
    let root = temp_root("budget");
    let article_path = root.join("article.md");
    let article_text = "定义与条件：短文证据。";
    write_file(&article_path, article_text);
    let mut db = KnowledgeDb::open_in_memory().unwrap();
    let library = db.add_library(root.to_str().unwrap(), "预算库", Vec::new()).unwrap();
    let article = db.documents(Some(&library.id)).unwrap().pop().unwrap();
    upsert_one(&mut db, &article, article_text, "section-budget");
    let mut request = request_for(&db, &library.id, article_path.to_str().unwrap(), "定义", 0, RetrievalMode::Selection);
    request.source.prefix.clear();
    request.source.suffix.clear();
    request.retrieval.max_evidence = 1;
    let capped = db.retrieve_request(&request).unwrap();
    assert!(capped.evidence.len() <= 1);
    assert!(!matches!(capped.coverage.selected_evidence.status, CoverageStatus::Complete));
    request.budget.first_round_input_tokens = 512;
    request.budget.cumulative_input_tokens = 512;
    let budgeted = db.retrieve_request(&request).unwrap();
    assert!(budgeted.estimated_tokens <= 1);
    assert!(budgeted.gaps.iter().any(|gap| matches!(gap, RetrievalGap::Budget { .. })));
    assert!(!matches!(budgeted.coverage.selected_evidence.status, CoverageStatus::Complete));
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn fts_scope_filters_unselected_library_hits() {
    let main_root = temp_root("fts-main");
    let noise_root = temp_root("fts-noise");
    let main_path = main_root.join("main.md");
    let noise_path = noise_root.join("noise.md");
    write_file(&main_path, "主库定义目标条件与反例。\n主库来源。");
    write_file(&noise_path, "干扰库定义目标条件与反例。\n干扰来源。");
    let mut db = KnowledgeDb::open_in_memory().unwrap();
    let main_library = db.add_library(main_root.to_str().unwrap(), "主库", Vec::new()).unwrap();
    let noise_library = db.add_library(noise_root.to_str().unwrap(), "干扰库", Vec::new()).unwrap();
    let main_doc = db.documents(Some(&main_library.id)).unwrap().pop().unwrap();
    let noise_doc = db.documents(Some(&noise_library.id)).unwrap().pop().unwrap();
    upsert_one(&mut db, &main_doc, "主库定义目标条件与反例。\n主库来源。", "section-main");
    upsert_one(&mut db, &noise_doc, "干扰库定义目标条件与反例。\n干扰来源。", "section-noise");
    let main_start = utf16_len("主库");
    let mut request = request_for(&db, &main_library.id, main_path.to_str().unwrap(), "定义", main_start, RetrievalMode::Selection);
    request.source.prefix = "主库".into();
    request.source.suffix = "目标".into();
    let packet = db.retrieve_request(&request).unwrap();
    assert!(packet.evidence.iter().any(|e| e.path == main_doc.path));
    assert!(!packet.evidence.iter().any(|e| e.path == noise_doc.path));
    let noise_request = request_for(&db, &noise_library.id, noise_path.to_str().unwrap(), "干扰", 0, RetrievalMode::Selection);
    let noise_packet = db.retrieve_request(&noise_request).unwrap();
    let mut forged = packet.clone();
    forged.evidence = noise_packet.evidence;
    forged.coverage.selected_evidence.evidence_ids = forged.evidence.iter().map(|item| item.id.clone()).collect();
    let source = reading_source_from_wire(&request.source);
    assert!(db.validate_packet_public(&source, &[main_library.id.clone()], &forged).is_err());
    fs::remove_dir_all(main_root).unwrap();
    fs::remove_dir_all(noise_root).unwrap();
}

#[test]
fn focus_section_is_document_only_and_scoped_to_current_document() {
    let root = temp_root("focus");
    let article_path = root.join("article.md");
    let kb_path = root.join("kb.md");
    let first = "第一段定义。";
    let second = "第二段条件。";
    write_file(&article_path, &format!("{first}{second}"));
    write_file(&kb_path, "知识库也使用相同 section id，但不能成为当前 focus。");
    let mut db = KnowledgeDb::open_in_memory().unwrap();
    let library = db.add_library(root.to_str().unwrap(), "focus", Vec::new()).unwrap();
    let rows = db.documents(Some(&library.id)).unwrap();
    let article = rows.iter().find(|doc| doc.path.ends_with("article.md")).unwrap().clone();
    let kb = rows.iter().find(|doc| doc.path.ends_with("kb.md")).unwrap().clone();
    let section = ExtractionSectionStructure {
        id: "focus-section".into(),
        heading: "Focus".into(),
        heading_path: vec!["Focus".into()],
        page_numbers: vec![1],
    };
    let make_segment = |id: &str, text: &str, start: usize| ExtractionSegment {
        id: id.into(),
        page: Some(1),
        section_id: Some("focus-section".into()),
        text_source: SegmentTextSource::Text,
        text: text.into(),
        locator: QuoteLocator {
            start,
            end: start + utf16_len(text),
            quote: text.into(),
            prefix: String::new(),
            suffix: String::new(),
        },
        pdf_rects: Vec::new(),
    };
    let upsert = |document: &DocumentSummary, segments: Vec<ExtractionSegment>| ExtractionUpsert {
        contract_version: KNOWLEDGE_CONTRACT_VERSION,
        document_id: document.id.clone(),
        document_hash: document.hash.clone(),
        extraction_version: "focus-v1".into(),
        segments,
        sections: vec![section.clone()],
        processed_pages: 1,
        total_pages: Some(1),
        issues: Vec::new(),
        complete: true,
    };
    db.upsert_document(upsert(&article, vec![
        make_segment("focus-1", first, 0),
        make_segment("focus-2", second, utf16_len(first)),
    ])).unwrap();
    db.upsert_document(upsert(&kb, vec![make_segment("kb-focus", "知识库正文", 0)])).unwrap();
    let mut request = request_for(&db, &library.id, article_path.to_str().unwrap(), "", 0, RetrievalMode::Document);
    request.source.prefix.clear();
    request.source.suffix.clear();
    request.source_version.extraction_version = Some("focus-v1".into());
    request.focus_section_id = Some("focus-section".into());
    request.retrieval.max_evidence = 2;
    let packet = db.retrieve_request(&request).unwrap();
    assert!(packet.evidence.len() >= 2);
    assert_eq!(packet.evidence.iter().take(2).filter(|evidence| evidence.doc_id == article.id && evidence.section.as_deref() == Some("focus-section")).count(), 2);
    assert!(!packet.coverage.selected_evidence.gaps.iter().any(|gap| matches!(gap, CoverageGap::NotRetrieved { detail } if detail.contains("focus section"))));
    assert!(packet.coverage.selected_evidence.gaps.iter().any(|gap| matches!(gap, CoverageGap::OutsideFocus { document_id, section_id, .. } if document_id == &article.id && section_id == "focus-section")));
    let task_source = reading_source_from_wire(&request.source);
    db.validate_packet_focus_public(&task_source, &request.library_ids, "focus-section", &packet).unwrap();
    let mut capped = request.clone();
    capped.retrieval.max_evidence = 1;
    let capped_packet = db.retrieve_request(&capped).unwrap();
    assert_eq!(capped_packet.evidence.len(), 1);
    assert!(capped_packet.coverage.selected_evidence.gaps.iter().any(|gap| matches!(gap, CoverageGap::NotRetrieved { detail } if detail.contains("focus section"))));
    db.validate_packet_focus_public(&task_source, &capped.library_ids, "focus-section", &capped_packet).unwrap();
    let mut selection = request;
    selection.mode = RetrievalMode::Selection;
    selection.source.quote = first.into();
    selection.source.end = utf16_len(first);
    assert!(db.retrieve_request(&selection).is_err());
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn file_hash_cache_reuses_settled_files_and_never_serves_stale_content() {
    use std::sync::atomic::Ordering;
    let root = temp_root("hash-cache");
    let path = root.join("stable.md");
    write_file(&path, "内容甲");
    let expected = sha256_file_uncached(&path).unwrap();

    // 刚写完的文件不入缓存：同一时间戳粒度内再写一次也必须读到新内容。
    assert_eq!(sha256_file(&path).unwrap(), expected);
    assert!(
        !FILE_HASH_CACHE.get_or_init(|| Mutex::new(HashMap::new())).lock().contains_key(&path),
        "刚修改的文件不得进入缓存"
    );
    let old = SystemTime::now() - Duration::from_secs(3600);
    // 把 mtime 拨回一小时前模拟「静置」。ctime 是刚才 utimes 的时间，
    // 所以还要等它也越过静置窗口，缓存才生效。
    File::options().write(true).open(&path).unwrap().set_modified(old).unwrap();
    std::thread::sleep(HASH_CACHE_SETTLE + Duration::from_millis(300));
    assert_eq!(sha256_file(&path).unwrap(), expected);
    #[cfg(unix)]
    {
        let hits_before = FILE_HASH_CACHE_HITS.load(Ordering::Relaxed);
        assert_eq!(sha256_file(&path).unwrap(), expected);
        assert_eq!(sha256_regular_file(&path).unwrap(), expected);
        assert!(
            FILE_HASH_CACHE_HITS.load(Ordering::Relaxed) >= hits_before + 2,
            "静置文件的第二、三次哈希应命中缓存"
        );
    }

    // 同字节数改写，再把 mtime 拨回与缓存时完全相同的值：ctime 仍然变了，必须重算。
    write_file(&path, "内容乙");
    File::options().write(true).open(&path).unwrap().set_modified(old).unwrap();
    let rewritten = sha256_file_uncached(&path).unwrap();
    assert_ne!(rewritten, expected);
    assert_eq!(sha256_file(&path).unwrap(), rewritten, "伪造 mtime 后不得返回旧哈希");
    assert_eq!(sha256_regular_file(&path).unwrap(), rewritten);
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn archiving_the_same_hash_twice_does_not_break_the_sync_transaction() {
    let root = temp_root("archive-conflict");
    let path = root.join("note.md");
    write_file(&path, "版本一");
    let mut db = KnowledgeDb::open_in_memory().unwrap();
    let library = db.add_library(root.to_str().unwrap(), "归档库", Vec::new()).unwrap();
    // A→B→A→B：同一个 hash 反复出现时，每次同步都必须推进到磁盘上的最新内容。
    // 三次写入的字节数相同、间隔极短，同时覆盖哈希缓存不得返回旧值。
    for version in ["版本二", "版本一", "版本二"] {
        write_file(&path, version);
        let synced = db.sync_library(&library.id).expect("同一 (文档, hash) 第二次归档不应撞主键");
        assert!(
            matches!(synced.scan, LibraryScanStatus::Ready { .. }),
            "写入「{version}」后同步失败：{:?}",
            synced.scan
        );
    }
    let document = db.documents(Some(&library.id)).unwrap().pop().unwrap();
    assert_eq!(document.hash, sha256_file(&path).unwrap(), "同步没有推进到最新版本");
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn same_hash_reappearance_restores_status_and_lexical_index() {
    let root = temp_root("stale-restore");
    let path = root.join("note.md");
    let text = "关键定义是全文检索的核心。";
    write_file(&path, text);
    let moved = root.join("moved.md");
    let mut db = KnowledgeDb::open_in_memory().unwrap();
    let library = db.add_library(root.to_str().unwrap(), "恢复库", Vec::new()).unwrap();
    let document = db.documents(Some(&library.id)).unwrap().pop().unwrap();
    upsert_one(&mut db, &document, text, "section-restore");
    assert!(matches!(
        db.document_summary_by_id(&document.id).unwrap().status,
        DocumentStatus::Ready
    ));

    fs::rename(&path, &moved).unwrap();
    db.sync_library(&library.id).unwrap();
    let stale = db.document_summary_by_id(&document.id).unwrap();
    assert!(matches!(stale.status, DocumentStatus::Partial { .. }), "移走文件后应标为过期");
    let fts_after_stale: i64 = db
        .conn
        .query_row(
            "SELECT COUNT(*) FROM chunks_fts WHERE document_id = ?1",
            params![document.id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(fts_after_stale, 0, "过期文档的词法索引应被清空");

    // 文件回来且内容未变：同 hash 命中，必须一并恢复状态与词法索引。
    fs::rename(&moved, &path).unwrap();
    db.sync_library(&library.id).unwrap();
    let restored = db.document_summary_by_id(&document.id).unwrap();
    assert!(
        matches!(restored.status, DocumentStatus::Ready),
        "同 hash 重新出现后状态应恢复 Ready，实际 {:?}",
        restored.status
    );
    let fts_after_restore: i64 = db
        .conn
        .query_row(
            "SELECT COUNT(*) FROM chunks_fts WHERE document_id = ?1",
            params![document.id],
            |row| row.get(0),
        )
        .unwrap();
    assert!(fts_after_restore > 0, "同 hash 重新出现后词法索引应重建");
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn archiving_a_version_also_clears_its_vectors() {
    let root = temp_root("archive-vectors");
    let path = root.join("note.md");
    write_file(&path, "版本一的正文内容");
    let mut db = KnowledgeDb::open_in_memory().unwrap();
    let library = db.add_library(root.to_str().unwrap(), "向量库", Vec::new()).unwrap();
    let document = db.documents(Some(&library.id)).unwrap().pop().unwrap();
    upsert_one(&mut db, &document, "版本一的正文内容", "section-vectors");
    let chunk_id: String = db
        .conn
        .query_row(
            "SELECT id FROM chunks WHERE document_id = ?1 LIMIT 1",
            params![document.id],
            |row| row.get(0),
        )
        .unwrap();
    db.store_chunk_vectors(
        &document.id,
        &document.hash,
        "test-extractor-v1",
        "test-model",
        "test-rev",
        &[(chunk_id, vec![0.1, 0.2, 0.3, 0.4])],
    )
    .unwrap();
    let before: i64 = db
        .conn
        .query_row("SELECT COUNT(*) FROM chunk_vectors WHERE document_id = ?1", params![document.id], |row| row.get(0))
        .unwrap();
    assert_eq!(before, 1);

    write_file(&path, "版本二的正文内容");
    db.sync_library(&library.id).unwrap();
    let after: i64 = db
        .conn
        .query_row("SELECT COUNT(*) FROM chunk_vectors WHERE document_id = ?1", params![document.id], |row| row.get(0))
        .unwrap();
    assert_eq!(after, 0, "归档旧版本后旧向量必须一并清除");
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn outside_library_files_with_the_same_name_keep_separate_indexes() {
    let root = temp_root("outside-id");
    let first_dir = root.join("a");
    let second_dir = root.join("b");
    let first = first_dir.join("note.md");
    let second = second_dir.join("note.md");
    write_file(&first, "第一份同名文件的定义");
    write_file(&second, "第二份同名文件的条件");
    let mut db = KnowledgeDb::open_in_memory().unwrap();
    let first_summary = db.ensure_document(first.to_str().unwrap()).unwrap();
    upsert_one(&mut db, &first_summary, "第一份同名文件的定义", "section-first");
    let second_summary = db.ensure_document(second.to_str().unwrap()).unwrap();
    assert_ne!(
        first_summary.id, second_summary.id,
        "两个不同目录下的同名库外文件不能共用 document_id"
    );
    upsert_one(&mut db, &second_summary, "第二份同名文件的条件", "section-second");

    let first_after = db.read_document(&first_summary.id).unwrap();
    assert_eq!(first_after.chunks.len(), 1, "先打开的同名文件索引被后一个清空了");
    assert!(first_after.chunks[0].text.contains("第一份"));
    let second_after = db.read_document(&second_summary.id).unwrap();
    assert!(second_after.chunks[0].text.contains("第二份"));
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn internal_library_document_survives_disk_changes() {
    let root = temp_root("internal-read");
    let path = root.join("current.md");
    write_file(&path, "第一版当前文章");
    let mut db = KnowledgeDb::open_in_memory().unwrap();
    let summary = db.ensure_document(path.to_str().unwrap()).unwrap();
    let library_id: String = db
        .conn
        .query_row("SELECT library_id FROM documents WHERE id = ?1", params![summary.id], |row| row.get(0))
        .unwrap();
    assert_eq!(library_id, INTERNAL_LIBRARY_ID);
    upsert_one(&mut db, &summary, "第一版当前文章", "section-current");
    write_file(&path, "第二版当前文章");
    // 内部库的 root 是不扫描的哨兵目录，包含检查永远不成立。
    let document = db.read_document(&summary.id).expect("内部当前文件库的 read_document 不应失败");
    assert_eq!(document.hash, sha256_file(&path).unwrap());
    assert!(matches!(document.status, DocumentStatus::Pending));
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn re_adding_a_library_does_not_resume_a_user_paused_library() {
    let root = temp_root("readd-paused");
    write_file(&root.join("note.md"), "暂停库正文");
    let mut db = KnowledgeDb::open_in_memory().unwrap();
    let library = db.add_library(root.to_str().unwrap(), "暂停库", Vec::new()).unwrap();
    db.set_library(&library.id, true, None).unwrap();
    let readded = db.add_library(root.to_str().unwrap(), "暂停库", Vec::new()).unwrap();
    assert!(readded.paused, "重新添加同一目录不应恢复用户手动暂停的库");
    assert!(matches!(readded.scan, LibraryScanStatus::Paused { .. }));
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn stale_scan_plan_is_rejected_instead_of_applied() {
    let root = temp_root("plan-retry");
    write_file(&root.join("private/secret.md"), "排除区");
    write_file(&root.join("keep.md"), "保留区");
    let mut db = KnowledgeDb::open_in_memory().unwrap();
    let library = db.add_library(root.to_str().unwrap(), "计划库", Vec::new()).unwrap();
    // 步骤 1：短锁读计划。
    let plan = db.library_scan_plan(&library.id).unwrap().expect("未暂停的库应有扫描计划");
    // 模拟「扫描期间用户改了排除项」。
    db.set_library(&library.id, false, Some(vec!["private".into()])).unwrap();
    let scan = scan_root(&plan.root, &plan.exclusions).unwrap();
    // 步骤 2：过期计划必须被拒绝，绝不拿旧排除项落库。
    assert!(
        db.sync_library_scanned(&plan, scan).unwrap().is_none(),
        "过期的扫描计划必须被拒绝"
    );
    // 落库后重新取计划，同一份扫描结果必须被接受。
    let fresh = db.library_scan_plan(&library.id).unwrap().unwrap();
    let scan = scan_root(&fresh.root, &fresh.exclusions).unwrap();
    assert!(db.sync_library_scanned(&fresh, scan).unwrap().is_some());
    let paths: Vec<String> = db
        .documents(Some(&library.id))
        .unwrap()
        .into_iter()
        .filter(|document| matches!(document.status, DocumentStatus::Pending | DocumentStatus::Ready))
        .map(|document| document.name)
        .collect();
    assert_eq!(paths, vec!["keep.md".to_owned()], "private/secret.md 不应作为活动文档留在库里");
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn every_supplement_query_contributes_exactly_one_semantic_vector() {
    let root = temp_root("query-vectors");
    let path = root.join("article.md");
    write_file(&path, "语义检索的查询向量契约");
    let db = KnowledgeDb::open_in_memory().unwrap();
    let mut request = request_for(&db, "unused", path.to_str().unwrap(), "语义检索", 0, RetrievalMode::Selection);
    request.retrieval.method = RetrievalMethod::Hybrid;
    // 超过 180 字的补检查询：旧实现按窗口展开成多个向量，
    // 与 `retrieve_with_vectors_and_queries` 的「每条查询一个向量」契约冲突。
    let long_query = "补".repeat(400);
    let short_query = "短补检".to_owned();
    let expected = build_query_specs(&request).len() + 2;
    let texts = semantic_query_texts(&request, &[long_query.clone(), short_query]);
    assert_eq!(
        texts.len(),
        expected,
        "语义查询文本数必须等于每条查询一个向量：{} vs {expected}",
        texts.len()
    );
    let windows = {
        let mut windows = Vec::new();
        push_query_windows(&mut windows, &long_query, EvidenceRole::Supplement);
        windows.len()
    };
    assert!(windows > 1, "本用例需要一条真正会被窗口展开的长查询作为对照");
    assert_eq!(texts[texts.len() - 2].chars().count(), 180);
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn a_stale_vector_batch_is_skipped_instead_of_failing_retrieval() {
    let root = temp_root("vector-batch");
    let path = root.join("article.md");
    write_file(&path, "向量批次版本竞态");
    let mut db = KnowledgeDb::open_in_memory().unwrap();
    let library = db.add_library(root.to_str().unwrap(), "向量库", Vec::new()).unwrap();
    let document = db.documents(Some(&library.id)).unwrap().pop().unwrap();
    upsert_one(&mut db, &document, "向量批次版本竞态", "section-batch");
    let chunk_id: String = db
        .conn
        .query_row("SELECT id FROM chunks WHERE document_id = ?1 LIMIT 1", params![document.id], |row| row.get(0))
        .unwrap();
    let stale_batch = EmbeddingChunkBatch {
        document_id: document.id.clone(),
        document_hash: document.hash.clone(),
        extraction_version: "stale-extractor".into(),
        chunks: vec![(chunk_id.clone(), "向量批次版本竞态".to_owned())],
    };
    let current_batch = EmbeddingChunkBatch {
        extraction_version: "test-extractor-v1".into(),
        ..stale_batch.clone()
    };
    let write = |db: &mut KnowledgeDb,
                 batch: &EmbeddingChunkBatch,
                 vectors: Vec<(String, Vec<f32>)>| {
        db.store_chunk_vectors(
            &batch.document_id,
            &batch.document_hash,
            &batch.extraction_version,
            "test-model",
            "test-rev",
            &vectors,
        )
    };
    // 底层确实会拒绝旧版本（旧的 `?` 会在这里把整次检索带失败）。
    assert!(write(&mut db, &stale_batch, vec![(chunk_id.clone(), vec![0.1, 0.2])]).is_err());
    assert!(
        !store_batch_vectors_with(&stale_batch, vec![(chunk_id.clone(), vec![0.1, 0.2])], |batch, vectors| {
            write(&mut db, batch, vectors)
        }),
        "版本已变化的向量批次必须被跳过而不是让整次检索失败"
    );
    assert!(
        store_batch_vectors_with(&current_batch, vec![(chunk_id.clone(), vec![0.1, 0.2])], |batch, vectors| {
            write(&mut db, batch, vectors)
        }),
        "当前版本的向量批次必须写入"
    );
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn oversized_pdf_selection_is_capped_instead_of_failing_retrieval() {
    let mut rects: Vec<PdfRectWire> = (0..MAX_PDF_ANCHOR_RECTS + 1)
        .map(|index| PdfRectWire {
            x: 0.0,
            y: index as f64 / 10_000.0,
            width: 0.1,
            height: 0.01,
        })
        .collect();
    // 未截断时这是硬失败。
    assert!(validate_pdf_rects(&rects).is_err());
    assert!(cap_pdf_anchor_rects(&mut rects), "超限矩形列表应被截断");
    assert_eq!(rects.len(), MAX_PDF_ANCHOR_RECTS);
    validate_pdf_rects(&rects).expect("截断后锚点应仍然可用");
    assert!(!cap_pdf_anchor_rects(&mut rects), "未超限时不应截断");
}

#[test]
fn extraction_coverage_ignores_gaps_that_belong_to_no_selected_document() {
    let root = temp_root("coverage-set");
    let article_path = root.join("lib/article.md");
    let current_path = root.join("outside/notes.md");
    let article_text = "库内文档已经完成提取。";
    write_file(&article_path, article_text);
    write_file(&current_path, "当前文章尚未加入索引");
    let mut db = KnowledgeDb::open_in_memory().unwrap();
    let library = db.add_library(root.join("lib").to_str().unwrap(), "覆盖库", Vec::new()).unwrap();
    let article = db.documents(Some(&library.id)).unwrap().pop().unwrap();
    upsert_one(&mut db, &article, article_text, "section-coverage");
    let request = request_for(&db, &library.id, current_path.to_str().unwrap(), "当前文章", 0, RetrievalMode::Selection);
    let packet = db.retrieve_request(&request).unwrap();
    // `extraction_gaps` 里有一条「当前文章尚未加入本地提取索引」，
    // 它不对应任何已选文档，不能因此把库内文档判成 partial。
    assert!(
        !packet.coverage.extraction.gaps.is_empty(),
        "本用例需要一条不属于已选文档的缺口"
    );
    assert_eq!(
        packet.coverage.extraction.status,
        CoverageStatus::Complete,
        "缺口与文档集合不同，不应按数量误判覆盖状态"
    );
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn evidence_estimate_does_not_double_count_the_quote_slice() {
    let locator = QuoteLocator {
        start: 0,
        end: 8,
        quote: "关键定义".into(),
        prefix: String::new(),
        suffix: String::new(),
    };
    let evidence = Evidence {
        id: "e1".into(),
        doc_id: "d1".into(),
        doc_hash: "a".repeat(64),
        extraction_version: "v1".into(),
        file_name: "note.md".into(),
        section: Some("章节".into()),
        page: Some(1),
        text: "前文关键定义后文".into(),
        source_kind: SourceKind::Unlabeled,
        role: EvidenceRole::CurrentClaim,
        path: "/tmp/note.md".into(),
        pdf: None,
        aliases: Vec::new(),
        locator: locator.clone(),
    };
    let estimate = estimate_evidence_tokens(&evidence);
    let expected = crate::codex_runner::estimate_visible_tokens(&evidence.text)
        + crate::codex_runner::estimate_visible_tokens(&evidence.file_name)
        + crate::codex_runner::estimate_visible_tokens("章节")
        + 24;
    assert_eq!(
        estimate, expected,
        "locator.quote 是 text 的切片，不应重复计费"
    );
    // 不在 text 内的 quote 仍要计费。
    let outside = Evidence {
        text: "完全不同的正文".into(),
        locator: QuoteLocator { quote: "另一个来源的引用".into(), ..locator },
        ..evidence
    };
    assert!(
        estimate_evidence_tokens(&outside) > estimate,
        "不在 text 内的 quote 仍应计入预算"
    );
}

#[test]
fn tokenizer_keeps_accented_latin_and_cyrillic_whole() {
    assert!(tokenize("Привет").contains(&"Привет".to_lowercase()));
    assert!(tokenize("Café").contains(&"café".to_owned()));
    assert!(tokenize("naïve").contains(&"naïve".to_owned()));
    // 纯分隔符字符不会把词切开成碎片。
    assert!(!tokenize("Привет").contains(&"п".to_owned()));
    // CJK 仍然按字与二元组切分，不受影响。
    assert!(tokenize("中文检索").contains(&"中文".to_owned()));
}

#[test]
fn sync_marks_changed_and_removed_versions_stale() {
    let root = temp_root("versions");
    let old_path = root.join("old.md");
    let new_path = root.join("new.md");
    write_file(&old_path, "版本一");
    let mut db = KnowledgeDb::open_in_memory().unwrap();
    let library = db.add_library(root.to_str().unwrap(), "版本库", Vec::new()).unwrap();
    let first = db.documents(Some(&library.id)).unwrap().pop().unwrap();
    write_file(&old_path, "版本二");
    db.sync_library(&library.id).unwrap();
    let changed = db.document_summary_by_id(&first.id).unwrap();
    assert_ne!(first.hash, changed.hash);
    fs::rename(&old_path, &new_path).unwrap();
    db.sync_library(&library.id).unwrap();
    let rows = db.documents(Some(&library.id)).unwrap();
    let old = rows.iter().find(|row| row.path.ends_with("old.md")).unwrap();
    let new = rows.iter().find(|row| row.path.ends_with("new.md")).unwrap();
    assert!(matches!(old.status, DocumentStatus::Partial { .. }));
    assert!(matches!(new.status, DocumentStatus::Pending));
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn truncated_scan_does_not_mark_missing_documents_stale() {
    let root = temp_root("truncated-sync");
    let keep = root.join("keep.md");
    let missing = root.join("missing.md");
    write_file(&keep, "保留");
    write_file(&missing, "暂时读不到");
    let mut db = KnowledgeDb::open_in_memory().unwrap();
    let library = db.add_library(root.to_str().unwrap(), "截断库", Vec::new()).unwrap();
    let before = db
        .documents(Some(&library.id))
        .unwrap()
        .into_iter()
        .find(|document| document.path.ends_with("missing.md"))
        .expect("missing.md 应已登记");
    let plan = db.library_scan_plan(&library.id).unwrap().expect("应有扫描计划");
    fs::remove_file(&missing).unwrap();
    let mut scan = scan_root(&plan.root, &plan.exclusions).unwrap();
    // 模拟“文件数/字节数上限或子目录不可读”导致的不完整扫描。
    scan.limits.truncated = true;
    assert!(db.sync_library_scanned(&plan, scan).unwrap().is_some());
    let after = db.document_summary_by_id(&before.id).unwrap();
    assert!(
        !matches!(&after.status, DocumentStatus::Partial { detail, .. } if detail.starts_with("stale:")),
        "不完整扫描不能把未出现的文档判成已删除：{:?}",
        after.status
    );
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn retrieval_rejects_kb_disk_changes_before_sync() {
    let root = temp_root("stale-disk");
    let source_path = root.join("source.md");
    let kb_path = root.join("kb.md");
    write_file(&source_path, "源文章定义");
    write_file(&kb_path, "知识库原始条件");
    let mut db = KnowledgeDb::open_in_memory().unwrap();
    let library = db.add_library(root.to_str().unwrap(), "stale", Vec::new()).unwrap();
    let rows = db.documents(Some(&library.id)).unwrap();
    let source = rows.iter().find(|row| row.path.ends_with("source.md")).unwrap().clone();
    let kb = rows.iter().find(|row| row.path.ends_with("kb.md")).unwrap().clone();
    upsert_one(&mut db, &source, "源文章定义", "source");
    upsert_one(&mut db, &kb, "知识库原始条件", "kb");
    let request = request_for(
        &db,
        &library.id,
        source_path.to_str().unwrap(),
        "源文章定义",
        0,
        RetrievalMode::Selection,
    );
    write_file(&kb_path, "知识库已被修改");
    let error = db.retrieve_request(&request).unwrap_err();
    assert!(error.contains("scopeVersionHash") || error.contains("磁盘版本"));
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn nested_library_roots_are_rejected_both_ways() {
    let root = temp_root("nested");
    write_file(&root.join("parent.md"), "父目录");
    write_file(&root.join("child/inner.md"), "子目录");
    write_file(&root.join("child-sibling/other.md"), "同名前缀的兄弟目录");
    let mut db = KnowledgeDb::open_in_memory().unwrap();
    db.add_library(root.join("child").to_str().unwrap(), "child", Vec::new()).unwrap();
    let parent = db.add_library(root.to_str().unwrap(), "parent", Vec::new()).unwrap_err();
    assert!(parent.contains("包含已加入的知识库"), "{parent}");
    // 只是名字前缀相同的兄弟目录不算嵌套。
    db.add_library(root.join("child-sibling").to_str().unwrap(), "sibling", Vec::new()).unwrap();
    // 重新加入同一个目录仍然允许（等于重新扫描）。
    db.add_library(root.join("child").to_str().unwrap(), "child", Vec::new()).unwrap();
    let mut db = KnowledgeDb::open_in_memory().unwrap();
    db.add_library(root.to_str().unwrap(), "parent", Vec::new()).unwrap();
    let child = db.add_library(root.join("child").to_str().unwrap(), "child", Vec::new()).unwrap_err();
    assert!(child.contains("位于已加入的知识库"), "{child}");
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn foreground_embedding_stops_at_the_deadline_and_hands_the_rest_on() {
    let chunks: Vec<(String, String)> = (0..embedding::EMBEDDING_MAX_BATCH_SIZE * 2 + 1)
        .map(|index| (format!("chunk-{index}"), format!("正文 {index}")))
        .collect();
    let work = split_embedding_work(vec![EmbeddingChunkBatch {
        document_id: "doc".into(),
        document_hash: "hash".into(),
        extraction_version: "v1".into(),
        chunks,
    }]);
    assert_eq!(work.len(), 3);
    assert!(work.iter().all(|batch| batch.chunks.len() <= embedding::EMBEDDING_MAX_BATCH_SIZE));
    // 截止时间已过：一个批次都不算，全部交给后台。这里的 runtime 指向不存在的文件，
    // 只要真的去调用模型就会失败，所以 failed=false 也证明了没有调用。
    let runtime = embedding::EmbeddingRuntime::new("/nonexistent/helper", "/nonexistent/model", "/nonexistent/tokenizer");
    let outcome = embed_work(&runtime, work, Some(std::time::Instant::now()));
    assert!(!outcome.failed);
    assert_eq!(outcome.rest.len(), 3);
}

#[test]
fn page_by_page_upsert_rebuilds_only_the_new_pages() {
    let root = temp_root("page-upsert");
    let path = root.join("paged.md");
    write_file(&path, "分页内容");
    let mut db = KnowledgeDb::open_in_memory().unwrap();
    let library = db.add_library(root.to_str().unwrap(), "paged", Vec::new()).unwrap();
    let document = db.documents(Some(&library.id)).unwrap().pop().unwrap();
    let on_page = |id: &str, text: &str, page: usize| ExtractionSegment { page: Some(page), ..segment(id, text, "paged-section") };
    let input = |segments: Vec<ExtractionSegment>, issues: Vec<ExtractionIssue>, processed: usize| ExtractionUpsert {
        contract_version: KNOWLEDGE_CONTRACT_VERSION,
        document_id: document.id.clone(),
        document_hash: document.hash.clone(),
        extraction_version: "paged-v1".into(),
        segments,
        sections: vec![ExtractionSectionStructure {
            id: "paged-section".into(),
            heading: "paged".into(),
            heading_path: vec!["paged".into()],
            page_numbers: vec![1, 2, 3],
        }],
        processed_pages: processed,
        total_pages: Some(3),
        issues,
        complete: processed == 3,
    };
    let truncated = |page: usize| ExtractionIssue {
        kind: ExtractionIssueKind::Truncated,
        page: Some(page),
        detail: "第二页未完成".into(),
        retryable: true,
    };
    db.upsert_document(input(vec![on_page("p1", "第一页光合作用", 1)], Vec::new(), 1)).unwrap();
    let first_rowid: i64 = db.conn
        .query_row("SELECT rowid FROM chunks WHERE page = 1", [], |row| row.get(0))
        .unwrap();
    // 提取进度每页都变，范围哈希不能跟着变，否则提取期间的检索请求都会过期。
    let scope_after_one = db.scope_hash(Some(path.to_str().unwrap()), &[library.id.clone()]).unwrap();
    db.upsert_document(input(vec![on_page("p2", "第二页呼吸作用", 2)], Vec::new(), 2)).unwrap();
    let scope_after_two = db.scope_hash(Some(path.to_str().unwrap()), &[library.id.clone()]).unwrap();
    assert_eq!(scope_after_one, scope_after_two);
    db.upsert_document(input(vec![on_page("p2", "第二页呼吸作用", 2)], vec![truncated(2)], 2)).unwrap();
    // 第一页的分块没有被删掉重建：rowid 不变。
    let still: i64 = db.conn
        .query_row("SELECT rowid FROM chunks WHERE page = 1", [], |row| row.get(0))
        .unwrap();
    assert_eq!(still, first_rowid);
    // 第三页到来时第二页的问题消失，第二页的状态要跟着变回 ready。
    let summary = db.upsert_document(input(vec![on_page("p3", "第三页蒸腾作用", 3)], Vec::new(), 3)).unwrap();
    assert_eq!(summary.chunk_count, 3);
    let fts: i64 = db.conn
        .query_row("SELECT COUNT(*) FROM chunks_fts WHERE document_id = ?1", [&document.id], |row| row.get(0))
        .unwrap();
    assert_eq!(fts, 3);
    let page_two: String = db.conn
        .query_row("SELECT status_json FROM page_meta WHERE page = 2", [], |row| row.get(0))
        .unwrap();
    assert!(page_two.contains("ready"), "{page_two}");
    // 片段换页时，旧页上的分块被清掉。
    db.upsert_document(input(vec![on_page("p1", "第一页光合作用", 3)], Vec::new(), 3)).unwrap();
    let page_one: i64 = db.conn
        .query_row("SELECT COUNT(*) FROM chunks WHERE page = 1", [], |row| row.get(0))
        .unwrap();
    assert_eq!(page_one, 0);
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn scope_hash_tracks_extraction_progress_without_updated_at_noise() {
    let root = temp_root("scope-progress");
    let path = root.join("progress.md");
    write_file(&path, "进度定义条件");
    let mut db = KnowledgeDb::open_in_memory().unwrap();
    let library = db.add_library(root.to_str().unwrap(), "scope", Vec::new()).unwrap();
    let document = db.documents(Some(&library.id)).unwrap().pop().unwrap();
    let segment = segment("scope-segment", "进度定义条件", "scope-section");
    let section = ExtractionSectionStructure {
        id: "scope-section".into(),
        heading: "scope".into(),
        heading_path: vec!["scope".into()],
        page_numbers: vec![1],
    };
    let mut partial = ExtractionUpsert {
        contract_version: KNOWLEDGE_CONTRACT_VERSION,
        document_id: document.id.clone(),
        document_hash: document.hash.clone(),
        extraction_version: "scope-v1".into(),
        segments: vec![segment.clone()],
        sections: vec![section.clone()],
        processed_pages: 0,
        total_pages: Some(1),
        issues: vec![ExtractionIssue {
            kind: ExtractionIssueKind::Truncated,
            page: Some(1),
            detail: "still processing".into(),
            retryable: true,
        }],
        complete: false,
    };
    db.upsert_document(partial.clone()).unwrap();
    let partial_scope = db.scope_hash(Some(path.to_str().unwrap()), &[library.id.clone()]).unwrap();
    partial.processed_pages = 1;
    partial.issues.clear();
    partial.complete = true;
    db.upsert_document(partial).unwrap();
    let ready_scope = db.scope_hash(Some(path.to_str().unwrap()), &[library.id]).unwrap();
    assert_ne!(partial_scope, ready_scope);
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn standalone_current_document_works_without_library_or_sibling_scan() {
    let root = temp_root("standalone");
    let source_path = root.join("source.md");
    let sibling_path = root.join("sibling.md");
    write_file(&source_path, "当前文章定义条件");
    write_file(&sibling_path, "未明确选择的兄弟资料");
    let mut db = KnowledgeDb::open_in_memory().unwrap();
    let summary = db.ensure_document(source_path.to_str().unwrap()).unwrap();
    assert!(db.libraries_public().unwrap().is_empty());
    assert!(db.documents(None).unwrap().is_empty());
    assert_eq!(db.pending_documents().unwrap().len(), 1);
    upsert_one(&mut db, &summary, "当前文章定义条件", "standalone-section");
    let mut request = request_for(&db, "unused", source_path.to_str().unwrap(), "当前文章", 0, RetrievalMode::Selection);
    request.library_ids.clear();
    request.scope_version_hash = db.scope_hash(Some(source_path.to_str().unwrap()), &[]).unwrap();
    request.source_version.extraction_version = Some("test-extractor-v1".into());
    let packet = db.retrieve_request(&request).unwrap();
    assert!(packet.evidence.iter().any(|evidence| evidence.path.ends_with("source.md")));
    assert!(!db.pending_documents().unwrap().iter().any(|document| document.path.ends_with("sibling.md")));
    write_file(&source_path, "当前文章新版本定义条件");
    let changed = db.ensure_document(source_path.to_str().unwrap()).unwrap();
    assert_ne!(summary.hash, changed.hash);
    assert!(matches!(changed.status, DocumentStatus::Pending));
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn libraries_public_refreshes_scan_counts_after_document_mutations() {
    let root = temp_root("library-counts");
    let ready_path = root.join("ready.md");
    let unsupported_path = root.join("unsupported.bin");
    write_file(&ready_path, "ready");
    write_file(&unsupported_path, "binary");
    let mut db = KnowledgeDb::open_in_memory().unwrap();
    let library = db.add_library(root.to_str().unwrap(), "counts", Vec::new()).unwrap();
    let initial = db.libraries_public().unwrap().into_iter().find(|item| item.id == library.id).unwrap();
    let initial_counts = match initial.scan { LibraryScanStatus::Ready { counts } => counts, other => panic!("unexpected scan: {:?}", other) };
    assert_eq!(initial_counts.processed_files, 0);
    assert_eq!(initial_counts.failed_files, 1);
    let ready = db.documents(Some(&library.id)).unwrap().into_iter().find(|doc| doc.path.ends_with("ready.md")).unwrap();
    upsert_one(&mut db, &ready, "ready", "counts-section");
    let after_ready = db.libraries_public().unwrap().into_iter().find(|item| item.id == library.id).unwrap();
    let ready_counts = match after_ready.scan { LibraryScanStatus::Ready { counts } => counts, other => panic!("unexpected scan: {:?}", other) };
    assert_eq!(ready_counts.processed_files, 1);
    assert_eq!(ready_counts.failed_files, 1);
    let changes: i64 = db.conn.query_row("SELECT total_changes()", [], |row| row.get(0)).unwrap();
    db.libraries_public().unwrap();
    let after_read: i64 = db.conn.query_row("SELECT total_changes()", [], |row| row.get(0)).unwrap();
    assert_eq!(changes, after_read, "unchanged public counts must not rewrite SQLite");
    db.fail_document(&ready.id, &ready.hash, "fixture failure").unwrap();
    let after_fail = db.libraries_public().unwrap().into_iter().find(|item| item.id == library.id).unwrap();
    let fail_counts = match after_fail.scan { LibraryScanStatus::Ready { counts } => counts, other => panic!("unexpected scan: {:?}", other) };
    assert_eq!(fail_counts.processed_files, 0);
    assert_eq!(fail_counts.failed_files, 2);
    fs::remove_dir_all(root).unwrap();
}

#[test]
#[ignore = "真实提取器/embedding 评估由外部 harness 提供输入，不在默认单元测试中读取 corpus"]
fn knowledge_eval_harness_reservation() {
    let evaluation_started = std::time::Instant::now();
    let input = std::env::var("ONEOMI_KNOWLEDGE_EVAL_INPUT").expect("eval input path");
    let output = std::env::var("ONEOMI_KNOWLEDGE_EVAL_OUTPUT").expect("eval output path");
    let input_hash = sha256_file(Path::new(&input)).expect("hash eval input");
    let payload: EvalInput = serde_json::from_str(&fs::read_to_string(&input).expect("read eval input"))
        .expect("decode eval input");
    let mut db = if let Ok(path) = std::env::var("ONEOMI_KNOWLEDGE_EVAL_DB") {
        let path = Path::new(&path);
        assert!(!path.exists(), "evaluation requires a new isolated SQLite path");
        KnowledgeDb::open_path(path).expect("open isolated eval sqlite")
    } else {
        KnowledgeDb::open_in_memory().expect("open eval sqlite")
    };
    let mut library_ids = HashMap::new();
    let mut library_roots = HashMap::new();
    let mut libraries = payload.libraries;
    if libraries.is_empty() {
        if let Some(root) = payload.root.clone() {
            libraries.push(EvalLibraryInput {
                root,
                name: payload.name.clone().unwrap_or_else(|| "eval".into()),
                exclusions: Vec::new(),
            });
        }
    }
    for library in libraries {
        let created = db
            .add_library(&library.root, &library.name, library.exclusions)
            .expect("add eval library");
        library_roots.insert(library.root.clone(), created.id.clone());
        library_roots.insert(created.root.clone(), created.id.clone());
        library_ids.insert(library.root, created.id);
    }
    let mut document_summaries = HashMap::new();
    for document in payload.documents {
        let mut summary = db
            .ensure_document(&document.path)
            .expect("ensure eval document");
        for mut upsert in document.upserts {
            upsert.document_id = summary.id.clone();
            upsert.document_hash = summary.hash.clone();
            summary = db.upsert_document(upsert).expect("upsert eval extraction");
        }
        document_summaries.insert(document.path, summary);
    }
    for mut upsert in payload.upserts {
        if let Some(summary) = document_summaries
            .values()
            .find(|summary| summary.id == upsert.document_id)
            .cloned()
        {
            upsert.document_id = summary.id;
            upsert.document_hash = summary.hash;
        }
        db.upsert_document(upsert).expect("upsert eval extraction");
    }
    let mut errors = Vec::new();
    let mut requests = payload.requests;
    requests.extend(payload.cases.into_iter().map(|case| {
        normalize_eval_request(&db, case.request, case.library_roots, &library_roots)
            .expect("normalize eval case")
    }));
    let runtime = embedding::production_runtime().expect("production embedding runtime");
    let mut normalized_requests = Vec::with_capacity(requests.len());
    for request in requests {
        normalized_requests.push(
            normalize_eval_request(&db, request, None, &library_roots)
                .expect("normalize eval request"),
        );
    }
    GLOBAL_DB
        .set(Mutex::new(db))
        .map_err(|_| "eval harness GLOBAL_DB 已初始化，无法替换为隔离 SQLite".to_string())
        .expect("initialize eval GLOBAL_DB");
    let mut packets = Vec::new();
    let mut fit_packets = Vec::new();
    let mut ai_responses = Vec::new();
    let mut ai_errors = Vec::new();
    let mut timings = Vec::new();
    for request in normalized_requests {
        let retrieval_started = std::time::Instant::now();
        let packet = match with_global_db(|db| retrieve_eval_with_embeddings(db, &runtime, &request)) {
            Ok(packet) => packet,
            Err(error) => {
                errors.push(serde_json::json!({ "requestId": request.request_id, "error": error }));
                continue;
            }
        };
        let retrieval_ms = retrieval_started.elapsed().as_millis();
        packets.push(serde_json::to_value(&packet).expect("encode eval packet"));
        let task = eval_check_task(&request, packet.clone());
        let fit_started = std::time::Instant::now();
        let fit = knowledge_ai::fit_task_for_eval(task.clone()).expect("fit eval task");
        let fit_ms = fit_started.elapsed().as_millis();
        fit_packets.push(serde_json::to_value(&fit).expect("encode fit packet"));
        // 评估路径也必须携带指纹执行（后端把它当必填项）。这里走
        // 同一个 preview 命令，避免再复制一套装配与指纹口径。
        let mut task = task;
        task.preview_fingerprint = Some(fit.fingerprint.clone());
        let should_run_ai = !fit.can_call || eval_ai_selected(&request.request_id);
        let ai_started = std::time::Instant::now();
        if should_run_ai {
            match knowledge_ai::run_task_for_eval(task) {
                Ok(response) => ai_responses.push(serde_json::to_value(response).expect("encode eval AI response")),
                Err(error) => ai_errors.push(serde_json::json!({ "requestId": request.request_id, "error": error })),
            }
        }
        let ai_ms = if should_run_ai { Some(ai_started.elapsed().as_millis()) } else { None };
        timings.push(serde_json::json!({ "requestId": request.request_id, "retrievalMs": retrieval_ms, "fitMs": fit_ms, "aiMs": ai_ms }));
        eprintln!("eval {}: retrieval {} ms, fit {} ms, AI {:?} ms", request.request_id, retrieval_ms, fit_ms, ai_ms);
    }
    let summaries = with_global_db(|db| db.documents(None)).expect("read eval summaries");
    let result = serde_json::json!({
        "contractVersion": KNOWLEDGE_CONTRACT_VERSION,
        "inputHash": input_hash,
        "packets": packets,
        "errors": errors,
        "fitPackets": fit_packets,
        "aiResponses": ai_responses,
        "aiErrors": ai_errors,
        "libraryIds": library_ids,
        "docSummaries": summaries,
        "scopes": library_roots,
        "timings": timings,
        "totalElapsedMs": evaluation_started.elapsed().as_millis(),
    });
    fs::write(output, serde_json::to_vec_pretty(&result).expect("encode eval output"))
        .expect("write eval output");
}

#[derive(Debug, Deserialize)]
struct EvalInput {
    #[serde(default)]
    libraries: Vec<EvalLibraryInput>,
    #[serde(default)]
    root: Option<String>,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    documents: Vec<EvalDocumentInput>,
    #[serde(default)]
    upserts: Vec<ExtractionUpsert>,
    #[serde(default)]
    requests: Vec<RetrievalRequest>,
    #[serde(default)]
    cases: Vec<EvalCaseInput>,
}

#[derive(Clone, Debug, Deserialize)]
struct EvalDocumentInput {
    path: String,
    #[serde(default)]
    upserts: Vec<ExtractionUpsert>,
    #[serde(default)]
    #[serde(rename = "summary")]
    _summary: Option<DocumentSummary>,
}

#[derive(Debug, Deserialize)]
struct EvalCaseInput {
    request: RetrievalRequest,
    #[serde(default, alias = "libraryRoots")]
    library_roots: Option<Vec<String>>,
}

#[derive(Debug, Deserialize)]
struct EvalLibraryInput {
    root: String,
    name: String,
    #[serde(default)]
    exclusions: Vec<String>,
}

fn normalize_eval_request(
    db: &KnowledgeDb,
    mut request: RetrievalRequest,
    library_roots: Option<Vec<String>>,
    root_map: &HashMap<String, String>,
) -> Result<RetrievalRequest, String> {
    let roots = library_roots.unwrap_or_default();
    if !roots.is_empty() {
        request.library_ids = roots
            .into_iter()
            .map(|root| root_map.get(&root).cloned().unwrap_or(root))
            .collect();
    } else {
        request.library_ids = request
            .library_ids
            .into_iter()
            .map(|id| root_map.get(&id).cloned().unwrap_or(id))
            .collect();
    }
    if let Some(document) = db.current_document_for_path(&request.source.path)? {
        if request.source_version.document_hash.is_none() {
            request.source_version.document_hash = Some(document.hash.clone());
        }
        if request.source_version.extraction_version.is_none() {
            request.source_version.extraction_version = document.extraction_version.clone();
        }
    }
    if request.scope_version_hash.is_empty() {
        request.scope_version_hash = db.scope_hash(
            Some(&request.source.path),
            &request.library_ids,
        )?;
    }
    Ok(request)
}

fn eval_ai_selected(request_id: &str) -> bool {
    let Ok(selection) = std::env::var("ONEOMI_KNOWLEDGE_EVAL_AI") else { return false; };
    selection.trim() == "all"
        || selection
            .split(',')
            .map(str::trim)
            .any(|candidate| candidate == request_id)
}

fn eval_check_task(request: &RetrievalRequest, packet: RetrievalPacket) -> knowledge_ai::CheckTask {
    knowledge_ai::CheckTask {
        contract_version: 2,
        request_id: request.request_id.clone(),
        mode: request.mode.clone(),
        focus_section_id: request.focus_section_id.clone(),
        source: reading_source_from_wire(&request.source),
        source_version: request.source_version.clone(),
        understanding: request.understanding.clone(),
        library_ids: request.library_ids.clone(),
        scope_version_hash: request.scope_version_hash.clone(),
        selected_evidence_ids: packet.evidence.iter().map(|evidence| evidence.id.clone()).collect(),
        packet,
        budget: knowledge_ai::CheckBudget {
            first_round_input_tokens: request.budget.first_round_input_tokens,
            cumulative_input_tokens: request.budget.cumulative_input_tokens,
            max_app_calls: 2,
        },
        preview_fingerprint: None,
    }
}

fn reading_source_from_wire(source: &ReadingSourceWire) -> reading_ai::ReadingSource {
    reading_ai::ReadingSource {
        path: source.path.clone(),
        quote: source.quote.clone(),
        start: source.start as i64,
        end: source.end as i64,
        prefix: source.prefix.clone(),
        suffix: source.suffix.clone(),
        heading: source.heading.clone(),
        annotation_id: source.annotation_id.clone(),
        pdf: source.pdf.as_ref().map(|pdf| reading_ai::PdfAnchor {
            page: pdf.page as i64,
            document_hash: pdf.document_hash.clone(),
            text_source: match pdf.text_source {
                PdfTextSource::Text => reading_ai::PdfTextSource::Text,
                PdfTextSource::Ocr => reading_ai::PdfTextSource::Ocr,
            },
            rects: pdf.rects.iter().map(|rect| reading_ai::PdfRect {
                x: rect.x,
                y: rect.y,
                width: rect.width,
                height: rect.height,
            }).collect(),
        }),
    }
}

fn retrieve_eval_with_embeddings(
    db: &mut KnowledgeDb,
    runtime: &embedding::EmbeddingRuntime,
    request: &RetrievalRequest,
) -> Result<RetrievalPacket, String> {
    if !matches!(request.retrieval.method, RetrievalMethod::Semantic | RetrievalMethod::Hybrid) {
        return db.retrieve_request(request);
    }
    let query_vectors = embed_texts_batched(runtime, retrieval_query_texts(request))?;
    let batches = db.embedding_work_for_request(request)?;
    for batch in batches {
        for chunk_batch in batch.chunks.chunks(embedding::EMBEDDING_MAX_BATCH_SIZE) {
            let vectors = runtime
                .embed_texts(chunk_batch.iter().map(|(_, text)| text.clone()).collect())
                .map_err(|error| error.to_string())?;
            let stored = chunk_batch
                .iter()
                .cloned()
                .zip(vectors)
                .map(|((chunk_id, _), vector)| (chunk_id, vector))
                .collect::<Vec<_>>();
            db.store_chunk_vectors(
                &batch.document_id,
                &batch.document_hash,
                &batch.extraction_version,
                embedding::EMBEDDING_MODEL_ID,
                embedding::EMBEDDING_MODEL_REVISION,
                &stored,
            )?;
        }
    }
    db.retrieve_with_vectors(request, &query_vectors)
}
