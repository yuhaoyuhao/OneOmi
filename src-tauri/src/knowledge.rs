//! Persistent local knowledge libraries, extraction snapshots, and retrieval.
//!
//! The module deliberately owns the boundary between Tauri JSON and the local
//! index.  A client can ask for a preview or submit an extraction snapshot,
//! but it cannot manufacture an evidence packet: packet evidence is loaded
//! from the current SQLite version and is checked again before it is exposed to
//! the reading-AI worker.

use crate::{embedding, paths, reading_ai};

mod outline;
mod question;
mod studio;
pub use outline::{DocumentOutline, OutlineSection};
pub(crate) use outline::{document_outline, OUTLINE_MAX_SOURCES};
pub use question::{DocumentQuestionRequest, QuestionRetrievalPacket, QuestionRetrievalRequest};
pub use studio::{StudioCoverage, StudioSample};
pub(crate) use studio::{sample_documents, sample_libraries, STUDIO_TOKEN_BUDGET};
pub(crate) use question::{
    retrieve_for_document_question, retrieve_for_question, validate_document_question_request,
    validate_question_request, QUESTION_MAX_EVIDENCE,
};
use parking_lot::Mutex;
use rusqlite::{params, params_from_iter, types::Value, Connection, OptionalExtension, Row, Transaction};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

#[cfg(unix)]
use std::os::unix::fs::MetadataExt;

pub const KNOWLEDGE_CONTRACT_VERSION: u32 = 1;
const DB_FILE: &str = "knowledge.sqlite3";
const INTERNAL_LIBRARY_ID: &str = "__oneomi_current_sources__";
const INTERNAL_LIBRARY_NAME: &str = "__internal_current_sources__";
const MAX_LIBRARY_NAME: usize = 256;
const MAX_LIBRARY_EXCLUSIONS: usize = 256;
const MAX_REQUEST_ID: usize = 128;
const MAX_DOCUMENT_ID: usize = 128;
const MAX_PATH: usize = 4096;
const MAX_HASH: usize = 64;
const MAX_EXTRACTION_VERSION: usize = 128;
const MAX_TEXT: usize = 8 * 1024 * 1024;
const MAX_SEGMENTS_PER_UPSERT: usize = 20_000;
const MAX_SECTIONS_PER_UPSERT: usize = 20_000;
const MAX_ISSUES_PER_UPSERT: usize = 50_000;
const MAX_UPSERT_PAYLOAD_BYTES: usize = 64 * 1024 * 1024;
const MAX_EVIDENCE: usize = 200;
const MAX_CANDIDATES: usize = 10_000;
const MAX_PREVIEW_ENTRIES: usize = 50_000;
const MAX_SCAN_ENTRIES: usize = 100_000;
const MAX_SCAN_DEPTH: usize = 64;
const MAX_SCAN_FILES: usize = 20_000;
const MAX_SCAN_BYTES: u64 = 512 * 1024 * 1024;
const RRF_K: f64 = 60.0;
const TOKEN_BUDGET_RESERVE: usize = 512;
const MAX_INDEX_CHUNK_SCALARS: usize = 200;
const MAX_PDF_ANCHOR_RECTS: usize = 500;

static GLOBAL_DB: OnceLock<Mutex<KnowledgeDb>> = OnceLock::new();
static PRODUCTION_EMBEDDING: OnceLock<Result<embedding::EmbeddingRuntime, String>> = OnceLock::new();

#[derive(Clone, Debug)]
pub(crate) struct EmbeddingChunkBatch {
    pub document_id: String,
    pub document_hash: String,
    pub extraction_version: String,
    pub chunks: Vec<(String, String)>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LibraryScanCounts {
    pub discovered_files: usize,
    pub supported_files: usize,
    pub processed_files: usize,
    pub failed_files: usize,
}

/// Native-side packet verification shared with the reading-AI worker.  The
/// caller supplies the original ReadingSource and selected libraries; packet
/// text, locator, hash, and scope are all rechecked against SQLite.
pub(crate) fn validate_packet(
    task_source: &reading_ai::ReadingSource,
    library_ids: &[String],
    packet: &RetrievalPacket,
) -> Result<(), String> {
    with_verified_scope(Some(&task_source.path), library_ids, |db, scope| {
        db.validate_packet_with_scope(task_source, library_ids, packet, Some(scope))
    })
}

pub(crate) fn validate_packet_focus(
    task_source: &reading_ai::ReadingSource,
    library_ids: &[String],
    focus_section_id: &str,
    packet: &RetrievalPacket,
) -> Result<(), String> {
    with_verified_scope(Some(&task_source.path), library_ids, |db, scope| {
        db.validate_packet_focus_with_scope(task_source, library_ids, focus_section_id, packet, Some(scope))
    })
}

/// Shared retrieval entry point for the reading-AI worker.  Tauri uses the
/// same function, so both paths get identical scope and version checks.
pub(crate) fn retrieve(request: RetrievalRequest) -> Result<RetrievalPacket, String> {
    with_verified_scope(Some(&request.source.path), &request.library_ids, |db, scope| {
        db.retrieve_request_with_scope(&request, Some(scope))
    })
}

/// Return the bounded lexical/semantic query windows used by retrieval. The
/// embedding worker must embed every returned window; it must not concatenate
/// them into a long input that the fixed 256-token runtime would reject.
pub(crate) fn retrieval_query_texts(request: &RetrievalRequest) -> Vec<String> {
    build_query_specs(request)
        .into_iter()
        .map(|query| query.text)
        .collect()
}

/// One explicit supplemental retrieval pass. It remains separate from
/// `retrieve` so the worker can enforce its two-call lifecycle.
pub(crate) fn refine(request: RetrievalRequest, extra_queries: Vec<String>) -> Result<RetrievalPacket, String> {
    retrieve_with_production_embeddings(request, extra_queries)
}

fn refine_lexical(request: RetrievalRequest, extra_queries: Vec<String>) -> Result<RetrievalPacket, String> {
    with_verified_scope(Some(&request.source.path), &request.library_ids, |db, scope| {
        db.refine_request_with_scope(&request, &extra_queries, Some(scope))
    })
}

/// Store real provider output for the current document snapshot.  The vector
/// bytes are never synthesized from document hashes; callers must pass the
/// model identity and one vector per existing chunk.
pub(crate) fn store_chunk_vectors(
    document_id: String,
    document_hash: String,
    extraction_version: String,
    model_id: String,
    model_revision: String,
    vectors: Vec<(String, Vec<f32>)>,
) -> Result<(), String> {
    with_global_db(|db| {
        db.store_chunk_vectors(
            &document_id,
            &document_hash,
            &extraction_version,
            &model_id,
            &model_revision,
            &vectors,
        )
    })
}

/// 🔴 文档版本在读取 chunk 文本与写入向量之间变化时，`store_chunk_vectors`
/// 会拒绝落库。这是正常竞态，不能让整次检索失败：跳过该批次并继续，检索本身
/// 仍能用已入库的词法/向量证据完成。返回是否真的写入。
fn store_batch_vectors(batch: &EmbeddingChunkBatch, vectors: Vec<(String, Vec<f32>)>) -> bool {
    store_batch_vectors_with(batch, vectors, |batch, vectors| {
        store_chunk_vectors(
            batch.document_id.clone(),
            batch.document_hash.clone(),
            batch.extraction_version.clone(),
            embedding::EMBEDDING_MODEL_ID.to_owned(),
            embedding::EMBEDDING_MODEL_REVISION.to_owned(),
            vectors,
        )
    })
}

fn store_batch_vectors_with<F>(
    batch: &EmbeddingChunkBatch,
    vectors: Vec<(String, Vec<f32>)>,
    write: F,
) -> bool
where
    F: FnOnce(&EmbeddingChunkBatch, Vec<(String, Vec<f32>)>) -> Result<(), String>,
{
    match write(batch, vectors) {
        Ok(()) => true,
        Err(error) => {
            eprintln!("[knowledge] 向量批次未写入，当前检索将标记语义覆盖缺口：{error}");
            false
        }
    }
}

fn production_embedding_runtime() -> Result<embedding::EmbeddingRuntime, String> {
    PRODUCTION_EMBEDDING
        .get_or_init(embedding::production_runtime)
        .clone()
}

fn semantic_query_texts(request: &RetrievalRequest, extra_queries: &[String]) -> Vec<String> {
    let mut texts = retrieval_query_texts(request);
    // 🔴 `retrieve_with_vectors_and_queries` 要求「每条查询恰好一个向量」
    // （expected = build_query_specs().len() + extra_queries.len()）。补检长查询
    // 若按 180 字窗口展开就会多出向量，语义/混合模式下必然整次检索失败，
    // 所以补检查询在这里统一截断成单窗口。
    for extra in extra_queries {
        texts.push(truncate_query_window(extra));
    }
    texts
}

fn embed_texts_batched(
    runtime: &embedding::EmbeddingRuntime,
    texts: Vec<String>,
) -> Result<Vec<Vec<f32>>, String> {
    let mut vectors = Vec::with_capacity(texts.len());
    for batch in texts.chunks(embedding::EMBEDDING_MAX_BATCH_SIZE) {
        vectors.extend(
            runtime
                .embed_texts(batch.to_vec())
                .map_err(|error| error.to_string())?,
        );
    }
    Ok(vectors)
}

/// Retrieve with the bundled local semantic provider. All SQLite operations
/// are split around embedding calls: read the missing chunk texts under the
/// DB mutex, release it, run the helper, then reacquire the mutex only to
/// persist vectors. This keeps the global DB lock out of the long-running
/// model process.
pub(crate) fn retrieve_with_production_embeddings(
    request: RetrievalRequest,
    extra_queries: Vec<String>,
) -> Result<RetrievalPacket, String> {
    if !matches!(request.retrieval.method, RetrievalMethod::Semantic | RetrievalMethod::Hybrid) {
        return if extra_queries.is_empty() {
            retrieve(request)
        } else {
            refine_lexical(request, extra_queries)
        };
    }
    let runtime = match production_embedding_runtime() {
        Ok(runtime) => runtime,
        Err(_error) => {
            // The packet remains useful as lexical evidence, but the native
            // retrieval code records semantic coverage as notReady because it
            // is called without query vectors.
            return if extra_queries.is_empty() {
                retrieve(request)
            } else {
                refine_lexical(request, extra_queries)
            };
        }
    };
    let query_texts = semantic_query_texts(&request, &extra_queries);
    let query_vectors = match embed_texts_batched(&runtime, query_texts) {
        Ok(vectors) => vectors,
        Err(_error) => {
            return if extra_queries.is_empty() {
                retrieve(request)
            } else {
                refine_lexical(request, extra_queries)
            };
        }
    };
    let batches = with_global_db(|db| db.embedding_work_for_request(&request))?;
    let mut vector_write_failed = false;
    'batches: for batch in batches {
        for chunk_batch in batch.chunks.chunks(embedding::EMBEDDING_MAX_BATCH_SIZE) {
            let texts = chunk_batch
                .iter()
                .map(|(_, text)| text.clone())
                .collect::<Vec<_>>();
            let vectors = match runtime.embed_texts(texts) {
                Ok(vectors) => vectors,
                Err(error) => {
                    // 一个 chunk 批次失败（例如单条过长、helper 瞬断）不应
                    // 让整次检索/理解检查直接失败；保留已有向量与词法结果，
                    // 并把语义覆盖标成不完整。
                    eprintln!("[knowledge] 向量批次失败，保留词法结果并标记语义缺口：{error}");
                    vector_write_failed = true;
                    break 'batches;
                }
            };
            let stored = chunk_batch
                .iter()
                .cloned()
                .zip(vectors)
                .map(|((chunk_id, _), vector)| (chunk_id, vector))
                .collect::<Vec<_>>();
            if !store_batch_vectors(&batch, stored) {
                vector_write_failed = true;
            }
        }
    }
    let mut packet = with_verified_scope(Some(&request.source.path), &request.library_ids, |db, scope| {
        db.retrieve_with_vectors_and_queries_scoped(&request, &extra_queries, &query_vectors, Some(scope))
    })?;
    if vector_write_failed {
        // A stale document version is an expected race, but it still means the
        // semantic index is incomplete for this packet. Keep lexical evidence
        // usable while exposing the degraded semantic coverage to the caller;
        // otherwise `semantic_available` would make a lexical-only packet look
        // complete.
        packet.gaps.push(RetrievalGap::NoIndex {
            library_id: "semantic".into(),
            detail: "部分 chunk vector 未能写入，当前 packet 的语义覆盖不完整；下一次检索将重试".into(),
        });
        packet.coverage.selected_evidence.status = CoverageStatus::Partial;
        packet.coverage.selected_evidence.gaps.push(CoverageGap::NotRetrieved {
            detail: "部分语义索引未能写入，当前结果保留词法证据".into(),
        });
    }
    Ok(packet)
}

pub(crate) fn source_as_wire(source: &reading_ai::ReadingSource) -> ReadingSourceWire {
    source_to_wire(source)
}

/// 🔴 目录遍历与逐文件 SHA-256 绝不能持有全局 DB 锁：前端每 30s 同步一次，
/// 一次大库扫描会把所有知识库读写与检索全部堵住。预览完全不碰 SQLite，
/// 因此整段在锁外执行。
#[tauri::command]
pub async fn knowledge_preview_library(root: String, exclusions: Vec<String>) -> Result<LibraryPreview, String> {
    tauri::async_runtime::spawn_blocking(move || preview_library(&root, exclusions))
        .await
        .map_err(|_| "知识库后台任务线程异常".to_string())?
}

#[tauri::command]
pub async fn knowledge_add_library(
    root: String,
    name: String,
    exclusions: Vec<String>,
) -> Result<Library, String> {
    validate_library_name(&name)?;
    validate_exclusions(&exclusions)?;
    let canonical = canonical_root(&root)?;
    let root_string = path_string(&canonical);
    // 锁外扫描，写库只留一次短临界区。
    let scan = tauri::async_runtime::spawn_blocking({
        let root_string = root_string.clone();
        let exclusions = exclusions.clone();
        move || scan_root(&root_string, &exclusions)
    })
    .await
    .map_err(|_| "知识库后台任务线程异常".to_string())??;
    with_global_db_blocking(move |db| db.add_library_scanned(&root_string, &name, exclusions, scan)).await
}

#[tauri::command]
pub async fn knowledge_libraries() -> Result<Vec<Library>, String> {
    with_global_db_blocking(|db| db.libraries_public()).await
}

#[tauri::command]
pub async fn knowledge_documents(library_id: Option<String>) -> Result<Vec<DocumentSummary>, String> {
    with_global_db_blocking(move |db| db.documents(library_id.as_deref())).await
}

#[tauri::command]
pub async fn knowledge_set_library(
    id: String,
    paused: bool,
    exclusions: Option<Vec<String>>,
) -> Result<Library, String> {
    let configured = with_global_db_blocking({
        let id = id.clone();
        move |db| db.set_library(&id, paused, exclusions)
    })
    .await?;
    if paused {
        return Ok(configured);
    }
    // 恢复轮询同样要在锁外扫描；set_library 只落配置与 Scanning 状态。
    knowledge_sync_library(id).await
}

#[tauri::command]
pub async fn knowledge_remove_library(id: String) -> Result<(), String> {
    with_global_db_blocking(move |db| db.remove_library(&id)).await
}

/// 🔴 同步拆成「短锁读扫描计划 → 锁外遍历与哈希 → 短锁写库」。
/// 两把锁之间如果库的 root/exclusions 被改过，这次扫描就是过期的，
/// 丢弃结果并整体重试，绝不拿旧排除项落库。
#[tauri::command]
pub async fn knowledge_sync_library(id: String) -> Result<Library, String> {
    const MAX_SCAN_ATTEMPTS: usize = 3;
    for _ in 0..MAX_SCAN_ATTEMPTS {
        let plan = match with_global_db_blocking({
            let id = id.clone();
            move |db| db.library_scan_plan(&id)
        })
        .await?
        {
            Some(plan) => plan,
            // 不存在或内部库：与旧的 sync_library 一样立即返回，不扫描。
            None => return with_global_db_blocking(move |db| db.sync_library_without_scan(&id)).await,
        };
        let scan_target = plan.clone();
        let scanned = tauri::async_runtime::spawn_blocking(move || {
            scan_root(&scan_target.root, &scan_target.exclusions)
        })
        .await
        .map_err(|_| "知识库后台任务线程异常".to_string())?;
        match scanned {
            Ok(scan) => {
                if let Some(library) =
                    with_global_db_blocking(move |db| db.sync_library_scanned(&plan, scan)).await?
                {
                    return Ok(library);
                }
                // 配置在扫描期间被改动：丢弃这次结果并重试。
            }
            Err(error) => {
                return with_global_db_blocking(move |db| db.mark_library_scan_failed(&plan, &error)).await;
            }
        }
    }
    Err("知识库配置在扫描期间持续变化，请稍后重试".into())
}

#[tauri::command]
pub async fn knowledge_ensure_document(path: String) -> Result<DocumentSummary, String> {
    with_global_db_blocking(move |db| db.ensure_document(&path)).await
}

#[tauri::command]
pub async fn knowledge_read_document(id: String) -> Result<Document, String> {
    with_global_db_blocking(move |db| db.read_document(&id)).await
}

#[tauri::command]
pub async fn knowledge_pending_documents() -> Result<Vec<DocumentSummary>, String> {
    with_global_db_blocking(|db| db.pending_documents()).await
}

#[tauri::command]
pub async fn knowledge_upsert_document(input: ExtractionUpsert) -> Result<DocumentSummary, String> {
    with_global_db_blocking(move |db| db.upsert_document(input)).await
}

#[tauri::command]
pub async fn knowledge_fail_document(
    id: String,
    hash: String,
    error: String,
) -> Result<DocumentSummary, String> {
    with_global_db_blocking(move |db| db.fail_document(&id, &hash, &error)).await
}

#[tauri::command]
pub async fn knowledge_set_document_source_kind(
    document_id: String,
    source_kind: SourceKind,
) -> Result<DocumentSummary, String> {
    with_global_db_blocking(move |db| db.set_document_source_kind(&document_id, source_kind)).await
}

#[tauri::command]
pub async fn knowledge_scope(
    source_path: Option<String>,
    library_ids: Vec<String>,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || verified_scope_version(source_path.as_deref(), &library_ids).map(|version| version.hash))
        .await
        .map_err(|_| "知识库后台任务线程异常".to_string())?
}

#[tauri::command]
pub async fn knowledge_retrieve(input: RetrievalRequest) -> Result<RetrievalPacket, String> {
    tauri::async_runtime::spawn_blocking(move || retrieve_with_production_embeddings(input, Vec::new()))
        .await
        .map_err(|error| format!("知识库检索线程异常：{error}"))?
}

/// Search indexed document bodies with the local SQLite FTS5 index. This is a
/// separate command from `knowledge_retrieve`: the latter validates a quote
/// against one current article because it feeds an AI understanding check;
/// body search receives an arbitrary query and therefore must not manufacture
/// a fake source quote to satisfy that contract.
#[tauri::command]
pub async fn knowledge_search_text(input: TextSearchRequest) -> Result<TextSearchResponse, String> {
    validate_text_search_request(&input)?;
    tauri::async_runtime::spawn_blocking(move || {
        with_global_db(|db| db.search_text(&input))
    })
    .await
    .map_err(|_| "知识库正文搜索线程异常".to_string())?
}

#[cfg(test)]
mod tests {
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
        assert!(is_legacy_extraction_version(Some("oneomi-knowledge-extraction-v1")));
        assert!(is_legacy_extraction_version(Some("oneomi-knowledge-extraction-v2")));
        assert!(!is_legacy_extraction_version(Some("oneomi-knowledge-extraction-v3")));
        assert!(!is_legacy_extraction_version(Some("test-extractor-v1")));
        assert!(!is_legacy_extraction_version(None));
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

        // 把 mtime 拨回一小时前模拟「静置」。ctime 是刚才 utimes 的时间，
        // 所以还要等它也越过静置窗口，缓存才生效。
        let old = SystemTime::now() - Duration::from_secs(3600);
        File::options().write(true).open(&path).unwrap().set_modified(old).unwrap();
        std::thread::sleep(HASH_CACHE_SETTLE + Duration::from_millis(300));
        assert_eq!(sha256_file(&path).unwrap(), expected);
        let hits_before = FILE_HASH_CACHE_HITS.load(Ordering::Relaxed);
        assert_eq!(sha256_file(&path).unwrap(), expected);
        assert_eq!(sha256_regular_file(&path).unwrap(), expected);
        assert!(
            FILE_HASH_CACHE_HITS.load(Ordering::Relaxed) >= hits_before + 2,
            "静置文件的第二、三次哈希应命中缓存"
        );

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
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase", deny_unknown_fields)]
pub enum LibraryScanStatus {
    #[serde(rename = "idle")]
    Idle { counts: LibraryScanCounts },
    #[serde(rename = "scanning")]
    Scanning { counts: LibraryScanCounts },
    #[serde(rename = "paused")]
    Paused {
        counts: LibraryScanCounts,
        reason: ScanPauseReason,
    },
    #[serde(rename = "ready")]
    Ready { counts: LibraryScanCounts },
    #[serde(rename = "failed")]
    Failed {
        counts: LibraryScanCounts,
        error: String,
        retryable: bool,
    },
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ScanPauseReason {
    #[serde(rename = "user")]
    User,
    #[serde(rename = "limit")]
    Limit,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum LimitReason {
    #[serde(rename = "fileCount")]
    FileCount,
    #[serde(rename = "depth")]
    Depth,
    #[serde(rename = "fileSize")]
    FileSize,
    #[serde(rename = "pageCount")]
    PageCount,
    #[serde(rename = "textSize")]
    TextSize,
    #[serde(rename = "sectionCount")]
    SectionCount,
    #[serde(rename = "chunkCount")]
    ChunkCount,
    #[serde(rename = "unsupportedFormat")]
    UnsupportedFormat,
    #[serde(rename = "extractionFailure")]
    ExtractionFailure,
}

impl LimitReason {
    fn as_str(&self) -> &'static str {
        match self {
            Self::FileCount => "fileCount",
            Self::Depth => "depth",
            Self::FileSize => "fileSize",
            Self::PageCount => "pageCount",
            Self::TextSize => "textSize",
            Self::SectionCount => "sectionCount",
            Self::ChunkCount => "chunkCount",
            Self::UnsupportedFormat => "unsupportedFormat",
            Self::ExtractionFailure => "extractionFailure",
        }
    }
}

fn default_counts() -> LibraryScanCounts {
    LibraryScanCounts {
        discovered_files: 0,
        supported_files: 0,
        processed_files: 0,
        failed_files: 0,
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ScopeLimits {
    pub max_depth: Option<usize>,
    pub max_files: Option<usize>,
    pub max_bytes: Option<u64>,
    pub truncated: bool,
    pub reasons: Vec<LimitReason>,
}

impl Default for ScopeLimits {
    fn default() -> Self {
        Self {
            max_depth: Some(MAX_SCAN_DEPTH),
            max_files: Some(MAX_SCAN_FILES),
            max_bytes: Some(MAX_SCAN_BYTES),
            truncated: false,
            reasons: Vec::new(),
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Library {
    pub contract_version: u32,
    pub id: String,
    pub root: String,
    pub name: String,
    pub exclusions: Vec<String>,
    pub paused: bool,
    pub scan: LibraryScanStatus,
    /// Persisted advisory value. Retrieval boundaries compute a fresh scope
    /// version outside the DB mutex and recheck it before using the packet.
    pub scope_version_hash: String,
    pub limits: ScopeLimits,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub enum DocumentFormat {
    #[serde(rename = "pdf")]
    Pdf,
    #[serde(rename = "markdown")]
    Markdown,
    #[serde(rename = "text")]
    Text,
    #[serde(rename = "unsupported")]
    Unsupported,
}

impl DocumentFormat {
    fn as_str(&self) -> &'static str {
        match self {
            Self::Pdf => "pdf",
            Self::Markdown => "markdown",
            Self::Text => "text",
            Self::Unsupported => "unsupported",
        }
    }

    fn from_str(value: &str) -> Self {
        match value {
            "pdf" => Self::Pdf,
            "markdown" => Self::Markdown,
            "text" => Self::Text,
            _ => Self::Unsupported,
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SourceKind {
    #[serde(rename = "original")]
    Original,
    #[serde(rename = "personalNote")]
    PersonalNote,
    #[serde(rename = "aiGenerated")]
    AiGenerated,
    #[serde(rename = "unlabeled")]
    Unlabeled,
}

impl SourceKind {
    fn as_str(&self) -> &'static str {
        match self {
            Self::Original => "original",
            Self::PersonalNote => "personalNote",
            Self::AiGenerated => "aiGenerated",
            Self::Unlabeled => "unlabeled",
        }
    }

    fn parse(value: &str) -> Result<Self, String> {
        match value {
            "original" => Ok(Self::Original),
            "personalNote" => Ok(Self::PersonalNote),
            "aiGenerated" => Ok(Self::AiGenerated),
            "unlabeled" => Ok(Self::Unlabeled),
            _ => Err(format!("未知 sourceKind：{value}")),
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum EvidenceRole {
    #[serde(rename = "currentClaim")]
    CurrentClaim,
    #[serde(rename = "definition")]
    Definition,
    #[serde(rename = "condition")]
    Condition,
    #[serde(rename = "limitation")]
    Limitation,
    #[serde(rename = "counterexample")]
    Counterexample,
    #[serde(rename = "authorConclusion")]
    AuthorConclusion,
    #[serde(rename = "supplement")]
    Supplement,
}

impl EvidenceRole {
    fn as_str(&self) -> &'static str {
        match self {
            Self::CurrentClaim => "currentClaim",
            Self::Definition => "definition",
            Self::Condition => "condition",
            Self::Limitation => "limitation",
            Self::Counterexample => "counterexample",
            Self::AuthorConclusion => "authorConclusion",
            Self::Supplement => "supplement",
        }
    }

    fn priority(&self) -> usize {
        match self {
            Self::CurrentClaim => 0,
            Self::Definition => 1,
            Self::Condition => 2,
            Self::Limitation => 3,
            Self::Counterexample => 4,
            Self::AuthorConclusion => 5,
            Self::Supplement => 6,
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DocumentLimits {
    pub max_pages: Option<usize>,
    pub max_sections: Option<usize>,
    pub max_chunks: Option<usize>,
    pub max_text_bytes: Option<usize>,
    pub truncated: bool,
    pub reasons: Vec<LimitReason>,
}

impl Default for DocumentLimits {
    fn default() -> Self {
        Self {
            max_pages: None,
            max_sections: None,
            max_chunks: None,
            max_text_bytes: None,
            truncated: false,
            reasons: Vec::new(),
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase", deny_unknown_fields)]
pub enum DocumentStatus {
    #[serde(rename = "pending")]
    Pending,
    #[serde(rename = "extracting")]
    Extracting {
        completed_segments: usize,
        total_segments: Option<usize>,
    },
    #[serde(rename = "ready")]
    Ready,
    #[serde(rename = "partial")]
    Partial {
        reason: LimitReason,
        detail: String,
        retryable: bool,
    },
    #[serde(rename = "failed")]
    Failed { error: String, retryable: bool },
    #[serde(rename = "unsupported")]
    Unsupported { reason: UnsupportedReason },
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum UnsupportedReason {
    Format,
    Encrypted,
    Corrupt,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TextRange {
    pub start: usize,
    pub end: usize,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct QuoteLocator {
    pub start: usize,
    pub end: usize,
    pub quote: String,
    pub prefix: String,
    pub suffix: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PdfRectWire {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ExtractionSegment {
    pub id: String,
    pub page: Option<usize>,
    pub section_id: Option<String>,
    pub text_source: SegmentTextSource,
    pub text: String,
    pub locator: QuoteLocator,
    pub pdf_rects: Vec<PdfRectWire>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SegmentTextSource {
    Text,
    Ocr,
}

impl SegmentTextSource {
    fn as_str(&self) -> &'static str {
        match self {
            Self::Text => "text",
            Self::Ocr => "ocr",
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ExtractionSectionStructure {
    pub id: String,
    pub heading: String,
    pub heading_path: Vec<String>,
    pub page_numbers: Vec<usize>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ExtractionIssue {
    pub kind: ExtractionIssueKind,
    pub page: Option<usize>,
    pub detail: String,
    pub retryable: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ExtractionIssueKind {
    #[serde(rename = "pageFailed")]
    PageFailed,
    #[serde(rename = "ocrUnavailable")]
    OcrUnavailable,
    #[serde(rename = "lowConfidence")]
    LowConfidence,
    #[serde(rename = "layout")]
    Layout,
    #[serde(rename = "truncated")]
    Truncated,
    #[serde(rename = "unsupported")]
    Unsupported,
}

impl ExtractionIssueKind {
    fn reason(&self) -> LimitReason {
        match self {
            Self::PageFailed | Self::OcrUnavailable | Self::LowConfidence | Self::Layout => {
                LimitReason::ExtractionFailure
            }
            Self::Truncated => LimitReason::TextSize,
            Self::Unsupported => LimitReason::UnsupportedFormat,
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ExtractionUpsert {
    pub contract_version: u32,
    pub document_id: String,
    pub document_hash: String,
    pub extraction_version: String,
    pub segments: Vec<ExtractionSegment>,
    pub sections: Vec<ExtractionSectionStructure>,
    pub processed_pages: usize,
    pub total_pages: Option<usize>,
    pub issues: Vec<ExtractionIssue>,
    pub complete: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DocumentSummary {
    pub contract_version: u32,
    pub id: String,
    pub path: String,
    pub name: String,
    pub format: DocumentFormat,
    pub hash: String,
    pub source_kind: SourceKind,
    pub active: bool,
    pub extraction_version: Option<String>,
    pub status: DocumentStatus,
    pub page_count: Option<usize>,
    pub section_count: usize,
    pub chunk_count: usize,
    pub limits: DocumentLimits,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PageExtractionSnapshot {
    pub page: usize,
    pub extraction_version: String,
    pub status: ExtractionStatus,
    pub text_source: ExtractionTextSource,
    pub rendered_text: String,
    pub rendered_text_utf16_length: usize,
    pub segments: Vec<ExtractionSegment>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum ExtractionStatus {
    #[serde(rename = "pending")]
    Pending,
    #[serde(rename = "ready")]
    Ready,
    #[serde(rename = "partial")]
    Partial {
        reason: ExtractionPartialReason,
        detail: String,
    },
    #[serde(rename = "failed")]
    Failed { error: String, retryable: bool },
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ExtractionPartialReason {
    #[serde(rename = "ocrUnavailable")]
    OcrUnavailable,
    #[serde(rename = "lowConfidence")]
    LowConfidence,
    #[serde(rename = "layout")]
    Layout,
    #[serde(rename = "truncated")]
    Truncated,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SectionExtractionSnapshot {
    pub id: String,
    pub heading: String,
    pub heading_path: Vec<String>,
    pub page_numbers: Vec<usize>,
    pub extraction_version: String,
    pub status: ExtractionStatus,
    pub rendered_text: String,
    pub rendered_text_utf16_length: usize,
    pub range: TextRange,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Chunk {
    pub id: String,
    pub document_id: String,
    pub document_hash: String,
    pub extraction_version: String,
    pub section_id: Option<String>,
    pub page: Option<usize>,
    pub text: String,
    pub locator: QuoteLocator,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Document {
    pub contract_version: u32,
    pub id: String,
    pub path: String,
    pub name: String,
    pub format: DocumentFormat,
    pub hash: String,
    pub source_kind: SourceKind,
    pub extraction_version: Option<String>,
    pub status: DocumentStatus,
    pub pages: Vec<PageExtractionSnapshot>,
    pub sections: Vec<SectionExtractionSnapshot>,
    pub chunks: Vec<Chunk>,
    pub limits: DocumentLimits,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LibraryPreviewEntry {
    pub path: String,
    pub relative_path: String,
    pub name: String,
    pub format: DocumentFormat,
    pub size: u64,
    pub included: bool,
    pub reason: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LibraryPreview {
    pub contract_version: u32,
    pub root: String,
    pub name: String,
    pub exclusions: Vec<String>,
    pub entries: Vec<LibraryPreviewEntry>,
    pub limits: ScopeLimits,
    pub scope_version_hash: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReadingSourceWire {
    pub path: String,
    pub quote: String,
    pub start: usize,
    pub end: usize,
    pub prefix: String,
    pub suffix: String,
    pub heading: String,
    pub annotation_id: Option<String>,
    pub pdf: Option<PdfAnchorWire>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PdfAnchorWire {
    pub page: usize,
    pub document_hash: String,
    pub text_source: PdfTextSource,
    pub rects: Vec<PdfRectWire>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PdfTextSource {
    Text,
    Ocr,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SourceVersion {
    pub document_hash: Option<String>,
    pub extraction_version: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RetrievalMode {
    Selection,
    Document,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RetrievalMethod {
    Lexical,
    Semantic,
    Hybrid,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RetrievalBudget {
    pub first_round_input_tokens: usize,
    pub cumulative_input_tokens: usize,
    pub max_app_calls: u8,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RetrievalOptions {
    pub method: RetrievalMethod,
    pub max_candidates: usize,
    pub max_evidence: usize,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RetrievalRequest {
    pub contract_version: u32,
    pub request_id: String,
    pub mode: RetrievalMode,
    #[serde(default)]
    pub focus_section_id: Option<String>,
    pub source: ReadingSourceWire,
    pub source_version: SourceVersion,
    pub understanding: String,
    pub library_ids: Vec<String>,
    pub scope_version_hash: String,
    pub budget: RetrievalBudget,
    pub retrieval: RetrievalOptions,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Evidence {
    pub id: String,
    pub doc_id: String,
    pub doc_hash: String,
    pub extraction_version: String,
    pub file_name: String,
    pub section: Option<String>,
    pub page: Option<usize>,
    pub text: String,
    pub source_kind: SourceKind,
    pub role: EvidenceRole,
    pub path: String,
    pub pdf: Option<PdfAnchorWire>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub aliases: Vec<EvidenceAlias>,
    #[serde(flatten)]
    pub locator: QuoteLocator,
}

/// Dedicated local full-text search does not use the reading-AI
/// `ReadingSource` contract. A body query is a search term, not a quote from
/// a current document, so it must never be passed through the understanding
/// check validator.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TextSearchRequest {
    pub query: String,
    pub library_ids: Vec<String>,
    pub max_results: usize,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum TextSearchStatus {
    Ready,
    NoIndex,
    Stale,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TextSearchStaleDocument {
    pub path: String,
    pub expected_hash: String,
    pub actual_hash: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TextSearchResponse {
    pub query: String,
    pub status: TextSearchStatus,
    pub results: Vec<Evidence>,
    pub indexed_documents: usize,
    pub stale_documents: Vec<TextSearchStaleDocument>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EvidenceAlias {
    pub doc_id: String,
    pub doc_hash: String,
    pub extraction_version: String,
    pub file_name: String,
    pub section: Option<String>,
    pub page: Option<usize>,
    pub text: String,
    pub source_kind: SourceKind,
    pub role: EvidenceRole,
    pub path: String,
    #[serde(flatten)]
    pub locator: QuoteLocator,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CoverageStatus {
    #[serde(rename = "complete")]
    Complete,
    #[serde(rename = "partial")]
    Partial,
    #[serde(rename = "notReady")]
    NotReady,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase", deny_unknown_fields)]
pub enum CoverageGap {
    #[serde(rename = "notExtracted")]
    NotExtracted { document_id: String, detail: String },
    #[serde(rename = "unsupported")]
    Unsupported { document_id: String, detail: String },
    #[serde(rename = "excluded")]
    Excluded { path: String, detail: String },
    #[serde(rename = "budget")]
    Budget { detail: String },
    #[serde(rename = "versionMismatch")]
    VersionMismatch {
        expected: String,
        actual: String,
        detail: String,
    },
    #[serde(rename = "notRetrieved")]
    NotRetrieved { detail: String },
    #[serde(rename = "outsideFocus")]
    OutsideFocus { document_id: String, section_id: String, detail: String },
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ExtractionCoverage {
    pub status: CoverageStatus,
    pub document_count: usize,
    pub page_count: CountPair,
    pub section_count: CountPair,
    pub gaps: Vec<CoverageGap>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CountPair {
    pub ready: usize,
    pub total: Option<usize>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SelectedEvidenceCoverage {
    pub status: CoverageStatus,
    pub evidence_ids: Vec<String>,
    pub roles: Vec<RoleCount>,
    pub gaps: Vec<CoverageGap>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RoleCount {
    pub role: EvidenceRole,
    pub count: usize,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Coverage {
    pub extraction: ExtractionCoverage,
    pub selected_evidence: SelectedEvidenceCoverage,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RetrievalPacket {
    pub contract_version: u32,
    pub request_id: String,
    pub scope_version_hash: String,
    pub evidence: Vec<Evidence>,
    pub coverage: Coverage,
    pub estimated_tokens: usize,
    pub queries: Vec<String>,
    pub gaps: Vec<RetrievalGap>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase", deny_unknown_fields)]
pub enum RetrievalGap {
    #[serde(rename = "noIndex")]
    NoIndex { library_id: String, detail: String },
    #[serde(rename = "noMatch")]
    NoMatch { query: String, detail: String },
    #[serde(rename = "versionMismatch")]
    VersionMismatch {
        expected: String,
        actual: String,
        detail: String,
    },
    #[serde(rename = "budget")]
    Budget { detail: String },
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DbLibraryRow {
    id: String,
    root: String,
    name: String,
    exclusions: Vec<String>,
    paused: bool,
    scan: LibraryScanStatus,
    scope_version_hash: String,
    limits: ScopeLimits,
}

#[derive(Clone, Debug)]
struct DbDocumentRow {
    id: String,
    library_id: String,
    path: String,
    name: String,
    format: DocumentFormat,
    hash: String,
    extraction_version: Option<String>,
    status: DocumentStatus,
    source_kind: SourceKind,
    page_count: Option<usize>,
    section_count: usize,
    chunk_count: usize,
    limits: DocumentLimits,
    active: bool,
    processed_pages: usize,
    total_pages: Option<usize>,
    issues: Vec<ExtractionIssue>,
}

/// 🔴 锁外扫描需要的全部输入。落库前会重新读取库配置复核它是否仍然有效，
/// 防止扫描期间被 `set_library` 改掉的排除项/root 继续生效。
#[derive(Clone, Debug, PartialEq, Eq)]
struct LibraryScanPlan {
    id: String,
    root: String,
    exclusions: Vec<String>,
}

#[derive(Clone, Debug)]
struct ScannedFile {
    path: PathBuf,
    relative_path: String,
    name: String,
    format: DocumentFormat,
    size: u64,
    hash: String,
}

#[derive(Clone, Debug)]
struct ScanResult {
    root: PathBuf,
    files: Vec<ScannedFile>,
    entries: Vec<LibraryPreviewEntry>,
    limits: ScopeLimits,
    discovered_files: usize,
    supported_files: usize,
}

#[derive(Clone, Debug)]
struct ChunkRow {
    id: String,
    document_id: String,
    document_hash: String,
    extraction_version: String,
    section_id: Option<String>,
    page: Option<usize>,
    text: String,
    locator: QuoteLocator,
}

#[derive(Clone, Debug)]
struct RankedChunk {
    chunk: ChunkRow,
    score: f64,
    role: EvidenceRole,
}

#[derive(Clone, Debug)]
struct QuerySpec {
    text: String,
    role: EvidenceRole,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct ScopeFileFingerprint {
    length: u64,
    modified: Option<SystemTime>,
    #[cfg(unix)]
    inode: u64,
    #[cfg(unix)]
    ctime: i64,
    #[cfg(unix)]
    ctime_nsec: i64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum ScopeManifestLine {
    Static(String),
    Disk {
        prefix: String,
        path: String,
        fingerprint: Option<ScopeFileFingerprint>,
    },
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct ScopeManifest {
    lines: Vec<ScopeManifestLine>,
}

#[derive(Clone, Debug)]
struct ScopeVersion {
    manifest: ScopeManifest,
    hash: String,
}

/// SQLite connection wrapper.  Tests can open an explicit temporary database;
/// production commands use `~/.oneomi/knowledge.sqlite3`.
pub struct KnowledgeDb {
    conn: Connection,
}

impl KnowledgeDb {
    pub fn open_default() -> Result<Self, String> {
        let path = paths::data_dir()?.join(DB_FILE);
        Self::open_path(&path)
    }

}

fn global_db() -> Result<&'static Mutex<KnowledgeDb>, String> {
    if let Some(db) = GLOBAL_DB.get() {
        return Ok(db);
    }
    let db = KnowledgeDb::open_default()?;
    let _ = GLOBAL_DB.set(Mutex::new(db));
    GLOBAL_DB
        .get()
        .ok_or_else(|| "初始化知识库连接失败".to_string())
}

fn with_global_db<T>(operation: impl FnOnce(&mut KnowledgeDb) -> Result<T, String>) -> Result<T, String> {
    operation(&mut global_db()?.lock())
}

async fn with_global_db_blocking<T, F>(operation: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce(&mut KnowledgeDb) -> Result<T, String> + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(move || with_global_db(operation))
        .await
        .map_err(|_| "知识库后台任务线程异常".to_string())?
}

fn verified_scope_version(source_path: Option<&str>, library_ids: &[String]) -> Result<ScopeVersion, String> {
    for _ in 0..3 {
        let manifest = with_global_db(|db| db.scope_manifest(library_ids, source_path))?;
        // Hash every file after releasing the global DB mutex.  The manifest
        // contains cheap size/mtime fingerprints so the next short critical
        // section can reject a scan that changed while hashing.
        let hash = hash_scope_manifest(&manifest)?;
        let unchanged = with_global_db(|db| Ok(db.scope_manifest(library_ids, source_path)? == manifest))?;
        if unchanged {
            return Ok(ScopeVersion { manifest, hash });
        }
    }
    Err("知识库范围在计算版本期间持续变化，请稍后重试".into())
}

fn with_verified_scope<T, F>(
    source_path: Option<&str>,
    library_ids: &[String],
    mut operation: F,
) -> Result<T, String>
where
    F: FnMut(&mut KnowledgeDb, &str) -> Result<T, String>,
{
    for _ in 0..3 {
        let version = verified_scope_version(source_path, library_ids)?;
        let result = with_global_db(|db| {
            if db.scope_manifest(library_ids, source_path)? != version.manifest {
                return Ok(None);
            }
            Ok(Some(operation(db, &version.hash)?))
        })?;
        if let Some(value) = result {
            return Ok(value);
        }
    }
    Err("知识库范围在操作期间持续变化，请稍后重试".into())
}

fn json_string<T: Serialize>(value: &T) -> Result<String, String> {
    serde_json::to_string(value).map_err(|e| format!("序列化知识库 JSON 失败：{e}"))
}

fn json_parse<T: for<'de> Deserialize<'de>>(value: &str, label: &str) -> Result<T, String> {
    serde_json::from_str(value).map_err(|e| format!("解析 {label} 失败：{e}"))
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis().min(i64::MAX as u128) as i64)
        .unwrap_or(0)
}

fn bool_i64(value: bool) -> i64 {
    if value { 1 } else { 0 }
}

fn path_string(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

fn sha256_text(text: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(text.as_bytes());
    format!("{:x}", hasher.finalize())
}

/// 文件内容哈希的进程内缓存。
///
/// 目录同步每 30 秒跑一次，检索与校验每次请求还要把范围内的文件再哈希几遍。
/// 文件没变时这些都是重复劳动：这里按「路径 + 元数据指纹」记住上次的结果。
///
/// 🔴 安全语义不变：指纹含大小、mtime、inode、ctime，任何一项变化都重算；
///    ctime 不能从用户态改回去，所以「改内容再把 mtime 改回」也会失效。
///    刚改过的文件（`HASH_CACHE_SETTLE` 以内）不入缓存，避免同一时间戳粒度内
///    两次写入得到相同指纹。哈希前后指纹不一致（读的过程中被改）同样不入缓存。
static FILE_HASH_CACHE: OnceLock<Mutex<HashMap<PathBuf, (ScopeFileFingerprint, String)>>> = OnceLock::new();
const FILE_HASH_CACHE_MAX: usize = 50_000;
const HASH_CACHE_SETTLE: Duration = Duration::from_secs(2);

#[cfg(test)]
static FILE_HASH_CACHE_HITS: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

fn fingerprint_of(metadata: &fs::Metadata) -> ScopeFileFingerprint {
    ScopeFileFingerprint {
        length: metadata.len(),
        modified: metadata.modified().ok(),
        #[cfg(unix)]
        inode: metadata.ino(),
        #[cfg(unix)]
        ctime: metadata.ctime(),
        #[cfg(unix)]
        ctime_nsec: metadata.ctime_nsec(),
    }
}

/// 指纹对应的文件是否已经「静置」足够久，可以放心缓存。
fn fingerprint_is_settled(fingerprint: &ScopeFileFingerprint) -> bool {
    let now = SystemTime::now();
    let Some(modified) = fingerprint.modified else { return false; };
    let modified_settled = now
        .duration_since(modified)
        .map(|age| age >= HASH_CACHE_SETTLE)
        .unwrap_or(false);
    #[cfg(unix)]
    let changed_settled = {
        let now_secs = now.duration_since(UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or(0);
        now_secs - fingerprint.ctime >= HASH_CACHE_SETTLE.as_secs() as i64
    };
    #[cfg(not(unix))]
    let changed_settled = true;
    modified_settled && changed_settled
}

fn cached_file_hash(path: &Path, fingerprint: &ScopeFileFingerprint) -> Option<String> {
    let cache = FILE_HASH_CACHE.get_or_init(|| Mutex::new(HashMap::new())).lock();
    let (cached_fingerprint, hash) = cache.get(path)?;
    if cached_fingerprint != fingerprint {
        return None;
    }
    #[cfg(test)]
    FILE_HASH_CACHE_HITS.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    Some(hash.clone())
}

fn remember_file_hash(path: &Path, before: ScopeFileFingerprint, after: Option<fs::Metadata>, hash: &str) {
    let Some(after) = after else { return; };
    if !after.is_file() || fingerprint_of(&after) != before || !fingerprint_is_settled(&before) {
        return;
    }
    let mut cache = FILE_HASH_CACHE.get_or_init(|| Mutex::new(HashMap::new())).lock();
    if cache.len() >= FILE_HASH_CACHE_MAX {
        cache.clear();
    }
    cache.insert(path.to_path_buf(), (before, hash.to_owned()));
}

/// 文件内容的 SHA-256。元数据指纹没变时返回缓存结果，见 `FILE_HASH_CACHE`。
fn sha256_file(path: &Path) -> Result<String, String> {
    let before = fs::metadata(path).ok().filter(|metadata| metadata.is_file()).map(|metadata| fingerprint_of(&metadata));
    if let Some(hash) = before.as_ref().and_then(|fingerprint| cached_file_hash(path, fingerprint)) {
        return Ok(hash);
    }
    let hash = sha256_file_uncached(path)?;
    if let Some(before) = before {
        remember_file_hash(path, before, fs::metadata(path).ok(), &hash);
    }
    Ok(hash)
}

fn sha256_file_uncached(path: &Path) -> Result<String, String> {
    let mut file = File::open(path).map_err(|e| format!("读取文件以计算 SHA-256 失败：{}：{e}", path.display()))?;
    let mut hasher = Sha256::new();
    let mut buffer = [0u8; 1024 * 1024];
    loop {
        let read = file
            .read(&mut buffer)
            .map_err(|e| format!("读取文件以计算 SHA-256 失败：{}：{e}", path.display()))?;
        if read == 0 { break; }
        hasher.update(&buffer[..read]);
    }
    Ok(format!("{:x}", hasher.finalize()))
}

/// Hash a path only after opening it as a regular file. Search runs while the
/// knowledge DB mutex is held, so a FIFO or symlink must fail immediately
/// rather than blocking the UI thread on a replacement race.
fn sha256_regular_file(path: &Path) -> Result<String, String> {
    // symlink_metadata 不跟随符号链接：只有路径本身是普通文件时才查缓存，
    // FIFO 与符号链接照旧走下面的 O_NOFOLLOW 打开并在那里被拒绝。
    let before = fs::symlink_metadata(path).ok().filter(|metadata| metadata.is_file()).map(|metadata| fingerprint_of(&metadata));
    if let Some(hash) = before.as_ref().and_then(|fingerprint| cached_file_hash(path, fingerprint)) {
        return Ok(hash);
    }
    let hash = sha256_regular_file_uncached(path)?;
    if let Some(before) = before {
        remember_file_hash(path, before, fs::symlink_metadata(path).ok(), &hash);
    }
    Ok(hash)
}

fn sha256_regular_file_uncached(path: &Path) -> Result<String, String> {
    #[cfg(unix)]
    let file = {
        use std::os::unix::fs::OpenOptionsExt;
        std::fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(path)
            .map_err(|error| format!("打开普通文件失败：{}：{error}", path.display()))?
    };
    #[cfg(not(unix))]
    let file = File::open(path).map_err(|error| format!("打开普通文件失败：{}：{error}", path.display()))?;
    if !file
        .metadata()
        .map_err(|error| format!("读取普通文件元信息失败：{}：{error}", path.display()))?
        .is_file()
    {
        return Err(format!("路径不是普通文件：{}", path.display()));
    }
    let mut file = file;
    let mut hasher = Sha256::new();
    let mut buffer = [0u8; 1024 * 1024];
    loop {
        let read = file
            .read(&mut buffer)
            .map_err(|error| format!("读取普通文件失败：{}：{error}", path.display()))?;
        if read == 0 { break; }
        hasher.update(&buffer[..read]);
    }
    Ok(format!("{:x}", hasher.finalize()))
}

fn scope_file_fingerprint(path: &Path) -> Option<ScopeFileFingerprint> {
    let metadata = fs::metadata(path).ok()?;
    if !metadata.is_file() {
        return None;
    }
    Some(fingerprint_of(&metadata))
}

fn scope_disk_state(path: &Path) -> String {
    if path.is_file() {
        sha256_file(path).unwrap_or_else(|_| "hash-error".into())
    } else {
        "missing".into()
    }
}

fn hash_scope_manifest(manifest: &ScopeManifest) -> Result<String, String> {
    let mut lines = Vec::with_capacity(manifest.lines.len());
    for line in &manifest.lines {
        match line {
            ScopeManifestLine::Static(value) => lines.push(value.clone()),
            ScopeManifestLine::Disk { prefix, path, .. } => {
                let state = scope_disk_state(Path::new(path));
                if prefix.starts_with("source\t") && state == "hash-error" {
                    return Err(format!("读取文件以计算 scope SHA-256 失败：{path}"));
                }
                lines.push(format!("{prefix}{state}"));
            }
        }
    }
    Ok(sha256_text(&lines.join("\n")))
}

fn stable_id(prefix: &str, parts: &[&str]) -> String {
    let joined = parts.join("\u{1f}");
    format!("{prefix}_{}", sha256_text(&joined)[..32].to_owned())
}

fn validate_text(value: &str, label: &str, max_chars: usize) -> Result<(), String> {
    if value.trim().is_empty() {
        return Err(format!("{label} 不能为空"));
    }
    if value.chars().count() > max_chars {
        return Err(format!("{label} 超过 {max_chars} 字符上限"));
    }
    if value.chars().any(|character| character == '\0') {
        return Err(format!("{label} 不能包含 NUL 字符"));
    }
    Ok(())
}

fn validate_text_search_request(request: &TextSearchRequest) -> Result<(), String> {
    validate_text(&request.query, "正文搜索词", 2_000)?;
    if request.library_ids.is_empty() {
        return Err("正文搜索至少需要一个知识库".into());
    }
    if request.library_ids.len() > 64 {
        return Err("正文搜索知识库不能超过 64 个".into());
    }
    for id in &request.library_ids {
        validate_id(id, "library id", MAX_DOCUMENT_ID)?;
    }
    if request.max_results > 50 {
        return Err("正文搜索结果不能超过 50 条".into());
    }
    Ok(())
}

fn validate_id(value: &str, label: &str, max_chars: usize) -> Result<(), String> {
    validate_text(value, label, max_chars)?;
    if !value
        .bytes()
        .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-' | b'.'))
    {
        return Err(format!("{label} 只能含 ASCII 字母、数字、点、下划线或连字符"));
    }
    Ok(())
}

fn validate_hash(value: &str, label: &str) -> Result<(), String> {
    if value.len() != MAX_HASH || !value.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err(format!("{label} 必须是 64 位十六进制 SHA-256"));
    }
    Ok(())
}

fn validate_library_name(name: &str) -> Result<(), String> {
    validate_text(name, "知识库名称", MAX_LIBRARY_NAME)
}

fn validate_path_input(path: &str, label: &str) -> Result<(), String> {
    validate_text(path, label, MAX_PATH)?;
    if !Path::new(path).is_absolute() {
        return Err(format!("{label} 必须是绝对路径"));
    }
    Ok(())
}

fn canonical_root(path: &str) -> Result<PathBuf, String> {
    validate_path_input(path, "library root")?;
    let root = PathBuf::from(path)
        .canonicalize()
        .map_err(|e| format!("知识库根目录不可访问：{path}：{e}"))?;
    let metadata = fs::metadata(&root).map_err(|e| format!("读取知识库根目录失败：{e}"))?;
    if !metadata.is_dir() {
        return Err("知识库根路径不是目录".into());
    }
    Ok(root)
}

fn canonical_file(path: &str) -> Result<PathBuf, String> {
    validate_path_input(path, "file path")?;
    let candidate = PathBuf::from(path);
    let link_meta = fs::symlink_metadata(&candidate).map_err(|e| format!("读取文件元信息失败：{path}：{e}"))?;
    if link_meta.file_type().is_symlink() {
        return Err("知识库不跟随符号链接文件".into());
    }
    let canonical = candidate
        .canonicalize()
        .map_err(|e| format!("文件不可访问：{path}：{e}"))?;
    if !fs::metadata(&canonical).map_err(|e| format!("读取文件元信息失败：{e}"))?.is_file() {
        return Err("路径不是普通文件".into());
    }
    Ok(canonical)
}

fn validate_exclusions(exclusions: &[String]) -> Result<(), String> {
    if exclusions.len() > MAX_LIBRARY_EXCLUSIONS {
        return Err(format!("排除项不能超过 {MAX_LIBRARY_EXCLUSIONS} 个"));
    }
    let mut seen = HashSet::new();
    for exclusion in exclusions {
        validate_text(exclusion, "排除项", 512)?;
        if Path::new(exclusion).is_absolute()
            || exclusion.contains('\\')
            || exclusion.split('/').any(|part| part == "..")
        {
            return Err(format!("排除项必须是根目录内的相对路径：{exclusion}"));
        }
        let normalized = exclusion.trim_matches('/').to_owned();
        if normalized.is_empty() || !seen.insert(normalized) {
            return Err("排除项不能为空或重复".into());
        }
    }
    Ok(())
}

fn normalize_relative(path: &Path) -> Result<String, String> {
    let mut parts = Vec::new();
    for component in path.components() {
        let part = component
            .as_os_str()
            .to_str()
            .ok_or_else(|| "文件名包含无法编码的字符".to_string())?;
        if part.is_empty() || part == "." { continue; }
        if part == ".." { return Err("相对路径出现越界组件".into()); }
        parts.push(part.to_owned());
    }
    if parts.is_empty() { return Err("相对路径不能为空".into()); }
    Ok(parts.join("/"))
}

/// 排除项在匹配前先规范化：统一 `\` 为 `/`、去掉开头的 `./` 与重复分隔符、
/// 去掉尾部 `/`，并按本文件既有约定（文档路径排序使用 `COLLATE NOCASE`）
/// 做大小写无关比较。否则 `./Archive`、`archive//` 这类写法会静默失效，
/// 被排除的文件仍被纳入索引并提取。
fn normalize_exclusion_pattern(raw: &str) -> String {
    raw.replace('\\', "/")
        .split('/')
        .filter(|part| !part.is_empty() && *part != ".")
        .collect::<Vec<_>>()
        .join("/")
        .to_lowercase()
}

fn is_excluded(relative: &str, exclusions: &[String]) -> bool {
    let target = relative.to_lowercase();
    exclusions.iter().any(|raw| {
        let pattern = normalize_exclusion_pattern(raw);
        if pattern.is_empty() { return false; }
        if let Some(prefix) = pattern.strip_suffix("/**") {
            let prefix = prefix.trim_end_matches('/');
            return target == prefix || target.starts_with(&format!("{prefix}/"));
        }
        if pattern.contains('*') {
            return wildcard_match(&pattern, &target);
        }
        target == pattern || target.starts_with(&format!("{pattern}/"))
    })
}

fn wildcard_match(pattern: &str, value: &str) -> bool {
    let pattern: Vec<char> = pattern.chars().collect();
    let value: Vec<char> = value.chars().collect();
    let mut dp = vec![vec![false; value.len() + 1]; pattern.len() + 1];
    dp[0][0] = true;
    for index in 1..=pattern.len() {
        if pattern[index - 1] == '*' {
            dp[index][0] = dp[index - 1][0];
        }
    }
    for i in 1..=pattern.len() {
        for j in 1..=value.len() {
            dp[i][j] = if pattern[i - 1] == '*' {
                dp[i - 1][j] || dp[i][j - 1]
            } else {
                dp[i - 1][j - 1] && pattern[i - 1] == value[j - 1]
            };
        }
    }
    dp[pattern.len()][value.len()]
}

fn format_for_path(path: &Path) -> DocumentFormat {
    match path
        .extension()
        .and_then(|extension| extension.to_str())
        .unwrap_or("")
        .to_ascii_lowercase()
        .as_str()
    {
        "pdf" => DocumentFormat::Pdf,
        "md" | "markdown" => DocumentFormat::Markdown,
        "txt" | "text" => DocumentFormat::Text,
        _ => DocumentFormat::Unsupported,
    }
}

fn scan_root(root: &str, exclusions: &[String]) -> Result<ScanResult, String> {
    let root = canonical_root(root)?;
    let mut files = Vec::new();
    let mut entries = Vec::new();
    let mut limits = ScopeLimits::default();
    let mut stack = vec![(root.clone(), 0usize)];
    let mut discovered_files = 0usize;
    let mut supported_files = 0usize;
    let mut scanned_entries = 0usize;
    let mut total_bytes = 0u64;
    while let Some((directory, depth)) = stack.pop() {
        // 🔴 单个目录读不出来只跳过该目录并记录原因，不能用 `?` 中止整库扫描：
        // 否则一个无权限的子目录会让预览、添加与同步整体失败。
        let remaining_entries = MAX_SCAN_ENTRIES.saturating_sub(scanned_entries);
        let mut children = match fs::read_dir(&directory) {
            Ok(iterator) => {
                let mut children = iterator
                    .flatten()
                    .take(remaining_entries.saturating_add(1))
                    .collect::<Vec<_>>();
                if children.len() > remaining_entries {
                    children.truncate(remaining_entries);
                    limits.truncated = true;
                    push_reason(&mut limits.reasons, LimitReason::FileCount);
                    stack.clear();
                }
                children
            }
            Err(error) => {
                // 根目录读不出来 = 本次扫描没有可信的“已见文件”集合。
                // 继续往下走会把整个库都判成已删除（stale），所以必须失败。
                if directory == root {
                    return Err(format!("知识库根目录不可读：{error}"));
                }
                // 子目录不可读同样是**不完整扫描**；同步时不能据此下线文档。
                limits.truncated = true;
                push_reason(&mut limits.reasons, LimitReason::ExtractionFailure);
                let relative_path = directory
                    .strip_prefix(&root)
                    .ok()
                    .and_then(|value| normalize_relative(value).ok())
                    .unwrap_or_default();
                entries.push(LibraryPreviewEntry {
                    path: path_string(&directory),
                    relative_path,
                    name: directory
                        .file_name()
                        .map(|name| name.to_string_lossy().into_owned())
                        .unwrap_or_else(|| "知识库".into()),
                    format: DocumentFormat::Unsupported,
                    size: 0,
                    included: false,
                    reason: Some(format!("目录不可读，已跳过：{error}")),
                });
                continue;
            }
        };
        children.sort_by_key(|entry| entry.file_name());
        for entry in children {
            if scanned_entries >= MAX_SCAN_ENTRIES {
                limits.truncated = true;
                push_reason(&mut limits.reasons, LimitReason::FileCount);
                stack.clear();
                break;
            }
            scanned_entries += 1;
            let path = entry.path();
            let relative_path = match path.strip_prefix(&root).ok().and_then(|value| normalize_relative(value).ok()) {
                Some(value) => value,
                None => continue,
            };
            let name = entry.file_name().to_string_lossy().into_owned();
            let metadata = match fs::symlink_metadata(&path) {
                Ok(value) => value,
                Err(_) => continue,
            };
            let skipped = |reason: &str, format: DocumentFormat| LibraryPreviewEntry {
                path: path_string(&path),
                relative_path: relative_path.clone(),
                name: name.clone(),
                format,
                size: metadata.len(),
                included: false,
                reason: Some(reason.to_owned()),
            };
            if metadata.file_type().is_symlink() {
                entries.push(skipped(
                    "symlink 被排除，避免越出知识库根目录",
                    format_for_path(&path),
                ));
                continue;
            }
            if is_excluded(&relative_path, exclusions) {
                entries.push(skipped(
                    "用户排除项",
                    if metadata.is_file() { format_for_path(&path) } else { DocumentFormat::Unsupported },
                ));
                continue;
            }
            if metadata.is_dir() {
                if depth >= MAX_SCAN_DEPTH {
                    limits.truncated = true;
                    push_reason(&mut limits.reasons, LimitReason::Depth);
                } else {
                    stack.push((path, depth + 1));
                }
                continue;
            }
            if !metadata.is_file() { continue; }
            let format = format_for_path(&path);
            let supported = !matches!(format, DocumentFormat::Unsupported);
            // 🔴 只有受支持格式才计入扫描预算。视频、压缩包等不支持的格式
            // 既不哈希也不计费，否则靠后的可支持文档会被挤成超限而不入库。
            if supported {
                if discovered_files >= MAX_SCAN_FILES {
                    limits.truncated = true;
                    push_reason(&mut limits.reasons, LimitReason::FileCount);
                    entries.push(skipped("超过文件数限制", format.clone()));
                    continue;
                }
                if total_bytes.saturating_add(metadata.len()) > MAX_SCAN_BYTES {
                    limits.truncated = true;
                    push_reason(&mut limits.reasons, LimitReason::FileSize);
                    entries.push(skipped("超过扫描字节数限制", format.clone()));
                    continue;
                }
                discovered_files += 1;
                total_bytes = total_bytes.saturating_add(metadata.len());
            }
            // 🔴 登记前再次 canonicalize 并复核仍在库内，关闭「扫描途中文件被
            // 替换成指向库外的符号链接」的时间窗口（含父目录本身是 symlink）。
            let canonical = match fs::canonicalize(&path) {
                Ok(canonical) if paths::is_within(&root, &canonical) => canonical,
                _ => {
                    entries.push(skipped("登记前复核发现文件已越出知识库根目录，已跳过", format.clone()));
                    continue;
                }
            };
            let hash = if supported {
                match sha256_file(&canonical) {
                    Ok(hash) => hash,
                    // 单个文件读不出来只跳过它并记录原因，不能中止整库扫描。
                    Err(error) => {
                        entries.push(skipped(&format!("文件不可读，已跳过：{error}"), format.clone()));
                        continue;
                    }
                }
            } else {
                // 不支持的格式没有可提取内容，用空 hash 表示「未计算内容摘要」。
                String::new()
            };
            if supported { supported_files += 1; }
            entries.push(LibraryPreviewEntry {
                path: path_string(&canonical),
                relative_path: relative_path.clone(),
                name: name.clone(),
                format: format.clone(),
                size: metadata.len(),
                included: true,
                reason: if supported { None } else { Some("格式暂不支持全文提取".into()) },
            });
            files.push(ScannedFile {
                path: canonical,
                relative_path,
                name,
                format,
                size: metadata.len(),
                hash,
            });
        }
    }
    entries.sort_by(|left, right| left.relative_path.cmp(&right.relative_path));
    if entries.len() > MAX_PREVIEW_ENTRIES {
        entries.truncate(MAX_PREVIEW_ENTRIES);
        limits.truncated = true;
        push_reason(&mut limits.reasons, LimitReason::FileCount);
    }
    Ok(ScanResult {
        root,
        files,
        entries,
        limits,
        discovered_files: discovered_files.min(MAX_SCAN_FILES),
        supported_files,
    })
}

/// 库预览不读取 SQLite，目录遍历与逐文件哈希完全在全局 DB 锁之外执行。
fn preview_library(root: &str, exclusions: Vec<String>) -> Result<LibraryPreview, String> {
    validate_exclusions(&exclusions)?;
    let scan = scan_root(root, &exclusions)?;
    let name = Path::new(&scan.root)
        .file_name()
        .and_then(|value| value.to_str())
        .filter(|value| !value.is_empty())
        .unwrap_or("知识库")
        .to_owned();
    let scope_version_hash = preview_scope_hash(&scan);
    Ok(LibraryPreview {
        contract_version: KNOWLEDGE_CONTRACT_VERSION,
        root: path_string(&scan.root),
        name,
        exclusions,
        entries: scan.entries,
        limits: scan.limits,
        scope_version_hash,
    })
}

fn preview_scope_hash(scan: &ScanResult) -> String {
    let mut lines = vec![path_string(&scan.root)];
    for entry in &scan.entries {
        lines.push(format!("{}\t{}\t{}\t{}", entry.relative_path, entry.size, entry.included, entry.format.as_str()));
    }
    sha256_text(&lines.join("\n"))
}

fn push_reason(reasons: &mut Vec<LimitReason>, reason: LimitReason) {
    if !reasons.iter().any(|existing| existing.as_str() == reason.as_str()) {
        reasons.push(reason);
    }
}

fn scanned_file_for_path(path: &Path, root: &str) -> Result<ScannedFile, String> {
    let canonical = canonical_file(&path_string(path))?;
    let root = canonical_root(root)?;
    if !paths::is_within(&root, &canonical) {
        return Err("文件越出知识库根目录".into());
    }
    let relative_path = normalize_relative(canonical.strip_prefix(&root).map_err(|_| "无法计算相对路径".to_string())?)?;
    let metadata = fs::metadata(&canonical).map_err(|e| format!("读取文件元信息失败：{e}"))?;
    Ok(ScannedFile {
        path: canonical.clone(),
        relative_path,
        name: canonical.file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_else(|| "未命名".into()),
        format: format_for_path(&canonical),
        size: metadata.len(),
        hash: sha256_file(&canonical)?,
    })
}

fn scanned_file_for_explicit_path(path: &Path) -> Result<ScannedFile, String> {
    let canonical = canonical_file(&path_string(path))?;
    let metadata = fs::metadata(&canonical).map_err(|error| format!("读取文件元信息失败：{error}"))?;
    Ok(ScannedFile {
        path: canonical.clone(),
        relative_path: canonical
            .file_name()
            .map(|name| name.to_string_lossy().into_owned())
            .unwrap_or_else(|| "current".into()),
        name: canonical
            .file_name()
            .map(|name| name.to_string_lossy().into_owned())
            .unwrap_or_else(|| "未命名".into()),
        format: format_for_path(&canonical),
        size: metadata.len(),
        hash: sha256_file(&canonical)?,
    })
}

fn decode_library_row(row: &Row<'_>) -> rusqlite::Result<DbLibraryRow> {
    let id = row.get::<_, String>(0)?;
    let root = row.get::<_, String>(1)?;
    let name = row.get::<_, String>(2)?;
    let exclusions = json_parse(&row.get::<_, String>(3)?, "library exclusions")
        .map_err(|error| rusqlite::Error::FromSqlConversionFailure(3, rusqlite::types::Type::Text, Box::new(StringError(error))))?;
    let paused = row.get::<_, i64>(4)? != 0;
    let scan = json_parse(&row.get::<_, String>(5)?, "library scan")
        .map_err(|error| rusqlite::Error::FromSqlConversionFailure(5, rusqlite::types::Type::Text, Box::new(StringError(error))))?;
    let scope_version_hash = row.get::<_, String>(6)?;
    let limits = json_parse(&row.get::<_, String>(7)?, "library limits")
        .map_err(|error| rusqlite::Error::FromSqlConversionFailure(7, rusqlite::types::Type::Text, Box::new(StringError(error))))?;
    Ok(DbLibraryRow {
        id,
        root,
        name,
        exclusions,
        paused,
        scan,
        scope_version_hash,
        limits,
    })
}

fn decode_document_row(row: &Row<'_>) -> rusqlite::Result<DbDocumentRow> {
    let status_json = row.get::<_, String>(7)?;
    let limits_json = row.get::<_, String>(12)?;
    let issues_json = row.get::<_, String>(16)?;
    let status = json_parse(&status_json, "document status")
        .map_err(|error| rusqlite::Error::FromSqlConversionFailure(7, rusqlite::types::Type::Text, Box::new(StringError(error))))?;
    let source_kind = SourceKind::parse(&row.get::<_, String>(8)?)
        .map_err(|error| rusqlite::Error::FromSqlConversionFailure(8, rusqlite::types::Type::Text, Box::new(StringError(error))))?;
    let limits = json_parse(&limits_json, "document limits")
        .map_err(|error| rusqlite::Error::FromSqlConversionFailure(12, rusqlite::types::Type::Text, Box::new(StringError(error))))?;
    let issues = json_parse(&issues_json, "document issues")
        .map_err(|error| rusqlite::Error::FromSqlConversionFailure(16, rusqlite::types::Type::Text, Box::new(StringError(error))))?;
    Ok(DbDocumentRow {
        id: row.get(0)?,
        library_id: row.get(1)?,
        path: row.get(2)?,
        name: row.get(3)?,
        format: DocumentFormat::from_str(&row.get::<_, String>(4)?),
        hash: row.get(5)?,
        extraction_version: row.get(6)?,
        status,
        source_kind,
        page_count: row.get::<_, Option<i64>>(9)?.map(|value| value as usize),
        section_count: row.get::<_, i64>(10)?.max(0) as usize,
        chunk_count: row.get::<_, i64>(11)?.max(0) as usize,
        limits,
        active: row.get::<_, i64>(13)? != 0,
        processed_pages: row.get::<_, i64>(14)?.max(0) as usize,
        total_pages: row.get::<_, Option<i64>>(15)?.map(|value| value as usize),
        issues,
    })
}

#[derive(Debug)]
struct StringError(String);

impl std::fmt::Display for StringError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(&self.0)
    }
}

impl std::error::Error for StringError {}

fn document_summary(row: &DbDocumentRow) -> DocumentSummary {
    DocumentSummary {
        contract_version: KNOWLEDGE_CONTRACT_VERSION,
        id: row.id.clone(),
        path: row.path.clone(),
        name: row.name.clone(),
        format: row.format.clone(),
        hash: row.hash.clone(),
            source_kind: row.source_kind.clone(),
        active: row.active,
        extraction_version: row.extraction_version.clone(),
        status: row.status.clone(),
        page_count: row.page_count,
        section_count: row.section_count,
        chunk_count: row.chunk_count,
        limits: row.limits.clone(),
    }
}

fn library_root(conn: &Connection, library_id: &str) -> Result<String, String> {
    conn.query_row("SELECT root FROM libraries WHERE id = ?1", params![library_id], |row| row.get(0))
        .map_err(|e| format!("读取知识库根目录失败：{e}"))
}

/// 🔴 `mark_document_stale*` 只清 `active` 与 `chunks_fts`，segments/sections/
/// chunks 都还在。同 hash 的文档重新出现时必须一并恢复状态与词法索引，
/// 否则它永久失去词法检索、状态一直显示过期。
fn restore_stale_document_tx(
    transaction: &Transaction<'_>,
    document_id: &str,
    extraction_version: Option<&str>,
) -> Result<bool, String> {
    let status_json: String = transaction
        .query_row("SELECT status_json FROM documents WHERE id = ?1", params![document_id], |row| row.get(0))
        .map_err(|e| format!("读取文档状态失败：{e}"))?;
    let stale = serde_json::from_str::<DocumentStatus>(&status_json).is_ok_and(|status| {
        matches!(&status, DocumentStatus::Partial { detail, .. } if detail.starts_with("stale:"))
    });
    if !stale {
        return Ok(false);
    }
    let limits_json: String = transaction
        .query_row("SELECT limits_json FROM documents WHERE id = ?1", params![document_id], |row| row.get(0))
        .map_err(|e| format!("读取文档限制失败：{e}"))?;
    let status = if extraction_version.is_some() {
        DocumentStatus::Ready
    } else {
        DocumentStatus::Pending
    };
    transaction
        .execute(
            "UPDATE documents SET status_json = ?2, limits_json = ?3, issues_json = '[]' WHERE id = ?1",
            params![document_id, json_string(&status)?, limits_json],
        )
        .map_err(|e| format!("恢复文档状态失败：{e}"))?;
    transaction
        .execute("DELETE FROM chunks_fts WHERE document_id = ?1", params![document_id])
        .map_err(|e| format!("清理历史关键词索引失败：{e}"))?;
    let rows: Vec<(String, String, String, String)> = {
        let mut statement = transaction
            .prepare("SELECT document_hash, extraction_version, id, text FROM chunks WHERE document_id = ?1")
            .map_err(|e| format!("准备重建关键词索引失败：{e}"))?;
        let mapped = statement
            .query_map(params![document_id], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                ))
            })
            .map_err(|e| format!("读取重建关键词索引分块失败：{e}"))?;
        let collected = mapped
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("读取重建关键词索引分块失败：{e}"))?;
        collected
    };
    for (document_hash, version, chunk_id, text) in rows {
        transaction
            .execute(
                "INSERT INTO chunks_fts
                 (chunk_key, document_id, document_hash, extraction_version, tokens)
                 VALUES (?1, ?2, ?3, ?4, ?5)",
                params![chunk_id, document_id, document_hash, version, fts_tokens(&text)],
            )
            .map_err(|e| format!("重建关键词索引失败：{e}"))?;
    }
    Ok(true)
}

fn is_legacy_extraction_version(version: Option<&str>) -> bool {
    matches!(
        version,
        Some("oneomi-knowledge-extraction-v1") | Some("oneomi-knowledge-extraction-v2")
    )
}

/// The v3 text-space contract changed Markdown sanitization and therefore
/// cannot reuse v1/v2 offsets or chunks.  Invalidate only the known production
/// versions; test fixtures and arbitrary caller-provided extraction labels stay
/// valid until their own source version changes.
fn invalidate_legacy_extraction_tx(
    transaction: &Transaction<'_>,
    document_id: &str,
    extraction_version: Option<&str>,
) -> Result<(), String> {
    if !is_legacy_extraction_version(extraction_version) {
        return Ok(());
    }
    transaction
        .execute("DELETE FROM segments WHERE document_id = ?1", params![document_id])
        .map_err(|e| format!("清理旧文档片段失败：{e}"))?;
    transaction
        .execute("DELETE FROM sections WHERE document_id = ?1", params![document_id])
        .map_err(|e| format!("清理旧文档节失败：{e}"))?;
    transaction
        .execute("DELETE FROM chunks WHERE document_id = ?1", params![document_id])
        .map_err(|e| format!("清理旧检索分块失败：{e}"))?;
    transaction
        .execute("DELETE FROM chunks_fts WHERE document_id = ?1", params![document_id])
        .map_err(|e| format!("清理旧关键词索引失败：{e}"))?;
    transaction
        .execute("DELETE FROM chunk_vectors WHERE document_id = ?1", params![document_id])
        .map_err(|e| format!("清理旧向量失败：{e}"))?;
    transaction
        .execute("DELETE FROM page_meta WHERE document_id = ?1", params![document_id])
        .map_err(|e| format!("清理旧页面快照失败：{e}"))?;
    transaction
        .execute(
            "UPDATE documents SET extraction_version = NULL, status_json = ?2,
             limits_json = ?3, page_count = NULL, section_count = 0, chunk_count = 0,
             processed_pages = 0, total_pages = NULL, issues_json = '[]' WHERE id = ?1",
            params![document_id, json_string(&DocumentStatus::Pending)?, json_string(&DocumentLimits::default())?],
        )
        .map_err(|e| format!("标记旧提取版本待重建失败：{e}"))?;
    Ok(())
}

fn ensure_document_row_tx(
    transaction: &Transaction<'_>,
    library_id: &str,
    document_id: &str,
    file: &ScannedFile,
) -> Result<(), String> {
    let path = path_string(&file.path);
    let existing = transaction
        .query_row(
            "SELECT hash, extraction_version, status_json, limits_json, source_kind, active
             FROM documents WHERE id = ?1",
            params![document_id],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, Option<String>>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, String>(4)?,
                    row.get::<_, i64>(5)?,
                ))
            },
        )
        .optional()
        .map_err(|e| format!("读取当前文档版本失败：{e}"))?;
    let format = file.format.as_str();
    if let Some((old_hash, old_version, _old_status_json, _old_limits_json, source_kind, _active)) = existing {
        if old_hash == file.hash {
            transaction
                .execute(
                    "UPDATE documents SET path = ?2, name = ?3, format = ?4, active = 1,
                        size_bytes = ?5, mtime_ns = ?6 WHERE id = ?1",
                    params![
                        document_id,
                        path,
                        file.name,
                        format,
                        file.size as i64,
                        file_mtime_ns(&file.path),
                    ],
                )
                .map_err(|e| format!("刷新文档元信息失败：{e}"))?;
            if is_legacy_extraction_version(old_version.as_deref()) {
                invalidate_legacy_extraction_tx(transaction, document_id, old_version.as_deref())?;
            } else {
                restore_stale_document_tx(transaction, document_id, old_version.as_deref())?;
            }
            return Ok(());
        }
        transaction
            .execute("DELETE FROM segments WHERE document_id = ?1", params![document_id])
            .map_err(|e| format!("清理旧文档片段失败：{e}"))?;
        transaction
            .execute("DELETE FROM sections WHERE document_id = ?1", params![document_id])
            .map_err(|e| format!("清理旧文档节失败：{e}"))?;
        transaction
            .execute("DELETE FROM chunks WHERE document_id = ?1", params![document_id])
            .map_err(|e| format!("清理旧检索分块失败：{e}"))?;
        transaction
            .execute("DELETE FROM chunks_fts WHERE document_id = ?1", params![document_id])
            .map_err(|e| format!("清理旧关键词索引失败：{e}"))?;
        // 旧版本向量同样属于被归档的快照，不清理会随每次改版永久残留。
        transaction
            .execute("DELETE FROM chunk_vectors WHERE document_id = ?1", params![document_id])
            .map_err(|e| format!("清理旧向量失败：{e}"))?;
        transaction
            .execute("DELETE FROM page_meta WHERE document_id = ?1", params![document_id])
            .map_err(|e| format!("清理旧页面快照失败：{e}"))?;
        let status = if matches!(file.format, DocumentFormat::Unsupported) {
            DocumentStatus::Unsupported { reason: UnsupportedReason::Format }
        } else {
            DocumentStatus::Pending
        };
        let limits = DocumentLimits::default();
        transaction
            .execute(
                "UPDATE documents SET library_id = ?2, path = ?3, name = ?4, format = ?5, hash = ?6,
                    extraction_version = NULL, status_json = ?7, source_kind = ?8,
                    page_count = NULL, section_count = 0, chunk_count = 0, limits_json = ?9,
                    active = 1, processed_pages = 0, total_pages = NULL, issues_json = '[]',
                    size_bytes = ?10, mtime_ns = ?11 WHERE id = ?1",
                params![
                    document_id,
                    library_id,
                    path,
                    file.name,
                    format,
                    file.hash,
                    json_string(&status)?,
                    source_kind,
                    json_string(&limits)?,
                    file.size as i64,
                    file_mtime_ns(&file.path),
                ],
            )
            .map_err(|e| format!("更新文档版本失败：{e}"))?;
    } else {
        let status = if matches!(file.format, DocumentFormat::Unsupported) {
            DocumentStatus::Unsupported { reason: UnsupportedReason::Format }
        } else {
            DocumentStatus::Pending
        };
        let limits = DocumentLimits::default();
        transaction
            .execute(
                "INSERT INTO documents
                 (id, library_id, path, name, format, hash, extraction_version, status_json,
                  source_kind, page_count, section_count, chunk_count, limits_json, active,
                  processed_pages, total_pages, issues_json, size_bytes, mtime_ns)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, NULL, ?7, 'unlabeled', NULL, 0, 0, ?8, 1, 0, NULL, '[]', ?9, ?10)",
                params![
                    document_id,
                    library_id,
                    path,
                    file.name,
                    format,
                    file.hash,
                    json_string(&status)?,
                    json_string(&limits)?,
                    file.size as i64,
                    file_mtime_ns(&file.path),
                ],
            )
            .map_err(|e| format!("新增文档失败：{e}"))?;
    }
    Ok(())
}

fn mark_document_stale_tx(transaction: &Transaction<'_>, document_id: &str) -> Result<(), String> {
    let old_status = DocumentStatus::Partial {
        reason: LimitReason::ExtractionFailure,
        detail: "stale: 源文件已从知识库范围移除，历史快照仅供历史引用，不参与新的检索".into(),
        retryable: false,
    };
    transaction
        .execute(
            "UPDATE documents SET active = 0, status_json = ?2 WHERE id = ?1",
            params![document_id, json_string(&old_status)?],
        )
        .map_err(|e| format!("标记历史文档快照失败：{e}"))?;
    transaction
        .execute("DELETE FROM chunks_fts WHERE document_id = ?1", params![document_id])
        .map_err(|e| format!("清理历史关键词索引失败：{e}"))?;
    Ok(())
}

fn mark_document_stale(conn: &Connection, document_id: &str, detail: &str) -> Result<(), String> {
    let status = DocumentStatus::Partial {
        reason: LimitReason::ExtractionFailure,
        detail: format!("stale: {detail}"),
        retryable: false,
    };
    conn.execute(
        "UPDATE documents SET active = 0, status_json = ?2 WHERE id = ?1",
        params![document_id, json_string(&status)?],
    )
    .map_err(|e| format!("标记文档失效失败：{e}"))?;
    Ok(())
}

fn file_mtime_ns(path: &Path) -> i64 {
    fs::metadata(path)
        .ok()
        .and_then(|metadata| metadata.modified().ok())
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|duration| duration.as_nanos().min(i64::MAX as u128) as i64)
        .unwrap_or(0)
}

fn load_segment_rows(
    conn: &Connection,
    document_id: &str,
    document_hash: &str,
    extraction_version: &str,
) -> Result<Vec<ExtractionSegment>, String> {
    let mut statement = conn
        .prepare(
            "SELECT id, page, section_id, text_source, text, locator_json, pdf_rects_json
             FROM segments WHERE document_id = ?1 AND document_hash = ?2 AND extraction_version = ?3
             ORDER BY COALESCE(page, 0), rowid",
        )
        .map_err(|e| format!("准备提取片段详情失败：{e}"))?;
    let rows = statement
        .query_map(params![document_id, document_hash, extraction_version], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, Option<i64>>(1)?,
                row.get::<_, Option<String>>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, String>(4)?,
                row.get::<_, String>(5)?,
                row.get::<_, String>(6)?,
            ))
        })
        .map_err(|e| format!("读取提取片段详情失败：{e}"))?;
    let mut segments = Vec::new();
    for row in rows {
        let (id, page, section_id, text_source, text, locator_json, pdf_rects_json) =
            row.map_err(|e| format!("读取提取片段详情失败：{e}"))?;
        segments.push(ExtractionSegment {
            id,
            page: page.map(|value| value as usize),
            section_id,
            text_source: match text_source.as_str() {
                "ocr" => SegmentTextSource::Ocr,
                _ => SegmentTextSource::Text,
            },
            text,
            locator: json_parse(&locator_json, "segment locator")?,
            pdf_rects: json_parse(&pdf_rects_json, "segment pdfRects")?,
        });
    }
    Ok(segments)
}

fn rebuild_chunks_tx(
    transaction: &Transaction<'_>,
    document_id: &str,
    document_hash: &str,
    extraction_version: &str,
    segments: &[ExtractionSegment],
) -> Result<(), String> {
    transaction
        .execute(
            "DELETE FROM chunks WHERE document_id = ?1 AND document_hash = ?2 AND extraction_version = ?3",
            params![document_id, document_hash, extraction_version],
        )
        .map_err(|e| format!("清理检索分块失败：{e}"))?;
    transaction
        .execute(
            "DELETE FROM chunks_fts WHERE document_id = ?1 AND document_hash = ?2 AND extraction_version = ?3",
            params![document_id, document_hash, extraction_version],
        )
        .map_err(|e| format!("清理关键词索引失败：{e}"))?;
    for segment in segments {
        if segment.text.trim().is_empty() {
            continue;
        }
        let parts = index_chunk_parts(segment);
        for (part_index, (text, locator)) in parts.into_iter().enumerate() {
            if text.trim().is_empty() {
                continue;
            }
            let chunk_id = stable_id(
                "chunk",
                &[
                    document_id,
                    document_hash,
                    extraction_version,
                    &segment.id,
                    &part_index.to_string(),
                    &locator.start.to_string(),
                    &locator.end.to_string(),
                ],
            );
            transaction
                .execute(
                    "INSERT INTO chunks
                     (document_id, document_hash, extraction_version, id, section_id, page, text, locator_json)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                    params![
                        document_id,
                        document_hash,
                        extraction_version,
                        chunk_id,
                        segment.section_id,
                        segment.page.map(|value| value as i64),
                        text,
                        json_string(&locator)?,
                    ],
                )
                .map_err(|e| format!("保存检索分块失败：{e}"))?;
            transaction
                .execute(
                    "INSERT INTO chunks_fts
                     (chunk_key, document_id, document_hash, extraction_version, tokens)
                     VALUES (?1, ?2, ?3, ?4, ?5)",
                    params![
                        chunk_id,
                        document_id,
                        document_hash,
                        extraction_version,
                        fts_tokens(&text),
                    ],
                )
                .map_err(|e| format!("保存关键词索引失败：{e}"))?;
        }
    }
    Ok(())
}

fn index_chunk_parts(segment: &ExtractionSegment) -> Vec<(String, QuoteLocator)> {
    let scalar_count = segment.text.chars().count();
    if scalar_count <= MAX_INDEX_CHUNK_SCALARS || segment.text != segment.locator.quote {
        return vec![(segment.text.clone(), segment.locator.clone())];
    }
    let mut parts = Vec::new();
    let mut units_start = 0usize;
    let mut current = String::new();
    for character in segment.text.chars() {
        current.push(character);
        let scalar_len = current.chars().count();
        let boundary = character == '\n' || matches!(character, '。' | '！' | '？' | '.' | '!' | '?');
        if scalar_len >= MAX_INDEX_CHUNK_SCALARS || (boundary && scalar_len >= 80) {
            let units = utf16_len(&current);
            let locator = QuoteLocator {
                start: segment.locator.start + units_start,
                end: segment.locator.start + units_start + units,
                quote: current.clone(),
                prefix: String::new(),
                suffix: String::new(),
            };
            parts.push((current, locator));
            current = String::new();
            units_start += units;
        }
    }
    if !current.is_empty() {
        let units = utf16_len(&current);
        parts.push((
            current.clone(),
            QuoteLocator {
                start: segment.locator.start + units_start,
                end: segment.locator.start + units_start + units,
                quote: current,
                prefix: String::new(),
                suffix: String::new(),
            },
        ));
    }
    if parts.is_empty() {
        vec![(segment.text.clone(), segment.locator.clone())]
    } else {
        parts
    }
}

fn load_segment_rows_tx(
    transaction: &Transaction<'_>,
    document_id: &str,
    document_hash: &str,
    extraction_version: &str,
) -> Result<Vec<ExtractionSegment>, String> {
    let mut statement = transaction
        .prepare(
            "SELECT id, page, section_id, text_source, text, locator_json, pdf_rects_json
             FROM segments WHERE document_id = ?1 AND document_hash = ?2 AND extraction_version = ?3
             ORDER BY COALESCE(page, 0), rowid",
        )
        .map_err(|e| format!("准备提取片段事务读取失败：{e}"))?;
    let rows = statement
        .query_map(params![document_id, document_hash, extraction_version], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, Option<i64>>(1)?,
                row.get::<_, Option<String>>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, String>(4)?,
                row.get::<_, String>(5)?,
                row.get::<_, String>(6)?,
            ))
        })
        .map_err(|e| format!("读取提取片段事务数据失败：{e}"))?;
    let mut segments = Vec::new();
    for row in rows {
        let (id, page, section_id, text_source, text, locator_json, pdf_rects_json) =
            row.map_err(|e| format!("读取提取片段事务数据失败：{e}"))?;
        segments.push(ExtractionSegment {
            id,
            page: page.map(|value| value as usize),
            section_id,
            text_source: if text_source == "ocr" { SegmentTextSource::Ocr } else { SegmentTextSource::Text },
            text,
            locator: json_parse(&locator_json, "segment locator")?,
            pdf_rects: json_parse(&pdf_rects_json, "segment pdfRects")?,
        });
    }
    Ok(segments)
}

fn load_chunk_rows(
    conn: &Connection,
    document_id: &str,
    document_hash: &str,
    extraction_version: &str,
) -> Result<Vec<ChunkRow>, String> {
    let mut statement = conn
        .prepare(
            "SELECT id, section_id, page, text, locator_json
             FROM chunks WHERE document_id = ?1 AND document_hash = ?2 AND extraction_version = ?3
             ORDER BY COALESCE(page, 0), rowid",
        )
        .map_err(|e| format!("准备检索分块失败：{e}"))?;
    let rows = statement
        .query_map(params![document_id, document_hash, extraction_version], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, Option<String>>(1)?,
                row.get::<_, Option<i64>>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, String>(4)?,
            ))
        })
        .map_err(|e| format!("读取检索分块失败：{e}"))?;
    let mut chunks = Vec::new();
    for row in rows {
        let (id, section_id, page, text, locator_json) = row.map_err(|e| format!("读取检索分块失败：{e}"))?;
        chunks.push(ChunkRow {
            id,
            document_id: document_id.to_owned(),
            document_hash: document_hash.to_owned(),
            extraction_version: extraction_version.to_owned(),
            section_id,
            page: page.map(|value| value as usize),
            text,
            locator: json_parse(&locator_json, "chunk locator")?,
        });
    }
    Ok(chunks)
}

fn load_chunk_row(
    conn: &Connection,
    document_id: &str,
    document_hash: &str,
    extraction_version: &str,
    chunk_id: &str,
) -> Result<Option<ChunkRow>, String> {
    conn.query_row(
        "SELECT id, section_id, page, text, locator_json
         FROM chunks
         WHERE document_id = ?1 AND document_hash = ?2 AND extraction_version = ?3 AND id = ?4",
        params![document_id, document_hash, extraction_version, chunk_id],
        |row| {
            Ok(ChunkRow {
                id: row.get(0)?,
                document_id: document_id.to_owned(),
                document_hash: document_hash.to_owned(),
                extraction_version: extraction_version.to_owned(),
                section_id: row.get(1)?,
                page: row.get::<_, Option<i64>>(2)?.map(|value| value as usize),
                text: row.get(3)?,
                locator: json_parse(&row.get::<_, String>(4)?, "chunk locator")
                    .map_err(|error| rusqlite::Error::FromSqlConversionFailure(
                        4,
                        rusqlite::types::Type::Text,
                        Box::new(StringError(error)),
                    ))?,
            })
        },
    )
    .optional()
    .map_err(|error| format!("读取正文搜索分块失败：{error}"))
}

fn section_heading(
    conn: &Connection,
    document_id: &str,
    document_hash: &str,
    extraction_version: &str,
    section_id: &str,
) -> Result<Option<String>, String> {
    let row: Option<(String, String)> = conn
        .query_row(
            "SELECT heading, heading_path_json FROM sections
             WHERE document_id = ?1 AND document_hash = ?2 AND extraction_version = ?3 AND id = ?4",
            params![document_id, document_hash, extraction_version, section_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
        .map_err(|error| format!("读取正文章节标题失败：{error}"))?;
    let Some((heading, path_json)) = row else { return Ok(None); };
    let path: Vec<String> = json_parse(&path_json, "section heading path")?;
    let label = if path.is_empty() { heading } else { path.join(" / ") };
    Ok(if label.trim().is_empty() { None } else { Some(label) })
}

fn chunk_public(chunk: ChunkRow) -> Chunk {
    Chunk {
        id: chunk.id,
        document_id: chunk.document_id,
        document_hash: chunk.document_hash,
        extraction_version: chunk.extraction_version,
        section_id: chunk.section_id,
        page: chunk.page,
        text: chunk.text,
        locator: chunk.locator,
    }
}

#[derive(Clone, Debug)]
struct PageMetaRow {
    page: usize,
    status: ExtractionStatus,
    text_source: ExtractionTextSource,
    rendered_text: String,
    rendered_text_utf16_length: usize,
}

fn load_page_meta(
    conn: &Connection,
    document_id: &str,
    document_hash: &str,
    extraction_version: &str,
) -> Result<Vec<PageMetaRow>, String> {
    let mut statement = conn
        .prepare(
            "SELECT page, status_json, text_source, rendered_text, rendered_text_utf16_length
             FROM page_meta WHERE document_id = ?1 AND document_hash = ?2 AND extraction_version = ?3
             ORDER BY page",
        )
        .map_err(|e| format!("准备页面快照失败：{e}"))?;
    let rows = statement
        .query_map(params![document_id, document_hash, extraction_version], |row| {
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, i64>(4)?,
            ))
        })
        .map_err(|e| format!("读取页面快照失败：{e}"))?;
    let mut result = Vec::new();
    for row in rows {
        let (page, status_json, text_source, rendered_text, length) =
            row.map_err(|e| format!("读取页面快照失败：{e}"))?;
        result.push(PageMetaRow {
            page: page as usize,
            status: json_parse(&status_json, "page extraction status")?,
            text_source: match text_source.as_str() {
                "text" => ExtractionTextSource::Text,
                "ocr" => ExtractionTextSource::Ocr,
                "mixed" => ExtractionTextSource::Mixed,
                _ => ExtractionTextSource::Unavailable,
            },
            rendered_text,
            rendered_text_utf16_length: length.max(0) as usize,
        });
    }
    Ok(result)
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ExtractionTextSource {
    Text,
    Ocr,
    Mixed,
    Unavailable,
}

impl ExtractionTextSource {
    fn as_str(&self) -> &'static str {
        match self {
            Self::Text => "text",
            Self::Ocr => "ocr",
            Self::Mixed => "mixed",
            Self::Unavailable => "unavailable",
        }
    }
}

fn rebuild_page_meta_tx(
    transaction: &Transaction<'_>,
    document_id: &str,
    document_hash: &str,
    extraction_version: &str,
    segments: &[ExtractionSegment],
    issues: &[ExtractionIssue],
) -> Result<(), String> {
    transaction
        .execute(
            "DELETE FROM page_meta WHERE document_id = ?1 AND document_hash = ?2 AND extraction_version = ?3",
            params![document_id, document_hash, extraction_version],
        )
        .map_err(|e| format!("清理页面快照失败：{e}"))?;
    let mut by_page: BTreeMap<usize, Vec<&ExtractionSegment>> = BTreeMap::new();
    for segment in segments {
        if let Some(page) = segment.page {
            by_page.entry(page).or_default().push(segment);
        }
    }
    for issue in issues {
        if let Some(page) = issue.page {
            by_page.entry(page).or_default();
        }
    }
    for (page, page_segments) in by_page {
        let rendered_text = join_segment_texts(page_segments.iter().copied());
        let text_source = if page_segments.is_empty() {
            ExtractionTextSource::Unavailable
        } else if page_segments.iter().all(|segment| matches!(segment.text_source, SegmentTextSource::Text)) {
            ExtractionTextSource::Text
        } else if page_segments.iter().all(|segment| matches!(segment.text_source, SegmentTextSource::Ocr)) {
            ExtractionTextSource::Ocr
        } else {
            ExtractionTextSource::Mixed
        };
        let status = issue_status_for_page(page, issues);
        transaction
            .execute(
                "INSERT INTO page_meta
                 (document_id, document_hash, extraction_version, page, status_json, text_source, rendered_text, rendered_text_utf16_length)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                params![
                    document_id,
                    document_hash,
                    extraction_version,
                    page as i64,
                    json_string(&status)?,
                    text_source.as_str(),
                    rendered_text,
                    utf16_len(&rendered_text) as i64,
                ],
            )
            .map_err(|e| format!("保存页面快照失败：{e}"))?;
    }
    Ok(())
}

fn issue_status_for_page(page: usize, issues: &[ExtractionIssue]) -> ExtractionStatus {
    let Some(issue) = issues.iter().find(|issue| issue.page == Some(page) || issue.page.is_none()) else {
        return ExtractionStatus::Ready;
    };
    match issue.kind {
        ExtractionIssueKind::OcrUnavailable => ExtractionStatus::Partial {
            reason: ExtractionPartialReason::OcrUnavailable,
            detail: issue.detail.clone(),
        },
        ExtractionIssueKind::LowConfidence => ExtractionStatus::Partial {
            reason: ExtractionPartialReason::LowConfidence,
            detail: issue.detail.clone(),
        },
        ExtractionIssueKind::Layout => ExtractionStatus::Partial {
            reason: ExtractionPartialReason::Layout,
            detail: issue.detail.clone(),
        },
        ExtractionIssueKind::Truncated => ExtractionStatus::Partial {
            reason: ExtractionPartialReason::Truncated,
            detail: issue.detail.clone(),
        },
        ExtractionIssueKind::PageFailed | ExtractionIssueKind::Unsupported => ExtractionStatus::Failed {
            error: issue.detail.clone(),
            retryable: issue.retryable,
        },
    }
}

fn section_status(segments: &[&ExtractionSegment], issues: &[ExtractionIssue]) -> ExtractionStatus {
    let pages: HashSet<usize> = segments.iter().filter_map(|segment| segment.page).collect();
    for issue in issues {
        if issue.page.is_none() || issue.page.is_some_and(|page| pages.contains(&page)) {
            return issue_status_for_page(issue.page.unwrap_or(0), issues);
        }
    }
    if segments.is_empty() {
        ExtractionStatus::Pending
    } else {
        ExtractionStatus::Ready
    }
}

fn join_segment_texts<'a>(segments: impl Iterator<Item = &'a ExtractionSegment>) -> String {
    // Segment locators are UTF-16 offsets in the extractor's rendered text.
    // Keep gaps at their original width so later source selections do not
    // shift when the extractor omits a whitespace/newline-only run. PDF
    // sections can reset offsets at a page boundary; treat that reset as a
    // continuation because page snapshots have their own coordinate space.
    let mut result = String::new();
    let mut first_start = None;
    let mut page_base = 0usize;
    let mut previous_start = 0usize;
    let mut previous_page: Option<Option<usize>> = None;
    for segment in segments {
        let start = segment.locator.start;
        // 🔴 每页有独立坐标空间，跨页后必须重新取该页首段的 base，并把该页起点
        // 换算成已累计长度。否则页内非首段会算出落在已有文本内部的 target，整段
        // 被 skip_utf16_prefix 当作重叠丢掉（跨页章节文字整段消失）。
        if previous_page.is_some_and(|previous| previous != segment.page) {
            first_start = None;
            page_base = utf16_len(&result);
            previous_start = start;
        }
        previous_page = Some(segment.page);
        let base = *first_start.get_or_insert(start);
        let current_units = utf16_len(&result);
        let target = if start <= previous_start && current_units > 0 {
            current_units
        } else {
            page_base.saturating_add(start.saturating_sub(base))
        };
        if target > current_units {
            result.extend(std::iter::repeat(' ').take(target - current_units));
        }
        let overlap = current_units.saturating_sub(target);
        result.push_str(&skip_utf16_prefix(&segment.text, overlap));
        previous_start = start;
    }
    result
}

fn skip_utf16_prefix(text: &str, units: usize) -> &str {
    if units == 0 {
        return text;
    }
    let mut consumed = 0usize;
    for (index, character) in text.char_indices() {
        if consumed >= units {
            return &text[index..];
        }
        consumed += character.len_utf16();
        if consumed >= units {
            return &text[index + character.len_utf8()..];
        }
    }
    ""
}

fn utf16_len(text: &str) -> usize {
    text.encode_utf16().count()
}

fn validate_locator(locator: &QuoteLocator, text: &str, label: &str) -> Result<(), String> {
    if locator.start >= locator.end {
        return Err(format!("{label} 的 start/end 必须满足 end > start"));
    }
    if locator.quote.is_empty() {
        return Err(format!("{label} quote 不能为空"));
    }
    if locator.end - locator.start != utf16_len(&locator.quote) {
        return Err(format!("{label} 的 UTF-16 start/end 与 quote 长度不一致"));
    }
    if !text.contains(&locator.quote) {
        return Err(format!("{label} quote 不是片段正文的精确子串"));
    }
    validate_text_allow_empty(&locator.prefix, &format!("{label} prefix"), 2_000)?;
    validate_text_allow_empty(&locator.suffix, &format!("{label} suffix"), 2_000)?;
    Ok(())
}

/// 超大选区（选区覆盖 >500 个文本项）不应让整次检索失败：PDF 锚点的矩形列表
/// 超限时截断到上限继续，锚点仍然可用。返回是否发生了截断。
fn cap_pdf_anchor_rects(rects: &mut Vec<PdfRectWire>) -> bool {
    if rects.len() <= MAX_PDF_ANCHOR_RECTS {
        return false;
    }
    rects.truncate(MAX_PDF_ANCHOR_RECTS);
    true
}

fn validate_pdf_rects(rects: &[PdfRectWire]) -> Result<(), String> {
    if rects.len() > 500 {
        return Err("pdfRects 不能超过 500 个".into());
    }
    for rect in rects {
        if [rect.x, rect.y, rect.width, rect.height].iter().any(|value| !value.is_finite())
            || !(0.0..=1.0).contains(&rect.x)
            || !(0.0..=1.0).contains(&rect.y)
            || !(0.0..=1.0).contains(&rect.width)
            || !(0.0..=1.0).contains(&rect.height)
            || rect.x + rect.width > 1.000001
            || rect.y + rect.height > 1.000001
        {
            return Err("pdfRects 坐标必须是有限的 0..1 归一化值".into());
        }
    }
    Ok(())
}

fn validate_extraction_upsert(input: &ExtractionUpsert) -> Result<(), String> {
    if input.contract_version != KNOWLEDGE_CONTRACT_VERSION {
        return Err(format!("不支持的 extraction contractVersion：{}", input.contract_version));
    }
    validate_id(&input.document_id, "documentId", MAX_DOCUMENT_ID)?;
    validate_hash(&input.document_hash, "documentHash")?;
    validate_text(&input.extraction_version, "extractionVersion", MAX_EXTRACTION_VERSION)?;
    if input.segments.len() > MAX_SEGMENTS_PER_UPSERT {
        return Err(format!("一次 upsert 不能超过 {MAX_SEGMENTS_PER_UPSERT} 个 segments"));
    }
    if input.sections.len() > MAX_SECTIONS_PER_UPSERT {
        return Err(format!("一次 upsert 不能超过 {MAX_SECTIONS_PER_UPSERT} 个 sections"));
    }
    if input.issues.len() > MAX_ISSUES_PER_UPSERT {
        return Err(format!("一次 upsert 不能超过 {MAX_ISSUES_PER_UPSERT} 个 issues"));
    }
    let payload_bytes = input.segments.iter().fold(0usize, |total, segment| {
        total
            .saturating_add(segment.text.len())
            .saturating_add(segment.locator.quote.len())
            .saturating_add(segment.locator.prefix.len())
            .saturating_add(segment.locator.suffix.len())
            .saturating_add(segment.pdf_rects.len().saturating_mul(32))
    }).saturating_add(input.sections.iter().fold(0usize, |total, section| {
        total
            .saturating_add(section.heading.len())
            .saturating_add(section.heading_path.iter().map(String::len).sum::<usize>())
            .saturating_add(section.page_numbers.len().saturating_mul(8))
    })).saturating_add(input.issues.iter().fold(0usize, |total, issue| {
        total.saturating_add(issue.detail.len()).saturating_add(64)
    }));
    if payload_bytes > MAX_UPSERT_PAYLOAD_BYTES {
        return Err(format!(
            "一次 upsert 的文本总量超过 {} MB 上限",
            MAX_UPSERT_PAYLOAD_BYTES / 1024 / 1024
        ));
    }
    if let Some(total_pages) = input.total_pages {
        if total_pages == 0 || input.processed_pages > total_pages {
            return Err("processedPages/totalPages 范围无效".into());
        }
    }
    let section_ids: HashSet<&str> = input.sections.iter().map(|section| section.id.as_str()).collect();
    if section_ids.len() != input.sections.len() {
        return Err("sections 不能有重复 id".into());
    }
    for section in &input.sections {
        validate_id(&section.id, "section id", 256)?;
        validate_text(&section.heading, "section heading", 2_000)?;
        if section.heading_path.len() > 32 || section.page_numbers.len() > 1_000 {
            return Err("section headingPath/pageNumbers 超出限制".into());
        }
        for heading in &section.heading_path {
            validate_text(heading, "section headingPath item", 2_000)?;
        }
        for page in &section.page_numbers {
            if *page == 0 { return Err("section pageNumbers 必须是正整数".into()); }
        }
    }
    let mut segment_ids = HashSet::new();
    for segment in &input.segments {
        validate_id(&segment.id, "segment id", 256)?;
        if !segment_ids.insert(segment.id.as_str()) {
            return Err(format!("segments 不能有重复 id：{}", segment.id));
        }
        if let Some(page) = segment.page {
            if page == 0 { return Err("segment page 必须是正整数".into()); }
        }
        if let Some(section_id) = &segment.section_id {
            validate_id(section_id, "segment sectionId", 256)?;
            if !section_ids.contains(section_id.as_str()) {
                return Err(format!("segment 引用了本次 upsert 未提供的 section：{section_id}"));
            }
        }
        // PDF.js text layers legitimately emit whitespace-only runs. Their
        // locator still preserves the UTF-16 gap, so keep them for source
        // offsets while letting validate_locator enforce a non-empty quote.
        validate_text_allow_empty(&segment.text, "segment text", MAX_TEXT)?;
        validate_locator(&segment.locator, &segment.text, "segment locator")?;
        validate_pdf_rects(&segment.pdf_rects)?;
    }
    for issue in &input.issues {
        validate_text(&issue.detail, "extraction issue detail", 4_000)?;
        if issue.page == Some(0) { return Err("extraction issue page 必须是正整数".into()); }
    }
    Ok(())
}

fn document_status_for_upsert(input: &ExtractionUpsert) -> DocumentStatus {
    if !input.complete {
        // 🔴 进度两个字段必须同口径：`completedSegments` 曾是本批段数而
        // `totalSegments` 是总页数，界面会显示成「提取中 12/120」。这里统一
        // 用累计已处理页数 / 总页数。
        return DocumentStatus::Extracting {
            completed_segments: input.processed_pages,
            total_segments: input.total_pages,
        };
    }
    if let Some(issue) = input.issues.first() {
        // 🔴 只看 `issues.first()` 会漏掉后面的可重试项：任一 issue 可重试即整体
        // 可重试，detail 汇总全部 issue，后台自动重试才不会漏判。reason 沿用首条
        // issue 的分类（与 `document_limits_for_upsert` 同样以首条为准），完整信息
        // 由 detail 承载。
        let retryable = input.issues.iter().any(|item| item.retryable);
        let detail = input
            .issues
            .iter()
            .map(|item| item.detail.as_str())
            .collect::<Vec<_>>()
            .join("；");
        return DocumentStatus::Partial {
            reason: issue.kind.reason(),
            detail,
            retryable,
        };
    }
    DocumentStatus::Ready
}

fn document_limits_for_upsert(input: &ExtractionUpsert, chunk_count: usize) -> DocumentLimits {
    let mut limits = DocumentLimits::default();
    for issue in &input.issues {
        if matches!(issue.kind, ExtractionIssueKind::Truncated) {
            limits.truncated = true;
            push_reason(&mut limits.reasons, LimitReason::TextSize);
        }
    }
    if chunk_count > MAX_SEGMENTS_PER_UPSERT {
        limits.truncated = true;
        push_reason(&mut limits.reasons, LimitReason::ChunkCount);
    }
    limits
}

fn validate_source_wire(source: &ReadingSourceWire, allow_empty_quote: bool) -> Result<(), String> {
    validate_path_input(&source.path, "source.path")?;
    if source.quote.is_empty() {
        if !allow_empty_quote || source.start != source.end {
            return Err("source.quote 不能为空，除非是 document 模式且 start=end".into());
        }
    } else {
        validate_text(&source.quote, "source.quote", 12_000)?;
        if source.start >= source.end || source.end - source.start != utf16_len(&source.quote) {
            return Err("source 的 UTF-16 start/end 与 quote 长度不一致".into());
        }
    }
    validate_text_allow_empty(&source.prefix, "source.prefix", 2_000)?;
    validate_text_allow_empty(&source.suffix, "source.suffix", 2_000)?;
    validate_text_allow_empty(&source.heading, "source.heading", 2_000)?;
    if let Some(annotation_id) = &source.annotation_id {
        validate_text(annotation_id, "source.annotationId", 256)?;
    }
    if let Some(pdf) = &source.pdf {
        if pdf.page == 0 { return Err("source.pdf.page 必须是正整数".into()); }
        validate_hash(&pdf.document_hash, "source.pdf.documentHash")?;
        validate_pdf_rects(&pdf.rects)?;
    }
    Ok(())
}

pub(crate) fn validate_text_allow_empty(value: &str, label: &str, max_chars: usize) -> Result<(), String> {
    if value.chars().count() > max_chars || value.chars().any(|character| character == '\0') {
        return Err(format!("{label} 超过长度上限或包含 NUL 字符"));
    }
    Ok(())
}

fn evidence_from_chunk(
    conn: &Connection,
    document: &DbDocumentRow,
    chunk: &ChunkRow,
    role: EvidenceRole,
) -> Result<Evidence, String> {
    validate_locator(&chunk.locator, &chunk.text, "stored chunk locator")?;
    let section = chunk.section_id.clone();
    Ok(Evidence {
        id: stable_id("evidence", &[&document.id, &chunk.id, role.as_str()]),
        doc_id: document.id.clone(),
        doc_hash: document.hash.clone(),
        extraction_version: document
            .extraction_version
            .clone()
            .ok_or_else(|| "ready 文档缺少 extractionVersion".to_string())?,
        file_name: document.name.clone(),
        section,
        page: chunk.page,
        text: chunk.text.clone(),
        source_kind: document.source_kind.clone(),
        role,
        path: document.path.clone(),
        pdf: pdf_anchor_for_locator(conn, document, chunk.page, &chunk.locator)?,
        aliases: Vec::new(),
        locator: chunk.locator.clone(),
    })
}

fn pdf_anchor_for_locator(
    conn: &Connection,
    document: &DbDocumentRow,
    page: Option<usize>,
    locator: &QuoteLocator,
) -> Result<Option<PdfAnchorWire>, String> {
    if !matches!(document.format, DocumentFormat::Pdf) {
        return Ok(None);
    }
    let page = page.ok_or_else(|| "PDF evidence 缺少物理页码".to_string())?;
    let version = document.extraction_version.as_deref()
        .ok_or_else(|| "PDF evidence 缺少 extractionVersion".to_string())?;
    let segments = load_segment_rows(conn, &document.id, &document.hash, version)?;
    let source = ReadingSourceWire {
        path: document.path.clone(), quote: locator.quote.clone(),
        start: locator.start, end: locator.end, prefix: String::new(), suffix: String::new(),
        heading: String::new(), annotation_id: None,
        pdf: Some(PdfAnchorWire { page, document_hash: document.hash.clone(), text_source: PdfTextSource::Text, rects: Vec::new() }),
    };
    if source_locator_in_segments(&segments, &source).is_none() {
        return Err("PDF evidence 不属于该页 canonical 正文".into());
    }
    let relevant = segments.iter().filter(|segment| {
        segment.page == Some(page)
            && segment.locator.start < locator.end && segment.locator.end > locator.start
    }).collect::<Vec<_>>();
    let mut rects = Vec::new();
    for rect in relevant.iter().flat_map(|segment| &segment.pdf_rects) {
        if !rects.iter().any(|existing: &PdfRectWire| {
            existing.x == rect.x && existing.y == rect.y
                && existing.width == rect.width && existing.height == rect.height
        }) {
            rects.push(rect.clone());
        }
    }
    cap_pdf_anchor_rects(&mut rects);
    validate_pdf_rects(&rects)?;
    Ok(Some(PdfAnchorWire {
        page, document_hash: document.hash.clone(),
        text_source: if relevant.iter().any(|segment| matches!(segment.text_source, SegmentTextSource::Ocr)) {
            PdfTextSource::Ocr
        } else { PdfTextSource::Text },
        rects,
    }))
}

fn evidence_alias(evidence: &Evidence) -> EvidenceAlias {
    EvidenceAlias {
        doc_id: evidence.doc_id.clone(),
        doc_hash: evidence.doc_hash.clone(),
        extraction_version: evidence.extraction_version.clone(),
        file_name: evidence.file_name.clone(),
        section: evidence.section.clone(),
        page: evidence.page,
        text: evidence.text.clone(),
        source_kind: evidence.source_kind.clone(),
        role: evidence.role.clone(),
        path: evidence.path.clone(),
        locator: evidence.locator.clone(),
    }
}

fn covered_chunk_ids(evidence: &[Evidence], chunks: &[ChunkRow]) -> HashSet<String> {
    let mut covered = HashSet::new();
    let mut locators = Vec::new();
    for item in evidence {
        locators.push((&item.doc_id, &item.doc_hash, &item.extraction_version, item.page, &item.locator));
        for alias in &item.aliases {
            locators.push((&alias.doc_id, &alias.doc_hash, &alias.extraction_version, alias.page, &alias.locator));
        }
    }
    for chunk in chunks {
        if locators.iter().any(|(doc_id, hash, version, page, locator)| {
            *doc_id == &chunk.document_id
                && *hash == &chunk.document_hash
                && *version == &chunk.extraction_version
                && *page == chunk.page
                && locator.start <= chunk.locator.start
                && locator.end >= chunk.locator.end
                && utf16_slice(&locator.quote, chunk.locator.start - locator.start, chunk.locator.end - locator.start)
                    .as_deref() == Some(chunk.locator.quote.as_str())
        }) {
            covered.insert(chunk.id.clone());
        }
    }
    covered
}

/// Locate a source selection against the extractor's canonical segments. A
/// chunk is an index artifact and may omit whitespace-only runs; source
/// validation therefore uses the original segment ranges and text first.
fn source_locator_in_segments(
    segments: &[ExtractionSegment],
    source: &ReadingSourceWire,
) -> Option<QuoteLocator> {
    if source.quote.is_empty() { return None; }
    let expected_page = source.pdf.as_ref().map(|pdf| pdf.page);
    let mut relevant = segments
        .iter()
        .filter(|segment| expected_page.map_or(true, |page| segment.page == Some(page)))
        .collect::<Vec<_>>();
    relevant.sort_by(|left, right| left.locator.start.cmp(&right.locator.start).then_with(|| left.id.cmp(&right.id)));
    // Most selections are contained in one source segment. This preserves
    // exact UTF-16 offsets without reconstructing any omitted whitespace.
    for segment in &relevant {
        if source.start < segment.locator.start || source.end > segment.locator.end {
            continue;
        }
        let local_start = source.start - segment.locator.start;
        let local_end = source.end - segment.locator.start;
        if utf16_slice(&segment.text, local_start, local_end).as_deref() == Some(source.quote.as_str()) {
            return Some(QuoteLocator {
                start: source.start,
                end: source.end,
                quote: source.quote.clone(),
                prefix: source.prefix.clone(),
                suffix: source.suffix.clone(),
            });
        }
    }
    // A selection may span several adjacent native/OCR segments. Only join
    // ranges whose persisted global UTF-16 offsets are exactly contiguous;
    // an unknown gap is rejected instead of filled with guessed spaces.
    for first in 0..relevant.len() {
        if source.start < relevant[first].locator.start || source.start >= relevant[first].locator.end {
            continue;
        }
        let base = relevant[first].locator.start;
        let mut expected = base;
        let mut rendered = String::new();
        for segment in relevant.iter().skip(first) {
            if segment.locator.start != expected { break; }
            rendered.push_str(&segment.text);
            expected = segment.locator.end;
            if source.end <= expected {
                let local_start = source.start.saturating_sub(base);
                let local_end = source.end.saturating_sub(base);
                if utf16_slice(&rendered, local_start, local_end).as_deref() == Some(source.quote.as_str()) {
                    return Some(QuoteLocator {
                        start: source.start,
                        end: source.end,
                        quote: source.quote.clone(),
                        prefix: source.prefix.clone(),
                        suffix: source.suffix.clone(),
                    });
                }
                break;
            }
        }
    }
    None
}

fn utf16_slice(text: &str, start: usize, end: usize) -> Option<String> {
    if start > end || end > utf16_len(text) {
        return None;
    }
    let mut start_byte = None;
    let mut end_byte = None;
    let mut units = 0usize;
    for (byte, character) in text.char_indices() {
        if units == start {
            start_byte = Some(byte);
        }
        units += character.len_utf16();
        if units == end {
            end_byte = Some(byte + character.len_utf8());
            break;
        }
    }
    if start == units && start_byte.is_none() {
        start_byte = Some(text.len());
    }
    if end == units && end_byte.is_none() {
        end_byte = Some(text.len());
    }
    Some(text.get(start_byte?..end_byte?)?.to_owned())
}

fn estimate_evidence_tokens(evidence: &Evidence) -> usize {
    let mut visible = crate::codex_runner::estimate_visible_tokens(&evidence.text);
    // locator.quote 通常是 evidence.text 的切片，重复计费会让预算偏保守；
    // 只有不落在 text 内（截断、规范化差异）时才额外计入。
    if !evidence.text.contains(&evidence.locator.quote) {
        visible += crate::codex_runner::estimate_visible_tokens(&evidence.locator.quote);
    }
    visible += crate::codex_runner::estimate_visible_tokens(&evidence.file_name);
    if !evidence.text.contains(evidence.section.as_deref().unwrap_or_default()) {
        visible += evidence.section.as_deref().map(crate::codex_runner::estimate_visible_tokens).unwrap_or(0);
    }
    // Keep a small allowance for the source role/metadata and JSON framing.
    visible.max(1) + 24
}

fn normalize_for_dedupe(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ").to_lowercase()
}

fn build_query_specs(request: &RetrievalRequest) -> Vec<QuerySpec> {
    let mut result = Vec::new();
    let current = [request.source.quote.as_str(), request.source.heading.as_str(), request.understanding.as_str()]
        .into_iter()
        .filter(|value| !value.trim().is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    push_query_windows(&mut result, &current, EvidenceRole::CurrentClaim);
    let terms = request.source.quote.clone();
    push_query_windows(&mut result, &format!("{terms} 定义 定义为 意味 指的是 definition"), EvidenceRole::Definition);
    push_query_windows(&mut result, &format!("{terms} 条件 前提 适用 范围 限制 例外 when if only"), EvidenceRole::Condition);
    push_query_windows(&mut result, &format!("{terms} 反例 例外 否定 但是 然而 不适用 counterexample limitation"), EvidenceRole::Counterexample);
    push_query_windows(&mut result, &format!("{terms} 结论 因此 所以 建议 结果 author conclusion"), EvidenceRole::AuthorConclusion);
    result
}

fn push_query_windows(result: &mut Vec<QuerySpec>, text: &str, role: EvidenceRole) {
    const MAX_QUERY_SCALARS: usize = 180;
    const QUERY_OVERLAP: usize = 24;
    let chars: Vec<char> = text.chars().collect();
    if chars.is_empty() { return; }
    if chars.len() <= MAX_QUERY_SCALARS {
        result.push(QuerySpec { text: text.to_owned(), role });
        return;
    }
    let mut start = 0usize;
    while start < chars.len() {
        let end = (start + MAX_QUERY_SCALARS).min(chars.len());
        let window: String = chars[start..end].iter().collect();
        result.push(QuerySpec { text: window, role: role.clone() });
        if end == chars.len() { break; }
        start = end.saturating_sub(QUERY_OVERLAP);
    }
}

/// 单查询语义向量使用的截断窗口：与 `push_query_windows` 的窗口上限一致，
/// 但只返回第一个窗口，保证「一条查询一个向量」。
fn truncate_query_window(text: &str) -> String {
    const MAX_QUERY_SCALARS: usize = 180;
    text.chars().take(MAX_QUERY_SCALARS).collect()
}

fn lexical_rank(
    conn: &Connection,
    chunks: &[ChunkRow],
    queries: &[QuerySpec],
    max_candidates: usize,
) -> Result<Vec<RankedChunk>, String> {
    if chunks.is_empty() || queries.is_empty() { return Ok(Vec::new()); }
    let by_id: HashMap<&str, &ChunkRow> = chunks.iter().map(|chunk| (chunk.id.as_str(), chunk)).collect();
    let mut fused: HashMap<String, (f64, EvidenceRole)> = HashMap::new();
    // Materialize the selected current chunks once in a TEMP scope table.  The
    // FTS table is global (and its metadata columns are UNINDEXED), so a global
    // LIMIT followed by Rust-side filtering can discard the best in-scope rows.
    // The single joined query applies the scope/current-version predicate before
    // ORDER/LIMIT and gives RRF one rank sequence per query.
    conn.execute_batch(
        "CREATE TEMP TABLE IF NOT EXISTS oneomi_fts_scope (
            chunk_key TEXT PRIMARY KEY,
            document_id TEXT NOT NULL,
            document_hash TEXT NOT NULL,
            extraction_version TEXT NOT NULL
        ); DELETE FROM oneomi_fts_scope;",
    )
    .map_err(|e| format!("准备 SQLite FTS scope 失败：{e}"))?;
    {
        let mut insert = conn
            .prepare(
                "INSERT OR REPLACE INTO oneomi_fts_scope
                 (chunk_key, document_id, document_hash, extraction_version)
                 VALUES (?1, ?2, ?3, ?4)",
            )
            .map_err(|e| format!("准备 SQLite FTS scope 写入失败：{e}"))?;
        for chunk in chunks {
            insert
                .execute(params![chunk.id, chunk.document_id, chunk.document_hash, chunk.extraction_version])
                .map_err(|e| format!("写入 SQLite FTS scope 失败：{e}"))?;
        }
    }
    for query in queries {
        let Some(match_query) = fts_match_query(&query.text) else { continue; };
        let mut statement = conn
            .prepare(
                "SELECT chunks_fts.chunk_key, bm25(chunks_fts) AS rank
                 FROM chunks_fts
                 JOIN oneomi_fts_scope AS scope
                   ON scope.chunk_key = chunks_fts.chunk_key
                  AND scope.document_id = chunks_fts.document_id
                  AND scope.document_hash = chunks_fts.document_hash
                  AND scope.extraction_version = chunks_fts.extraction_version
                 WHERE chunks_fts MATCH ?1
                 ORDER BY rank ASC, chunks_fts.chunk_key
                 LIMIT ?2",
            )
            .map_err(|e| format!("准备 SQLite FTS5 检索失败：{e}"))?;
        let rows = statement
            .query_map(params![match_query, max_candidates as i64], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, f64>(1)?))
            })
            .map_err(|e| format!("执行 SQLite FTS5 检索失败：{e}"))?;
        let mut rank = 0usize;
        for row in rows {
            let (chunk_id, _bm25) = row.map_err(|e| format!("读取 SQLite FTS5 检索结果失败：{e}"))?;
            if !by_id.contains_key(chunk_id.as_str()) { continue; }
            let rrf = 1.0 / (RRF_K + rank as f64 + 1.0);
            let entry = fused.entry(chunk_id).or_insert((0.0, query.role.clone()));
            entry.0 += rrf;
            if query.role.priority() < entry.1.priority() { entry.1 = query.role.clone(); }
            rank += 1;
        }
    }
    let mut result = Vec::new();
    for chunk in chunks {
        if let Some((score, role)) = fused.get(&chunk.id) {
            result.push(RankedChunk { chunk: chunk.clone(), score: *score, role: role.clone() });
        }
    }
    result.sort_by(|left, right| right.score.total_cmp(&left.score).then_with(|| left.chunk.id.cmp(&right.chunk.id)));
    result.truncate(max_candidates);
    Ok(result)
}

fn fts_match_query(text: &str) -> Option<String> {
    let mut tokens = tokenize(text);
    tokens.sort();
    tokens.dedup();
    if tokens.is_empty() { return None; }
    Some(tokens
        .into_iter()
        .map(|token| format!("\"{}\"", token.replace('"', "\"\"")))
        .collect::<Vec<_>>()
        .join(" OR "))
}

fn fts_match_query_all(text: &str) -> Option<String> {
    let mut tokens = tokenize(text);
    tokens.sort();
    tokens.dedup();
    if tokens.is_empty() { return None; }
    Some(tokens
        .into_iter()
        .map(|token| format!("\"{}\"", token.replace('"', "\"\"")))
        .collect::<Vec<_>>()
        .join(" AND "))
}

fn fts_tokens(text: &str) -> String {
    tokenize(text).join(" ")
}

fn semantic_rank(
    conn: &Connection,
    chunks: &[ChunkRow],
    queries: &[QuerySpec],
    query_vectors: &[Vec<f32>],
    model_id: &str,
    model_revision: &str,
    max_candidates: usize,
) -> Result<Vec<RankedChunk>, String> {
    if chunks.is_empty() || queries.is_empty() { return Ok(Vec::new()); }
    if queries.len() != query_vectors.len() {
        return Err("semantic query/vector 数量不一致".into());
    }
    let mut stored = Vec::with_capacity(chunks.len());
    // 语句只编译一次：范围内每个 chunk 都要取一遍向量。
    let mut load_vector = conn
        .prepare(
            "SELECT dimension, vector FROM chunk_vectors
             WHERE document_id = ?1 AND document_hash = ?2 AND extraction_version = ?3 AND chunk_id = ?4
               AND model_id = ?5 AND model_revision = ?6
             ORDER BY model_revision DESC LIMIT 1",
        )
        .map_err(|e| format!("读取 chunk vector 失败：{e}"))?;
    for chunk in chunks {
        let row: Option<(i64, Vec<u8>)> = load_vector
            .query_row(
                params![
                    chunk.document_id,
                    chunk.document_hash,
                    chunk.extraction_version,
                    chunk.id,
                    model_id,
                    model_revision,
                ],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()
            .map_err(|e| format!("读取 chunk vector 失败：{e}"))?;
        let Some((dimension, bytes)) = row else {
            stored.push(None);
            continue;
        };
        if dimension <= 0 || bytes.len() != dimension as usize * 4 {
            stored.push(None);
            continue;
        }
        let vector = bytes
            .chunks_exact(4)
            .map(|bytes| f32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]))
            .collect::<Vec<_>>();
        if vector.iter().any(|value| !value.is_finite()) {
            stored.push(None);
        } else {
            stored.push(Some(vector));
        }
    }
    let mut fused: HashMap<String, (f64, EvidenceRole)> = HashMap::new();
    let mut best_role: HashMap<String, (f64, EvidenceRole)> = HashMap::new();
    for (query, query_vector) in queries.iter().zip(query_vectors) {
        let mut scored = Vec::new();
        for (index, vector) in stored.iter().enumerate() {
            let Some(vector) = vector else { continue; };
            if vector.len() != query_vector.len() { continue; }
            let similarity = cosine_similarity(vector, query_vector);
            if similarity.is_finite() { scored.push((index, similarity)); }
        }
        scored.sort_by(|left, right| right.1.total_cmp(&left.1).then_with(|| chunks[left.0].id.cmp(&chunks[right.0].id)));
        for (rank, (index, similarity)) in scored.into_iter().take(max_candidates).enumerate() {
            let rrf = 1.0 / (RRF_K + rank as f64 + 1.0);
            let entry = fused.entry(chunks[index].id.clone()).or_insert((0.0, query.role.clone()));
            entry.0 += rrf;
            let role_entry = best_role
                .entry(chunks[index].id.clone())
                .or_insert((similarity, query.role.clone()));
            if similarity > role_entry.0
                || (similarity == role_entry.0 && query.role.priority() < role_entry.1.priority())
            {
                *role_entry = (similarity, query.role.clone());
            }
        }
    }
    Ok(chunks
        .iter()
        .filter_map(|chunk| fused.get(&chunk.id).map(|(score, role)| RankedChunk {
            chunk: chunk.clone(),
            score: *score,
            role: best_role
                .get(&chunk.id)
                .map(|(_, role)| role.clone())
                .unwrap_or_else(|| role.clone()),
        }))
        .collect::<Vec<_>>())
}

fn cosine_similarity(left: &[f32], right: &[f32]) -> f64 {
    let mut dot = 0.0f64;
    let mut left_norm = 0.0f64;
    let mut right_norm = 0.0f64;
    for (left, right) in left.iter().zip(right) {
        dot += *left as f64 * *right as f64;
        left_norm += *left as f64 * *left as f64;
        right_norm += *right as f64 * *right as f64;
    }
    if left_norm == 0.0 || right_norm == 0.0 { 0.0 } else { dot / (left_norm.sqrt() * right_norm.sqrt()) }
}

fn fuse_ranked(
    lexical: Vec<RankedChunk>,
    semantic: Vec<RankedChunk>,
    max_candidates: usize,
) -> Vec<RankedChunk> {
    let mut fused: HashMap<String, RankedChunk> = HashMap::new();
    for candidate in lexical.into_iter().chain(semantic) {
        fused
            .entry(candidate.chunk.id.clone())
            .and_modify(|existing| {
                existing.score += candidate.score;
                if candidate.role.priority() < existing.role.priority() {
                    existing.role = candidate.role.clone();
                }
            })
            .or_insert(candidate);
    }
    let mut result = fused.into_values().collect::<Vec<_>>();
    result.sort_by(|left, right| right.score.total_cmp(&left.score).then_with(|| left.chunk.id.cmp(&right.chunk.id)));
    result.truncate(max_candidates);
    result
}

fn tokenize(text: &str) -> Vec<String> {
    let mut tokens = Vec::new();
    let mut latin = String::new();
    let mut cjk_run = Vec::new();
    let flush_latin = |tokens: &mut Vec<String>, latin: &mut String| {
        if !latin.is_empty() {
            tokens.push(latin.to_lowercase());
            latin.clear();
        }
    };
    let flush_cjk = |tokens: &mut Vec<String>, run: &mut Vec<char>| {
        if run.is_empty() { return; }
        for character in run.iter() { tokens.push(character.to_string()); }
        for pair in run.windows(2) { tokens.push(pair.iter().collect()); }
        run.clear();
    };
    for character in text.chars() {
        if is_cjk(character) {
            flush_latin(&mut tokens, &mut latin);
            cjk_run.push(character);
        } else if is_lexical_letter(character) {
            flush_cjk(&mut tokens, &mut cjk_run);
            latin.push(character);
        } else {
            flush_latin(&mut tokens, &mut latin);
            flush_cjk(&mut tokens, &mut cjk_run);
        }
    }
    flush_latin(&mut tokens, &mut latin);
    flush_cjk(&mut tokens, &mut cjk_run);
    tokens
}

fn is_cjk(character: char) -> bool {
    matches!(character as u32,
        0x3400..=0x4DBF | 0x4E00..=0x9FFF | 0xF900..=0xFAFF |
        0x3040..=0x30FF | 0xAC00..=0xD7AF)
}

/// 词法索引的「词内字符」。只认 ASCII 字母数字会把重音拉丁（`Café`）与西里尔
/// （`Привет`）当成分隔符整段丢弃，这些词就无法被检索到；CJK 在调用处先行
/// 分流，不会走到这里。
fn is_lexical_letter(character: char) -> bool {
    character.is_ascii_alphanumeric() || character == '_' || character.is_alphabetic()
}

fn source_to_wire(source: &reading_ai::ReadingSource) -> ReadingSourceWire {
    ReadingSourceWire {
        path: source.path.clone(),
        quote: source.quote.clone(),
        start: source.start.max(0) as usize,
        end: source.end.max(0) as usize,
        prefix: source.prefix.clone(),
        suffix: source.suffix.clone(),
        heading: source.heading.clone(),
        annotation_id: source.annotation_id.clone(),
        pdf: source.pdf.as_ref().map(|pdf| PdfAnchorWire {
            page: pdf.page.max(0) as usize,
            document_hash: pdf.document_hash.clone(),
            text_source: match pdf.text_source {
                reading_ai::PdfTextSource::Text => PdfTextSource::Text,
                reading_ai::PdfTextSource::Ocr => PdfTextSource::Ocr,
            },
            rects: pdf.rects.iter().map(|rect| PdfRectWire {
                x: rect.x,
                y: rect.y,
                width: rect.width,
                height: rect.height,
            }).collect(),
        }),
    }
}

fn scan_counts_for_library(conn: &Connection, library_id: &str) -> Result<LibraryScanCounts, String> {
    let mut statement = conn
        .prepare("SELECT status_json, format FROM documents WHERE library_id = ?1 AND active = 1")
        .map_err(|e| format!("准备知识库计数失败：{e}"))?;
    let rows = statement
        .query_map(params![library_id], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })
        .map_err(|e| format!("读取知识库计数失败：{e}"))?;
    let mut counts = default_counts();
    for row in rows {
        let (status_json, format) = row.map_err(|e| format!("读取知识库计数失败：{e}"))?;
        counts.discovered_files += 1;
        if format != "unsupported" { counts.supported_files += 1; }
        let status: DocumentStatus = json_parse(&status_json, "document status")?;
        match status {
            DocumentStatus::Ready => counts.processed_files += 1,
            DocumentStatus::Failed { .. }
            | DocumentStatus::Partial { .. }
            | DocumentStatus::Unsupported { .. } => counts.failed_files += 1,
            DocumentStatus::Pending | DocumentStatus::Extracting { .. } => {}
        }
    }
    Ok(counts)
}

fn scan_with_counts(scan: LibraryScanStatus, counts: LibraryScanCounts) -> LibraryScanStatus {
    match scan {
        LibraryScanStatus::Idle { .. } => LibraryScanStatus::Idle { counts },
        LibraryScanStatus::Scanning { .. } => LibraryScanStatus::Scanning { counts },
        LibraryScanStatus::Paused { reason, .. } => LibraryScanStatus::Paused { counts, reason },
        LibraryScanStatus::Ready { .. } => LibraryScanStatus::Ready { counts },
        LibraryScanStatus::Failed { error, retryable, .. } => LibraryScanStatus::Failed { counts, error, retryable },
    }
}

impl KnowledgeDb {






    pub fn open_path(path: &Path) -> Result<Self, String> {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("创建知识库目录失败：{e}"))?;
        }
        let conn = Connection::open(path).map_err(|e| format!("打开知识库 SQLite 失败：{e}"))?;
        conn.pragma_update(None, "foreign_keys", "ON")
            .map_err(|e| format!("启用 SQLite 外键失败：{e}"))?;
        conn.busy_timeout(std::time::Duration::from_secs(5))
            .map_err(|e| format!("设置 SQLite busy timeout 失败：{e}"))?;
        let mut db = Self { conn };
        db.init_schema()?;
        Ok(db)
    }

    pub fn open_in_memory() -> Result<Self, String> {
        let conn = Connection::open_in_memory().map_err(|e| format!("打开内存 SQLite 失败：{e}"))?;
        conn.pragma_update(None, "foreign_keys", "ON")
            .map_err(|e| format!("启用 SQLite 外键失败：{e}"))?;
        let mut db = Self { conn };
        db.init_schema()?;
        Ok(db)
    }

    fn init_schema(&mut self) -> Result<(), String> {
        self.conn
            .execute_batch(
                r#"
                PRAGMA journal_mode = WAL;
                PRAGMA synchronous = NORMAL;
                CREATE TABLE IF NOT EXISTS knowledge_meta (
                    key TEXT PRIMARY KEY NOT NULL,
                    value TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS libraries (
                    id TEXT PRIMARY KEY NOT NULL,
                    root TEXT NOT NULL UNIQUE,
                    name TEXT NOT NULL,
                    exclusions_json TEXT NOT NULL,
                    paused INTEGER NOT NULL DEFAULT 0,
                    scan_json TEXT NOT NULL,
                    scope_hash TEXT NOT NULL,
                    limits_json TEXT NOT NULL,
                    created_at INTEGER NOT NULL,
                    updated_at INTEGER NOT NULL
                );

                CREATE TABLE IF NOT EXISTS documents (
                    id TEXT PRIMARY KEY NOT NULL,
                    library_id TEXT NOT NULL REFERENCES libraries(id) ON DELETE CASCADE,
                    path TEXT NOT NULL,
                    name TEXT NOT NULL,
                    format TEXT NOT NULL,
                    hash TEXT NOT NULL,
                    extraction_version TEXT,
                    status_json TEXT NOT NULL,
                    source_kind TEXT NOT NULL DEFAULT 'unlabeled',
                    page_count INTEGER,
                    section_count INTEGER NOT NULL DEFAULT 0,
                    chunk_count INTEGER NOT NULL DEFAULT 0,
                    limits_json TEXT NOT NULL,
                    active INTEGER NOT NULL DEFAULT 1,
                    processed_pages INTEGER NOT NULL DEFAULT 0,
                    total_pages INTEGER,
                    issues_json TEXT NOT NULL DEFAULT '[]',
                    size_bytes INTEGER NOT NULL DEFAULT 0,
                    mtime_ns INTEGER NOT NULL DEFAULT 0,
                    UNIQUE(library_id, path)
                );

                CREATE TABLE IF NOT EXISTS segments (
                    document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
                    document_hash TEXT NOT NULL,
                    extraction_version TEXT NOT NULL,
                    id TEXT NOT NULL,
                    page INTEGER,
                    section_id TEXT,
                    text_source TEXT NOT NULL,
                    text TEXT NOT NULL,
                    locator_json TEXT NOT NULL,
                    pdf_rects_json TEXT NOT NULL,
                    PRIMARY KEY(document_id, document_hash, extraction_version, id)
                );

                CREATE TABLE IF NOT EXISTS sections (
                    document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
                    document_hash TEXT NOT NULL,
                    extraction_version TEXT NOT NULL,
                    id TEXT NOT NULL,
                    heading TEXT NOT NULL,
                    heading_path_json TEXT NOT NULL,
                    page_numbers_json TEXT NOT NULL,
                    PRIMARY KEY(document_id, document_hash, extraction_version, id)
                );

                CREATE TABLE IF NOT EXISTS chunks (
                    document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
                    document_hash TEXT NOT NULL,
                    extraction_version TEXT NOT NULL,
                    id TEXT NOT NULL,
                    section_id TEXT,
                    page INTEGER,
                    text TEXT NOT NULL,
                    locator_json TEXT NOT NULL,
                    PRIMARY KEY(document_id, document_hash, extraction_version, id)
                );

                CREATE TABLE IF NOT EXISTS page_meta (
                    document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
                    document_hash TEXT NOT NULL,
                    extraction_version TEXT NOT NULL,
                    page INTEGER NOT NULL,
                    status_json TEXT NOT NULL,
                    text_source TEXT NOT NULL,
                    rendered_text TEXT NOT NULL,
                    rendered_text_utf16_length INTEGER NOT NULL,
                    PRIMARY KEY(document_id, document_hash, extraction_version, page)
                );

                CREATE TABLE IF NOT EXISTS chunk_vectors (
                    document_id TEXT NOT NULL,
                    document_hash TEXT NOT NULL,
                    extraction_version TEXT NOT NULL,
                    chunk_id TEXT NOT NULL,
                    model_id TEXT NOT NULL,
                    model_revision TEXT NOT NULL,
                    dimension INTEGER NOT NULL,
                    vector BLOB NOT NULL,
                    PRIMARY KEY(document_id, document_hash, extraction_version, chunk_id, model_id, model_revision),
                    FOREIGN KEY(document_id) REFERENCES documents(id) ON DELETE CASCADE
                );

                -- FTS5 stores the normalized lexical stream.  The source
                -- text and UTF-16 locator remain in `chunks`; this table is
                -- only the durable keyword index used by BM25/rank fusion.
                CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(
                    chunk_key UNINDEXED,
                    document_id UNINDEXED,
                    document_hash UNINDEXED,
                    extraction_version UNINDEXED,
                    tokens,
                    tokenize = 'unicode61'
                );

                CREATE INDEX IF NOT EXISTS idx_documents_library_active
                    ON documents(library_id, active, path);
                CREATE INDEX IF NOT EXISTS idx_segments_current
                    ON segments(document_id, document_hash, extraction_version);
                CREATE INDEX IF NOT EXISTS idx_chunks_current
                    ON chunks(document_id, document_hash, extraction_version);
                "#,
            )
            .map_err(|e| format!("初始化知识库 SQLite schema 失败：{e}"))?;
        self.migrate_chunk_id_schema()?;
        self.invalidate_legacy_documents()?;
        Ok(())
    }

    fn invalidate_legacy_documents(&mut self) -> Result<(), String> {
        let documents = {
            let mut statement = self
                .conn
                .prepare(
                    "SELECT id, extraction_version FROM documents
                     WHERE active = 1 AND extraction_version IN ('oneomi-knowledge-extraction-v1', 'oneomi-knowledge-extraction-v2')",
                )
                .map_err(|e| format!("准备旧提取版本迁移失败：{e}"))?;
            let rows = statement
                .query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?)))
                .map_err(|e| format!("读取旧提取版本失败：{e}"))?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|e| format!("读取旧提取版本失败：{e}"))?;
            rows
        };
        if documents.is_empty() {
            return Ok(());
        }
        let transaction = self
            .conn
            .transaction()
            .map_err(|e| format!("开始旧提取版本迁移事务失败：{e}"))?;
        for (document_id, version) in documents {
            invalidate_legacy_extraction_tx(&transaction, &document_id, version.as_deref())?;
        }
        transaction
            .commit()
            .map_err(|e| format!("提交旧提取版本迁移失败：{e}"))
    }

    fn migrate_chunk_id_schema(&mut self) -> Result<(), String> {
        let version: Option<String> = self
            .conn
            .query_row(
                "SELECT value FROM knowledge_meta WHERE key = 'chunk_id_schema'",
                [],
                |row| row.get(0),
            )
            .optional()
            .map_err(|error| format!("读取知识库 schema 版本失败：{error}"))?;
        if version.as_deref() == Some("document-scoped-v2") {
            return Ok(());
        }
        let documents: Vec<(String, String, String)> = {
            let mut statement = self
                .conn
                .prepare(
                    "SELECT id, hash, extraction_version FROM documents
                     WHERE active = 1 AND extraction_version IS NOT NULL",
                )
                .map_err(|error| format!("读取 chunk schema migration 文档失败：{error}"))?;
            let rows = statement
                .query_map([], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                    ))
                })
                .map_err(|error| format!("读取 chunk schema migration 文档失败：{error}"))?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|error| format!("读取 chunk schema migration 文档失败：{error}"))?;
            rows
        };
        for (document_id, document_hash, extraction_version) in documents {
            let segments = load_segment_rows(
                &self.conn,
                &document_id,
                &document_hash,
                &extraction_version,
            )?;
            let transaction = self
                .conn
                .transaction()
                .map_err(|error| format!("开始 chunk schema migration 事务失败：{error}"))?;
            transaction
                .execute(
                    "DELETE FROM chunk_vectors WHERE document_id = ?1 AND document_hash = ?2 AND extraction_version = ?3",
                    params![document_id, document_hash, extraction_version],
                )
                .map_err(|error| format!("清理旧 chunk vectors 失败：{error}"))?;
            rebuild_chunks_tx(
                &transaction,
                &document_id,
                &document_hash,
                &extraction_version,
                &segments,
            )?;
            transaction
                .commit()
                .map_err(|error| format!("提交 chunk schema migration 失败：{error}"))?;
        }
        self.conn
            .execute(
                "INSERT INTO knowledge_meta(key, value) VALUES ('chunk_id_schema', 'document-scoped-v2')
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                [],
            )
            .map_err(|error| format!("保存 chunk schema migration 版本失败：{error}"))?;
        Ok(())
    }

    fn write_library(&self, library: &DbLibraryRow) -> Result<(), String> {
        let scan = json_string(&library.scan)?;
        let exclusions = json_string(&library.exclusions)?;
        let limits = json_string(&library.limits)?;
        let now = now_ms();
        self.conn
            .execute(
                "INSERT INTO libraries
                 (id, root, name, exclusions_json, paused, scan_json, scope_hash, limits_json, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?9)
                 ON CONFLICT(id) DO UPDATE SET
                   root=excluded.root, name=excluded.name, exclusions_json=excluded.exclusions_json,
                   paused=excluded.paused, scan_json=excluded.scan_json, scope_hash=excluded.scope_hash,
                   limits_json=excluded.limits_json, updated_at=excluded.updated_at",
                params![
                    library.id,
                    library.root,
                    library.name,
                    exclusions,
                    bool_i64(library.paused),
                    scan,
                    library.scope_version_hash,
                    limits,
                    now,
                ],
            )
            .map_err(|e| format!("保存知识库失败：{e}"))?;
        Ok(())
    }

    fn library_by_id(&self, id: &str) -> Result<DbLibraryRow, String> {
        let row = self
            .conn
            .query_row(
                "SELECT id, root, name, exclusions_json, paused, scan_json, scope_hash, limits_json
                 FROM libraries WHERE id = ?1",
                params![id],
                decode_library_row,
            )
            .optional()
            .map_err(|e| format!("读取知识库失败：{e}"))?
            .ok_or_else(|| format!("知识库不存在：{id}"))?;
        Ok(row)
    }

    fn all_libraries(&self) -> Result<Vec<DbLibraryRow>, String> {
        let mut statement = self
            .conn
            .prepare(
                "SELECT id, root, name, exclusions_json, paused, scan_json, scope_hash, limits_json
                 FROM libraries WHERE id <> ?1 ORDER BY name COLLATE NOCASE, id",
            )
            .map_err(|e| format!("准备知识库列表失败：{e}"))?;
        let rows = statement
            .query_map(params![INTERNAL_LIBRARY_ID], decode_library_row)
            .map_err(|e| format!("读取知识库列表失败：{e}"))?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("读取知识库列表失败：{e}"))
    }

    /// 仅供测试的便捷入口：扫描在调用方的临界区内完成。
    /// 生产命令走 `add_library_scanned`，把扫描移到全局 DB 锁之外。
    #[cfg(test)]
    fn add_library(
        &mut self,
        root: &str,
        name: &str,
        exclusions: Vec<String>,
    ) -> Result<Library, String> {
        validate_library_name(name)?;
        validate_exclusions(&exclusions)?;
        let canonical_root = canonical_root(root)?;
        let root_string = path_string(&canonical_root);
        let scan = scan_root(&root_string, &exclusions)?;
        self.add_library_scanned(&root_string, name, exclusions, scan)
    }

    fn add_library_scanned(
        &mut self,
        root_string: &str,
        name: &str,
        exclusions: Vec<String>,
        scan: ScanResult,
    ) -> Result<Library, String> {
        validate_library_name(name)?;
        validate_exclusions(&exclusions)?;
        let id = stable_id("lib", &[root_string]);
        if self
            .conn
            .query_row(
                "SELECT id FROM libraries WHERE root = ?1 AND id <> ?2",
                params![root_string, id],
                |row| row.get::<_, String>(0),
            )
            .optional()
            .map_err(|e| format!("检查重复知识库失败：{e}"))?
            .is_some()
        {
            return Err("该目录已经加入知识库".into());
        }
        let already_paused = self
            .conn
            .query_row("SELECT paused FROM libraries WHERE id = ?1", params![id], |row| {
                row.get::<_, i64>(0)
            })
            .optional()
            .map_err(|e| format!("读取已有知识库状态失败：{e}"))?
            .is_some_and(|value| value != 0);
        let library = DbLibraryRow {
            id: id.clone(),
            root: root_string.to_owned(),
            name: name.to_owned(),
            exclusions,
            // 🔴 `id` 由 root 派生，重复添加同一目录会命中同一个 id。
            // 若沿用 `paused: false`，用户手动暂停的库会被重新添加后悄悄
            // 恢复轮询。已有行沿用它自己的暂停状态。
            paused: already_paused,
            scan: if already_paused {
                LibraryScanStatus::Paused {
                    counts: scan_counts_for_library(&self.conn, &id)?,
                    reason: ScanPauseReason::User,
                }
            } else {
                LibraryScanStatus::Scanning {
                    counts: default_counts(),
                }
            },
            scope_version_hash: preview_scope_hash(&scan),
            limits: scan.limits.clone(),
        };
        self.write_library(&library)?;
        if !already_paused {
            self.sync_library_inner(&id, Ok(scan))?;
        }
        self.library_public(&id)
    }

    fn set_library(
        &mut self,
        id: &str,
        paused: bool,
        exclusions: Option<Vec<String>>,
    ) -> Result<Library, String> {
        validate_id(id, "library id", MAX_DOCUMENT_ID)?;
        if id == INTERNAL_LIBRARY_ID { return Err("内部当前文章缓存库不可由用户配置".into()); }
        let mut library = self.library_by_id(id)?;
        if let Some(next_exclusions) = exclusions {
            validate_exclusions(&next_exclusions)?;
            library.exclusions = next_exclusions;
        }
        library.paused = paused;
        if paused {
            let counts = scan_counts_for_library(&self.conn, id)?;
            library.scan = LibraryScanStatus::Paused {
                counts,
                reason: ScanPauseReason::User,
            };
            self.write_library(&library)?;
            return self.library_public(id);
        }
        library.scan = LibraryScanStatus::Scanning {
            counts: scan_counts_for_library(&self.conn, id)?,
        };
        self.write_library(&library)?;
        // 只落配置与 Scanning 状态；目录遍历由调用方在锁外完成后调用
        // `knowledge_sync_library`，避免恢复轮询时再次把扫描塞回临界区。
        self.library_public(id)
    }

    fn remove_library(&mut self, id: &str) -> Result<(), String> {
        validate_id(id, "library id", MAX_DOCUMENT_ID)?;
        if id == INTERNAL_LIBRARY_ID { return Err("内部当前文章缓存库不可移除".into()); }
        self.library_by_id(id)?;
        self.conn
            .execute(
                "DELETE FROM chunks_fts WHERE document_id IN (SELECT id FROM documents WHERE library_id = ?1)",
                params![id],
            )
            .map_err(|e| format!("清理知识库关键词索引失败：{e}"))?;
        self.conn
            .execute("DELETE FROM libraries WHERE id = ?1", params![id])
            .map_err(|e| format!("移除知识库失败：{e}"))?;
        Ok(())
    }

    /// 仅供测试的便捷入口：扫描在调用方的临界区内完成。
    /// 生产命令走 `library_scan_plan` + `sync_library_scanned` 两段式扫描。
    #[cfg(test)]
    fn sync_library(&mut self, id: &str) -> Result<Library, String> {
        validate_id(id, "library id", MAX_DOCUMENT_ID)?;
        if id == INTERNAL_LIBRARY_ID { return Err("内部当前文章缓存库不参与目录同步".into()); }
        let library = self.library_by_id(id)?;
        if library.paused {
            return self.library_public(id);
        }
        self.set_scan_state(id, LibraryScanStatus::Scanning {
            counts: scan_counts_for_library(&self.conn, id)?,
        })?;
        let scan = scan_root(&library.root, &library.exclusions);
        let scan = match scan {
            Ok(scan) => scan,
            // 只有扫描失败降级为 Failed 状态；落库/事务错误必须照旧上报。
            Err(error) => {
                let counts = scan_counts_for_library(&self.conn, id).unwrap_or_else(|_| default_counts());
                self.set_scan_state(
                    id,
                    LibraryScanStatus::Failed { counts, error, retryable: true },
                )?;
                return self.library_public(id);
            }
        };
        self.sync_library_inner(id, Ok(scan))?;
        self.library_public(id)
    }

    /// 🔴 短锁步骤 1：读出本次扫描需要的全部输入。调用方在锁外遍历并哈希，
    /// 再用 `sync_library_scanned` 短锁写回。
    fn library_scan_plan(&self, id: &str) -> Result<Option<LibraryScanPlan>, String> {
        validate_id(id, "library id", MAX_DOCUMENT_ID)?;
        if id == INTERNAL_LIBRARY_ID { return Ok(None); }
        let library = self.library_by_id(id)?;
        if library.paused { return Ok(None); }
        self.set_scan_state(id, LibraryScanStatus::Scanning {
            counts: scan_counts_for_library(&self.conn, id)?,
        })?;
        Ok(Some(LibraryScanPlan {
            id: library.id,
            root: library.root,
            exclusions: library.exclusions,
        }))
    }

    /// 库不存在或已暂停时不做任何扫描，直接返回对外状态。
    fn sync_library_without_scan(&mut self, id: &str) -> Result<Library, String> {
        validate_id(id, "library id", MAX_DOCUMENT_ID)?;
        if id == INTERNAL_LIBRARY_ID { return Err("内部当前文章缓存库不参与目录同步".into()); }
        self.library_by_id(id)?;
        self.library_public(id)
    }

    /// 扫描在锁外失败：落 Failed 状态并返回对外状态，与旧的同步语义一致。
    fn mark_library_scan_failed(&mut self, plan: &LibraryScanPlan, error: &str) -> Result<Library, String> {
        let counts = scan_counts_for_library(&self.conn, &plan.id).unwrap_or_else(|_| default_counts());
        self.set_scan_state(
            &plan.id,
            LibraryScanStatus::Failed {
                counts,
                error: error.to_owned(),
                retryable: true,
            },
        )?;
        self.library_public(&plan.id)
    }

    /// 🔴 短锁步骤 2：复核扫描计划仍然有效后落库。两把锁之间 root/exclusions
    /// 被改动就返回 `None` 让调用方丢弃这次扫描并重试，绝不用旧计划写库。
    fn sync_library_scanned(
        &mut self,
        plan: &LibraryScanPlan,
        scan: ScanResult,
    ) -> Result<Option<Library>, String> {
        let library = self.library_by_id(&plan.id)?;
        if library.paused
            || library.root != plan.root
            || library.exclusions != plan.exclusions
        {
            return Ok(None);
        }
        self.sync_library_inner(&plan.id, Ok(scan))?;
        Ok(Some(self.library_public(&plan.id)?))
    }

    fn sync_library_inner(&mut self, id: &str, scan: Result<ScanResult, String>) -> Result<(), String> {
        let scan = match scan {
            Ok(scan) => scan,
            Err(error) => {
                let counts = scan_counts_for_library(&self.conn, id).unwrap_or_else(|_| default_counts());
                self.set_scan_state(
                    id,
                    LibraryScanStatus::Failed {
                        counts,
                        error,
                        retryable: true,
                    },
                )?;
                return Ok(());
            }
        };
        let seen: HashSet<String> = scan
            .files
            .iter()
            .map(|file| path_string(&file.path))
            .collect();
        let transaction = self
            .conn
            .transaction()
            .map_err(|e| format!("开始知识库同步事务失败：{e}"))?;
        for file in &scan.files {
            let path = path_string(&file.path);
            let existing = transaction
                .query_row(
                    "SELECT id FROM documents WHERE library_id = ?1 AND path = ?2",
                    params![id, path],
                    |row| row.get::<_, String>(0),
                )
                .optional()
                .map_err(|e| format!("读取文档索引失败：{e}"))?;
            let document_id = existing.unwrap_or_else(|| stable_id("doc", &[id, &file.relative_path]));
            ensure_document_row_tx(&transaction, id, &document_id, file)?;
        }
        let mut statement = transaction
            .prepare("SELECT id, path FROM documents WHERE library_id = ?1 AND active = 1")
            .map_err(|e| format!("读取旧文档列表失败：{e}"))?;
        let stale = statement
            .query_map(params![id], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })
            .map_err(|e| format!("读取旧文档列表失败：{e}"))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("读取旧文档列表失败：{e}"))?;
        drop(statement);
        // 🔴 深度/文件数/字节数被截断，或有子目录读不出来时，seen 只代表
        //    “扫到的文件”，不代表“全部文件”。这时把未出现的文档标 stale
        //    等于静默把整个库踢出检索；只有完整扫描才能确认删除。
        if !scan.limits.truncated {
            for (document_id, path) in stale {
                if !seen.contains(&path) {
                    mark_document_stale_tx(&transaction, &document_id)?;
                }
            }
        }
        transaction
            .commit()
            .map_err(|e| format!("提交知识库同步事务失败：{e}"))?;
        let counts = scan_counts_for_library(&self.conn, id)?;
        let mut current = self.library_by_id(id)?;
        current.limits = scan.limits;
        current.scan = LibraryScanStatus::Ready { counts };
        self.write_library(&current)?;
        Ok(())
    }

    fn set_scan_state(&self, id: &str, state: LibraryScanStatus) -> Result<(), String> {
        let mut library = self.library_by_id(id)?;
        library.scan = state;
        self.write_library(&library)
    }

    fn refresh_library_scan_snapshot(&self, id: &str) -> Result<DbLibraryRow, String> {
        if id == INTERNAL_LIBRARY_ID { return self.library_by_id(id); }
        let mut library = self.library_by_id(id)?;
        let counts = scan_counts_for_library(&self.conn, id)?;
        let scan = scan_with_counts(library.scan.clone(), counts);
        if json_string(&scan)? == json_string(&library.scan)? {
            return Ok(library);
        }
        library.scan = scan;
        self.write_library(&library)?;
        // The full scope hash is computed outside the global DB mutex by the
        // public scope/retrieval boundary.  Keep the persisted advisory value
        // unchanged here rather than hashing every file while holding the lock.
        self.library_by_id(id)
    }

    fn library_public(&self, id: &str) -> Result<Library, String> {
        let row = self.refresh_library_scan_snapshot(id)?;
        Ok(Library {
            contract_version: KNOWLEDGE_CONTRACT_VERSION,
            id: row.id,
            root: row.root,
            name: row.name,
            exclusions: row.exclusions,
            paused: row.paused,
            scan: row.scan,
            scope_version_hash: row.scope_version_hash,
            limits: row.limits,
        })
    }

    fn libraries_public(&self) -> Result<Vec<Library>, String> {
        self.all_libraries()?
            .into_iter()
            .map(|row| {
                let row = self.refresh_library_scan_snapshot(&row.id)?;
                Ok(Library {
                    contract_version: KNOWLEDGE_CONTRACT_VERSION,
                    id: row.id,
                    root: row.root,
                    name: row.name,
                    exclusions: row.exclusions,
                    paused: row.paused,
                    scan: row.scan,
                    scope_version_hash: row.scope_version_hash,
                    limits: row.limits,
                })
            })
            .collect()
    }

    fn documents(&self, library_id: Option<&str>) -> Result<Vec<DocumentSummary>, String> {
        if let Some(id) = library_id {
            validate_id(id, "library id", MAX_DOCUMENT_ID)?;
            if id == INTERNAL_LIBRARY_ID { return Ok(Vec::new()); }
            self.library_by_id(id)?;
        }
        let sql = if library_id.is_some() {
            "SELECT id, library_id, path, name, format, hash, extraction_version, status_json,
                    source_kind, page_count, section_count, chunk_count, limits_json, active,
                    processed_pages, total_pages, issues_json
             FROM documents WHERE library_id = ?1 ORDER BY path COLLATE NOCASE, id"
        } else {
            "SELECT id, library_id, path, name, format, hash, extraction_version, status_json,
                    source_kind, page_count, section_count, chunk_count, limits_json, active,
                    processed_pages, total_pages, issues_json
             FROM documents WHERE library_id <> ?1 ORDER BY path COLLATE NOCASE, id"
        };
        let mut statement = self
            .conn
            .prepare(sql)
            .map_err(|e| format!("准备文档列表失败：{e}"))?;
        let rows = if let Some(id) = library_id {
            statement
                .query_map(params![id], decode_document_row)
                .map_err(|e| format!("读取文档列表失败：{e}"))?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|e| format!("读取文档列表失败：{e}"))?
        } else {
                statement
                .query_map(params![INTERNAL_LIBRARY_ID], decode_document_row)
                .map_err(|e| format!("读取文档列表失败：{e}"))?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|e| format!("读取文档列表失败：{e}"))?
        };
        Ok(rows.into_iter().map(|row| document_summary(&row)).collect())
    }

    fn pending_documents(&self) -> Result<Vec<DocumentSummary>, String> {
        let mut statement = self
            .conn
            .prepare(
                "SELECT documents.id, documents.library_id, documents.path, documents.name, documents.format,
                        documents.hash, documents.extraction_version, documents.status_json,
                        documents.source_kind, documents.page_count, documents.section_count, documents.chunk_count,
                        documents.limits_json, documents.active, documents.processed_pages, documents.total_pages,
                        documents.issues_json
                 FROM documents
                 JOIN libraries ON libraries.id = documents.library_id
                 WHERE documents.active = 1 AND libraries.paused = 0
                   AND (json_extract(documents.status_json, '$.kind') IN ('pending', 'extracting')
                    OR (json_extract(documents.status_json, '$.kind') IN ('failed', 'partial')
                        AND json_extract(documents.status_json, '$.retryable') = 1))
                 ORDER BY documents.path COLLATE NOCASE, documents.id",
            )
            .map_err(|e| format!("准备待提取文档列表失败：{e}"))?;
        let rows = statement
            .query_map([], decode_document_row)
            .map_err(|e| format!("读取待提取文档列表失败：{e}"))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("读取待提取文档列表失败：{e}"))?;
        Ok(rows.into_iter().map(|row| document_summary(&row)).collect())
    }

    fn ensure_internal_library(&mut self) -> Result<DbLibraryRow, String> {
        if let Ok(library) = self.library_by_id(INTERNAL_LIBRARY_ID) {
            return Ok(library);
        }
        // This root is a non-scanned sentinel. Explicit current files keep
        // their real absolute path in `documents`; the internal library never
        // follows or recursively scans this placeholder.
        let root = std::env::temp_dir().join("oneomi-knowledge-current-sources");
        let library = DbLibraryRow {
            id: INTERNAL_LIBRARY_ID.to_owned(),
            root: path_string(&root),
            name: INTERNAL_LIBRARY_NAME.to_owned(),
            exclusions: Vec::new(),
            paused: false,
            scan: LibraryScanStatus::Idle { counts: default_counts() },
            scope_version_hash: sha256_text(INTERNAL_LIBRARY_ID),
            limits: ScopeLimits::default(),
        };
        self.write_library(&library)?;
        Ok(library)
    }

    fn ensure_document(&mut self, path: &str) -> Result<DocumentSummary, String> {
        let candidate = canonical_file(path)?;
        let candidate_string = path_string(&candidate);
        let libraries = self.all_libraries()?;
        let mut selected: Option<DbLibraryRow> = None;
        for library in libraries {
            let root = PathBuf::from(&library.root);
            if paths::is_within(&root, &candidate) {
                let relative = candidate
                    .strip_prefix(&root)
                    .map_err(|_| "无法计算文档相对路径".to_string())?;
                let relative = normalize_relative(relative)?;
                if is_excluded(&relative, &library.exclusions) {
                    continue;
                }
                if selected.as_ref().map(|current| current.root.len()).unwrap_or(0) < library.root.len() {
                    selected = Some(library);
                }
            }
        }
        let (library, file) = if let Some(library) = selected {
            let file = scanned_file_for_path(&candidate, &library.root)?;
            (library, file)
        } else {
            let library = self.ensure_internal_library()?;
            let file = scanned_file_for_explicit_path(&candidate)?;
            (library, file)
        };
        let transaction = self
            .conn
            .transaction()
            .map_err(|e| format!("开始确保文档事务失败：{e}"))?;
        let document_id = transaction
            .query_row(
                "SELECT id FROM documents WHERE library_id = ?1 AND path = ?2",
                params![library.id, candidate_string],
                |row| row.get::<_, String>(0),
            )
            .optional()
            .map_err(|e| format!("读取文档身份失败：{e}"))?
            .unwrap_or_else(|| {
                if library.id == INTERNAL_LIBRARY_ID {
                    // 🔴 库外显式文档的相对路径只有文件名，两个不同目录下的同名
                    // 文件会派生同一个 document_id，后打开的那个会把前一个归档
                    // 并清空它的索引。库外文档改用完整绝对路径派生 id。
                    stable_id("doc", &[&library.id, &candidate_string])
                } else {
                    stable_id("doc", &[&library.id, &file.relative_path])
                }
            });
        ensure_document_row_tx(&transaction, &library.id, &document_id, &file)?;
        transaction
            .commit()
            .map_err(|e| format!("提交确保文档事务失败：{e}"))?;
        self.document_summary_by_id(&document_id)
    }

    fn set_document_source_kind(&mut self, document_id: &str, source_kind: SourceKind) -> Result<DocumentSummary, String> {
        validate_id(document_id, "document id", MAX_DOCUMENT_ID)?;
        self.document_row(document_id)?;
        self.conn
            .execute(
                "UPDATE documents SET source_kind = ?2 WHERE id = ?1",
                params![document_id, source_kind.as_str()],
            )
            .map_err(|e| format!("保存文档 sourceKind 失败：{e}"))?;
        self.document_summary_by_id(document_id)
    }

    fn read_document(&mut self, document_id: &str) -> Result<Document, String> {
        validate_id(document_id, "document id", MAX_DOCUMENT_ID)?;
        let mut row = self.document_row(document_id)?;
        if row.active {
            let current_path = PathBuf::from(&row.path);
            let disk_hash = match sha256_file(&current_path) {
                Ok(hash) => hash,
                Err(error) => {
                    mark_document_stale(&self.conn, document_id, &format!("source unavailable: {error}"))?;
                    row = self.document_row(document_id)?;
                    return self.document_detail(&row);
                }
            };
            // 不支持格式的文档不计算内容摘要（hash 为空），跳过磁盘比对避免
            // 每次打开都白白归档一次快照。
            if disk_hash != row.hash && !matches!(row.format, DocumentFormat::Unsupported) {
                // 🔴 内部「当前文件」库的 root 是不扫描的哨兵目录，库外文档永远
                // 不在它里面；走 scanned_file_for_path 的包含检查必然失败。
                let file = if row.library_id == INTERNAL_LIBRARY_ID {
                    scanned_file_for_explicit_path(&current_path)?
                } else {
                    scanned_file_for_path(&current_path, &library_root(&self.conn, &row.library_id)?)?
                };
                let transaction = self
                    .conn
                    .transaction()
                    .map_err(|e| format!("开始文档版本失效事务失败：{e}"))?;
                ensure_document_row_tx(&transaction, &row.library_id, document_id, &file)?;
                transaction
                    .commit()
                    .map_err(|e| format!("提交文档版本失效事务失败：{e}"))?;
                row = self.document_row(document_id)?;
            }
        }
        self.document_detail(&row)
    }

    fn fail_document(&mut self, document_id: &str, expected_hash: &str, error: &str) -> Result<DocumentSummary, String> {
        validate_id(document_id, "document id", MAX_DOCUMENT_ID)?;
        validate_hash(expected_hash, "document hash")?;
        validate_text(error, "提取错误", 4_000)?;
        let row = self.document_row(document_id)?;
        if row.hash != expected_hash {
            return Err(format!("文档版本已变化，拒绝写入失败状态：expected {expected_hash}, actual {}", row.hash));
        }
        let status = DocumentStatus::Failed {
            error: error.to_owned(),
            retryable: true,
        };
        self.conn
            .execute(
                "UPDATE documents SET status_json = ?2, issues_json = ?3 WHERE id = ?1",
                params![document_id, json_string(&status)?, json_string(&Vec::<ExtractionIssue>::new())?],
            )
            .map_err(|e| format!("保存文档失败状态失败：{e}"))?;
        self.document_summary_by_id(document_id)
    }

    fn upsert_document(&mut self, input: ExtractionUpsert) -> Result<DocumentSummary, String> {
        validate_extraction_upsert(&input)?;
        let row = self.document_row(&input.document_id)?;
        if !row.active {
            return Err("文档来源已移除，不能向历史快照写入新提取结果".into());
        }
        if row.hash != input.document_hash {
            return Err(format!(
                "文档版本不匹配，拒绝写入提取结果：expected {}, actual {}",
                input.document_hash, row.hash
            ));
        }
        let transaction = self
            .conn
            .transaction()
            .map_err(|e| format!("开始提取 upsert 事务失败：{e}"))?;
        for section in &input.sections {
            transaction
                .execute(
                    "INSERT INTO sections
                     (document_id, document_hash, extraction_version, id, heading, heading_path_json, page_numbers_json)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
                     ON CONFLICT(document_id, document_hash, extraction_version, id) DO UPDATE SET
                       heading=excluded.heading, heading_path_json=excluded.heading_path_json,
                       page_numbers_json=excluded.page_numbers_json",
                    params![
                        row.id,
                        input.document_hash,
                        input.extraction_version,
                        section.id,
                        section.heading,
                        json_string(&section.heading_path)?,
                        json_string(&section.page_numbers)?,
                    ],
                )
                .map_err(|e| format!("保存文档节失败：{e}"))?;
        }

        for segment in &input.segments {
            let locator = json_string(&segment.locator)?;
            let pdf_rects = json_string(&segment.pdf_rects)?;
            transaction
                .execute(
                    "INSERT INTO segments
                     (document_id, document_hash, extraction_version, id, page, section_id, text_source, text, locator_json, pdf_rects_json)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
                     ON CONFLICT(document_id, document_hash, extraction_version, id) DO UPDATE SET
                       page=excluded.page, section_id=excluded.section_id, text_source=excluded.text_source,
                       text=excluded.text, locator_json=excluded.locator_json, pdf_rects_json=excluded.pdf_rects_json",
                    params![
                        row.id,
                        input.document_hash,
                        input.extraction_version,
                        segment.id,
                        segment.page.map(|value| value as i64),
                        segment.section_id,
                        segment.text_source.as_str(),
                        segment.text,
                        locator,
                        pdf_rects,
                    ],
                )
                .map_err(|e| format!("保存提取片段失败：{e}"))?;
            let chunk_id = stable_id(
                "chunk",
                &[
                    &row.id,
                    &input.document_hash,
                    &input.extraction_version,
                    &segment.id,
                    &segment.locator.start.to_string(),
                    &segment.locator.end.to_string(),
                ],
            );
            transaction
                .execute(
                    "INSERT INTO chunks
                     (document_id, document_hash, extraction_version, id, section_id, page, text, locator_json)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
                     ON CONFLICT(document_id, document_hash, extraction_version, id) DO UPDATE SET
                       section_id=excluded.section_id, page=excluded.page, text=excluded.text,
                       locator_json=excluded.locator_json",
                    params![
                        row.id,
                        input.document_hash,
                        input.extraction_version,
                        chunk_id,
                        segment.section_id,
                        segment.page.map(|value| value as i64),
                        segment.text,
                        locator,
                    ],
                )
                .map_err(|e| format!("保存检索分块失败：{e}"))?;
        }

        let all_segments = load_segment_rows_tx(
            &transaction,
            &row.id,
            &input.document_hash,
            &input.extraction_version,
        )?;
        rebuild_chunks_tx(
            &transaction,
            &row.id,
            &input.document_hash,
            &input.extraction_version,
            &all_segments,
        )?;
        rebuild_page_meta_tx(
            &transaction,
            &row.id,
            &input.document_hash,
            &input.extraction_version,
            &all_segments,
            &input.issues,
        )?;
        let status = document_status_for_upsert(&input);
        let chunk_count: usize = transaction
            .query_row(
                "SELECT COUNT(*) FROM chunks
                 WHERE document_id = ?1 AND document_hash = ?2 AND extraction_version = ?3",
                params![row.id, input.document_hash, input.extraction_version],
                |row| row.get::<_, i64>(0),
            )
            .map_err(|e| format!("统计检索分块失败：{e}"))? as usize;
        let limits = document_limits_for_upsert(&input, chunk_count);
        let page_count = input.total_pages.or_else(|| {
            all_segments.iter().filter_map(|segment| segment.page).max()
        });
        let section_count: usize = transaction
            .query_row(
                "SELECT COUNT(*) FROM sections WHERE document_id = ?1 AND document_hash = ?2 AND extraction_version = ?3",
                params![row.id, input.document_hash, input.extraction_version],
                |value| value.get::<_, i64>(0),
            )
            .map_err(|e| format!("统计文档节失败：{e}"))? as usize;
        // `rebuild_chunks_tx` may split one long extraction segment into many
        // index chunks.  Count the persisted chunks rather than the submitted
        // segment rows so the chunk limit and DocumentSummary agree with the
        // actual FTS/vector workload.
        let chunk_count: usize = transaction
            .query_row(
                "SELECT COUNT(*) FROM chunks WHERE document_id = ?1 AND document_hash = ?2 AND extraction_version = ?3",
                params![row.id, input.document_hash, input.extraction_version],
                |value| value.get::<_, i64>(0),
            )
            .map_err(|e| format!("统计检索分块失败：{e}"))?
            .max(0) as usize;
        transaction
            .execute(
                "UPDATE documents SET extraction_version = ?2, status_json = ?3, limits_json = ?4,
                    page_count = ?5, section_count = ?6, chunk_count = ?7, processed_pages = ?8,
                    total_pages = ?9, issues_json = ?10, active = 1
                 WHERE id = ?1",
                params![
                    row.id,
                    input.extraction_version,
                    json_string(&status)?,
                    json_string(&limits)?,
                    page_count.map(|value| value as i64),
                    section_count as i64,
                    chunk_count as i64,
                    input.processed_pages as i64,
                    input.total_pages.map(|value| value as i64),
                    json_string(&input.issues)?,
                ],
            )
            .map_err(|e| format!("保存文档提取状态失败：{e}"))?;
        transaction
            .commit()
            .map_err(|e| format!("提交提取 upsert 事务失败：{e}"))?;
        self.document_summary_by_id(&row.id)
    }

    fn document_detail(&self, row: &DbDocumentRow) -> Result<Document, String> {
        let extraction_version = row.extraction_version.clone();
        let mut pages = Vec::new();
        let mut sections = Vec::new();
        let mut chunks = Vec::new();
        if let Some(version) = &extraction_version {
            let segments = load_segment_rows(&self.conn, &row.id, &row.hash, version)?;
            let mut segments_by_page: BTreeMap<usize, Vec<ExtractionSegment>> = BTreeMap::new();
            for segment in &segments {
                if let Some(page) = segment.page {
                    segments_by_page.entry(page).or_default().push(segment.clone());
                }
            }
            let page_rows = load_page_meta(&self.conn, &row.id, &row.hash, version)?;
            for page_meta in page_rows {
                pages.push(PageExtractionSnapshot {
                    page: page_meta.page,
                    extraction_version: version.clone(),
                    status: page_meta.status,
                    text_source: page_meta.text_source,
                    rendered_text: page_meta.rendered_text,
                    rendered_text_utf16_length: page_meta.rendered_text_utf16_length,
                    segments: segments_by_page.remove(&page_meta.page).unwrap_or_default(),
                });
            }
            let mut section_rows = self
                .conn
                .prepare(
                    "SELECT id, heading, heading_path_json, page_numbers_json
                     FROM sections WHERE document_id = ?1 AND document_hash = ?2 AND extraction_version = ?3
                     ORDER BY rowid",
                )
                .map_err(|e| format!("准备文档节详情失败：{e}"))?;
            let section_values = section_rows
                .query_map(params![row.id, row.hash, version], |value| {
                    Ok((
                        value.get::<_, String>(0)?,
                        value.get::<_, String>(1)?,
                        value.get::<_, String>(2)?,
                        value.get::<_, String>(3)?,
                    ))
                })
                .map_err(|e| format!("读取文档节详情失败：{e}"))?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|e| format!("读取文档节详情失败：{e}"))?;
            for (id, heading, heading_path_json, page_numbers_json) in section_values {
                let section_segments: Vec<&ExtractionSegment> = segments
                    .iter()
                    .filter(|segment| segment.section_id.as_deref() == Some(id.as_str()))
                    .collect();
                let rendered_text = join_segment_texts(section_segments.iter().copied());
                let status = section_status(&section_segments, &row.issues);
                let range = section_segments.iter().fold(None, |range: Option<TextRange>, segment| {
                    Some(match range {
                        Some(current) => TextRange {
                            start: current.start.min(segment.locator.start),
                            end: current.end.max(segment.locator.end),
                        },
                        None => TextRange {
                            start: segment.locator.start,
                            end: segment.locator.end,
                        },
                    })
                }).unwrap_or(TextRange { start: 0, end: 0 });
                sections.push(SectionExtractionSnapshot {
                    id,
                    heading,
                    heading_path: json_parse(&heading_path_json, "section headingPath")?,
                    page_numbers: json_parse(&page_numbers_json, "section pageNumbers")?,
                    extraction_version: version.clone(),
                    status,
                    rendered_text_utf16_length: utf16_len(&rendered_text),
                    rendered_text,
                    range,
                });
            }
            chunks = load_chunk_rows(&self.conn, &row.id, &row.hash, version)?
                .into_iter()
                .map(chunk_public)
                .collect();
        }
        Ok(Document {
            contract_version: KNOWLEDGE_CONTRACT_VERSION,
            id: row.id.clone(),
            path: row.path.clone(),
            name: row.name.clone(),
            format: row.format.clone(),
            hash: row.hash.clone(),
            source_kind: row.source_kind.clone(),
            extraction_version,
            status: row.status.clone(),
            pages,
            sections,
            chunks,
            limits: row.limits.clone(),
        })
    }

    fn store_chunk_vectors(
        &mut self,
        document_id: &str,
        document_hash: &str,
        extraction_version: &str,
        model_id: &str,
        model_revision: &str,
        vectors: &[(String, Vec<f32>)],
    ) -> Result<(), String> {
        validate_id(document_id, "document id", MAX_DOCUMENT_ID)?;
        validate_hash(document_hash, "document hash")?;
        validate_text(extraction_version, "extractionVersion", MAX_EXTRACTION_VERSION)?;
        validate_text(model_id, "model id", 256)?;
        validate_text(model_revision, "model revision", 256)?;
        if vectors.len() > MAX_SEGMENTS_PER_UPSERT {
            return Err(format!("向量不能超过 {MAX_SEGMENTS_PER_UPSERT} 条"));
        }
        let document = self.document_row(document_id)?;
        if !document.active || document.hash != document_hash || document.extraction_version.as_deref() != Some(extraction_version) {
            return Err("向量写入的文档版本不是当前活动版本".into());
        }
        let transaction = self
            .conn
            .transaction()
            .map_err(|e| format!("开始向量事务失败：{e}"))?;
        for (chunk_id, vector) in vectors {
            validate_id(chunk_id, "chunk id", 256)?;
            if vector.is_empty() || vector.len() > 4096 || vector.iter().any(|value| !value.is_finite()) {
                return Err(format!("chunk {chunk_id} 的向量维度或数值无效"));
            }
            let exists: Option<i64> = transaction
                .query_row(
                    "SELECT 1 FROM chunks WHERE document_id = ?1 AND document_hash = ?2
                     AND extraction_version = ?3 AND id = ?4",
                    params![document_id, document_hash, extraction_version, chunk_id],
                    |row| row.get(0),
                )
                .optional()
                .map_err(|e| format!("校验向量 chunk 失败：{e}"))?;
            if exists.is_none() {
                return Err(format!("向量引用了不存在的 chunk：{chunk_id}"));
            }
            let mut bytes = Vec::with_capacity(vector.len() * 4);
            for value in vector { bytes.extend_from_slice(&value.to_le_bytes()); }
            transaction
                .execute(
                    "INSERT INTO chunk_vectors
                     (document_id, document_hash, extraction_version, chunk_id, model_id, model_revision, dimension, vector)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
                     ON CONFLICT(document_id, document_hash, extraction_version, chunk_id, model_id, model_revision)
                     DO UPDATE SET dimension=excluded.dimension, vector=excluded.vector",
                    params![
                        document_id,
                        document_hash,
                        extraction_version,
                        chunk_id,
                        model_id,
                        model_revision,
                        vector.len() as i64,
                        bytes,
                    ],
                )
                .map_err(|e| format!("保存 chunk 向量失败：{e}"))?;
        }
        transaction.commit().map_err(|e| format!("提交向量事务失败：{e}"))
    }

    fn document_summary_by_id(&self, id: &str) -> Result<DocumentSummary, String> {
        Ok(document_summary(&self.document_row(id)?))
    }

    fn document_row(&self, id: &str) -> Result<DbDocumentRow, String> {
        self.conn
            .query_row(
                "SELECT id, library_id, path, name, format, hash, extraction_version, status_json,
                        source_kind, page_count, section_count, chunk_count, limits_json, active,
                        processed_pages, total_pages, issues_json
                 FROM documents WHERE id = ?1",
                params![id],
                decode_document_row,
            )
            .optional()
            .map_err(|e| format!("读取文档失败：{e}"))?
            .ok_or_else(|| format!("文档不存在：{id}"))
    }

    fn scope_manifest(&self, library_ids: &[String], source_path: Option<&str>) -> Result<ScopeManifest, String> {
        let mut ids = library_ids.to_vec();
        ids.sort();
        ids.dedup();
        if ids.is_empty() && source_path.is_none() {
            return Err("至少选择一个知识库".into());
        }
        let mut lines = Vec::new();
        for id in ids {
            if id == INTERNAL_LIBRARY_ID { return Err("内部当前文章缓存库不能作为检索 scope".into()); }
            let library = self.library_by_id(&id)?;
            lines.push(ScopeManifestLine::Static(format!(
                "library\t{}\t{}\t{}\t{}\t{}\t{}",
                library.id,
                library.root,
                library.exclusions.join("\u{1f}"),
                bool_i64(library.paused),
                json_string(&library.scan)?,
                json_string(&library.limits)?,
            )));
            let mut docs = self
                .conn
                .prepare(
                    "SELECT id, path, hash, COALESCE(extraction_version, ''), format, source_kind, active,
                            status_json, limits_json, processed_pages, total_pages, issues_json
                     FROM documents WHERE library_id = ?1 ORDER BY id",
                )
                .map_err(|e| format!("准备 scope 文档失败：{e}"))?;
            let values = docs
                .query_map(params![library.id], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                        row.get::<_, String>(3)?,
                        row.get::<_, String>(4)?,
                        row.get::<_, String>(5)?,
                        row.get::<_, i64>(6)?,
                        row.get::<_, String>(7)?,
                        row.get::<_, String>(8)?,
                        row.get::<_, i64>(9)?,
                        row.get::<_, Option<i64>>(10)?,
                        row.get::<_, String>(11)?,
                    ))
                })
                .map_err(|e| format!("读取 scope 文档失败：{e}"))?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|e| format!("读取 scope 文档失败：{e}"))?;
            for (doc_id, path, hash, version, format, source_kind, active, status, limits, processed_pages, total_pages, issues) in values {
                let prefix = format!(
                    "document\t{doc_id}\t{path}\t{hash}\t{version}\t{format}\t{source_kind}\t{active}\tstatus:{status}\tlimits:{limits}\tprocessed:{processed_pages}\ttotal:{}\tissues:{issues}\tdisk:",
                    total_pages.unwrap_or_default()
                );
                lines.push(ScopeManifestLine::Disk {
                    prefix,
                    path: path.clone(),
                    fingerprint: scope_file_fingerprint(Path::new(&path)),
                });
            }
        }
        if let Some(path) = source_path {
            let source = canonical_file(path)?;
            let source_path_string = path_string(&source);
            lines.push(ScopeManifestLine::Disk {
                prefix: format!("source\t{}\t", source_path_string),
                path: source_path_string.clone(),
                fingerprint: scope_file_fingerprint(&source),
            });
            let current: Option<(String, String, Option<String>, String, i64, String, String, i64, Option<i64>, String)> = self
                .conn
                .query_row(
                    "SELECT id, hash, extraction_version, source_kind, active, status_json, limits_json,
                            processed_pages, total_pages, issues_json
                     FROM documents WHERE path = ?1 ORDER BY id LIMIT 1",
                    params![source_path_string],
                    |row| Ok((
                        row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?,
                        row.get(5)?, row.get(6)?, row.get(7)?, row.get(8)?, row.get(9)?
                    )),
                )
                .optional()
                .map_err(|e| format!("读取当前文章 scope 版本失败：{e}"))?;
            if let Some((id, indexed_hash, extraction_version, source_kind, active, status, limits, processed_pages, total_pages, issues)) = current {
                lines.push(ScopeManifestLine::Static(format!(
                    "source-index\t{id}\t{indexed_hash}\t{}\t{source_kind}\t{active}\tstatus:{status}\tlimits:{limits}\tprocessed:{processed_pages}\ttotal:{}\tissues:{issues}",
                    extraction_version.unwrap_or_default(),
                    total_pages.unwrap_or_default()
                )));
            }
        }
        Ok(ScopeManifest { lines })
    }

    fn scope_hash_for(&self, library_ids: &[String], source_path: Option<&str>) -> Result<String, String> {
        hash_scope_manifest(&self.scope_manifest(library_ids, source_path)?)
    }

    fn scope_hash(&self, source_path: Option<&str>, library_ids: &[String]) -> Result<String, String> {
        if let Some(path) = source_path {
            validate_path_input(path, "source path")?;
        }
        self.scope_hash_for(library_ids, source_path)
    }

    #[cfg(test)]
    fn retrieve_request(&self, request: &RetrievalRequest) -> Result<RetrievalPacket, String> {
        self.retrieve_request_with_scope(request, None)
    }

    fn retrieve_request_with_scope(
        &self,
        request: &RetrievalRequest,
        scope_hash: Option<&str>,
    ) -> Result<RetrievalPacket, String> {
        self.validate_retrieval_request(request, scope_hash)?;
        self.retrieve_with_queries_and_vectors(request, Vec::new(), None, scope_hash)
    }

    #[cfg(test)]
    fn retrieve_with_vectors(
        &self,
        request: &RetrievalRequest,
        query_vectors: &[Vec<f32>],
    ) -> Result<RetrievalPacket, String> {
        self.retrieve_with_vectors_with_scope(request, query_vectors, None)
    }

    #[cfg(test)]
    fn retrieve_with_vectors_with_scope(
        &self,
        request: &RetrievalRequest,
        query_vectors: &[Vec<f32>],
        scope_hash: Option<&str>,
    ) -> Result<RetrievalPacket, String> {
        self.retrieve_with_vectors_and_queries_scoped(request, &[], query_vectors, scope_hash)
    }

    fn retrieve_with_vectors_and_queries_scoped(
        &self,
        request: &RetrievalRequest,
        extra_queries: &[String],
        query_vectors: &[Vec<f32>],
        scope_hash: Option<&str>,
    ) -> Result<RetrievalPacket, String> {
        self.validate_retrieval_request(request, scope_hash)?;
        if !matches!(request.retrieval.method, RetrievalMethod::Semantic | RetrievalMethod::Hybrid) {
            return Err("只有 semantic/hybrid 检索可以携带 query vectors".into());
        }
        let expected = build_query_specs(request).len() + extra_queries.len();
        if query_vectors.len() != expected {
            return Err(format!("query vectors 数量必须是 {expected}"));
        }
        for vector in query_vectors {
            if vector.is_empty() || vector.iter().any(|value| !value.is_finite()) {
                return Err("query vector 维度或数值无效".into());
            }
        }
        self.retrieve_with_queries_and_vectors(request, extra_queries.to_vec(), Some(query_vectors), scope_hash)
    }

    fn refine_request_with_scope(
        &self,
        request: &RetrievalRequest,
        extra_queries: &[String],
        scope_hash: Option<&str>,
    ) -> Result<RetrievalPacket, String> {
        self.validate_retrieval_request(request, scope_hash)?;
        if extra_queries.len() > 32 {
            return Err("补检查询不能超过 32 条".into());
        }
        for query in extra_queries {
            validate_text(query, "补检查询", 2_000)?;
        }
        self.retrieve_with_queries_and_vectors(request, extra_queries.to_vec(), None, scope_hash)
    }

    fn validate_retrieval_request(&self, request: &RetrievalRequest, scope_hash: Option<&str>) -> Result<(), String> {
        if request.contract_version != KNOWLEDGE_CONTRACT_VERSION {
            return Err(format!("不支持的知识库 contractVersion：{}", request.contract_version));
        }
        validate_id(&request.request_id, "requestId", MAX_REQUEST_ID)?;
        validate_source_wire(&request.source, matches!(request.mode, RetrievalMode::Document))?;
        validate_text(&request.understanding, "understanding", 32_000)?;
        if request.library_ids.len() > 64 {
            return Err("libraryIds 不能超过 64 个".into());
        }
        for id in &request.library_ids {
            validate_id(id, "library id", MAX_DOCUMENT_ID)?;
            self.library_by_id(id)?;
        }
        validate_hash(&request.scope_version_hash, "scopeVersionHash")?;
        if let Some(hash) = &request.source_version.document_hash {
            validate_hash(hash, "sourceVersion.documentHash")?;
        }
        if let Some(version) = &request.source_version.extraction_version {
            validate_text(version, "sourceVersion.extractionVersion", MAX_EXTRACTION_VERSION)?;
        }
        if request.budget.max_app_calls != 2 {
            return Err("budget.maxAppCalls 必须是 2".into());
        }
        if request.budget.first_round_input_tokens == 0
            || request.budget.cumulative_input_tokens < request.budget.first_round_input_tokens
            || request.budget.cumulative_input_tokens > 128_000
        {
            return Err("budget token 范围无效".into());
        }
        if request.retrieval.max_candidates == 0 || request.retrieval.max_candidates > MAX_CANDIDATES {
            return Err(format!("maxCandidates 必须在 1..={MAX_CANDIDATES} 之间"));
        }
        if request.retrieval.max_evidence == 0 || request.retrieval.max_evidence > MAX_EVIDENCE {
            return Err(format!("maxEvidence 必须在 1..={MAX_EVIDENCE} 之间"));
        }
        let actual_scope = match scope_hash {
            Some(value) => value.to_owned(),
            None => self.scope_hash(Some(&request.source.path), &request.library_ids)?,
        };
        if actual_scope != request.scope_version_hash {
            return Err(format!(
                "scopeVersionHash 不匹配：expected {}, actual {}",
                request.scope_version_hash, actual_scope
            ));
        }
        if let Some(expected_hash) = &request.source_version.document_hash {
            let actual_hash = sha256_file(&canonical_file(&request.source.path)?)?;
            if expected_hash != &actual_hash {
                return Err(format!(
                    "sourceVersion.documentHash 不匹配：expected {}, actual {}",
                    expected_hash, actual_hash
                ));
            }
        }
        if let Some(document) = self.current_document_for_path(&request.source.path)? {
            if let Some(expected_version) = &request.source_version.extraction_version {
                if document.extraction_version.as_deref() != Some(expected_version.as_str()) {
                    return Err(format!(
                        "sourceVersion.extractionVersion 不匹配：expected {}, actual {}",
                        expected_version,
                        document.extraction_version.clone().unwrap_or_default()
                    ));
                }
            }
            if !request.source.quote.is_empty() {
                if matches!(document.status, DocumentStatus::Ready | DocumentStatus::Partial { .. })
                    && !self.source_matches_document(&document, &request.source)?
                {
                    return Err("source quote/UTF-16 locator 未在当前文档快照中找到，拒绝使用客户端伪造片段".into());
                }
            }
        }
        if let Some(focus_section_id) = &request.focus_section_id {
            if !matches!(request.mode, RetrievalMode::Document) {
                return Err("focusSectionId 只允许 document 模式".into());
            }
            validate_id(focus_section_id, "focusSectionId", 256)?;
            let document = self
                .current_document_for_path(&request.source.path)?
                .ok_or_else(|| "focusSectionId 需要当前文章已有提取快照".to_string())?;
            if let Some(expected_hash) = &request.source_version.document_hash {
                if &document.hash != expected_hash {
                    return Err("focusSectionId 的当前文章版本与 sourceVersion 不一致".into());
                }
            }
            if let Some(expected_version) = &request.source_version.extraction_version {
                if document.extraction_version.as_deref() != Some(expected_version.as_str()) {
                    return Err("focusSectionId 的 extractionVersion 与当前文章不一致".into());
                }
            }
            if !matches!(document.status, DocumentStatus::Ready | DocumentStatus::Partial { .. })
                || !self.focus_section_has_text(&document, focus_section_id)?
            {
                return Err("focusSectionId 不属于当前文章版本或 section 正文为空".into());
            }
        }
        Ok(())
    }

    fn retrieve_with_queries_and_vectors(
        &self,
        request: &RetrievalRequest,
        extra_queries: Vec<String>,
        query_vectors: Option<&[Vec<f32>]>,
        scope_hash: Option<&str>,
    ) -> Result<RetrievalPacket, String> {
        let source_hash = match &request.source_version.document_hash {
            Some(hash) => hash.clone(),
            None if scope_hash.is_none() => sha256_file(&canonical_file(&request.source.path)?)?,
            None => String::new(),
        };
        let mut queries = build_query_specs(request);
        for query in extra_queries {
            queries.push(QuerySpec {
                text: query,
                role: EvidenceRole::Supplement,
            });
        }
        let query_texts: Vec<String> = queries.iter().map(|query| query.text.clone()).collect();
        let mut docs = self.selected_documents(&request.library_ids)?;
        let mut gaps = Vec::new();
        let mut extraction_gaps = Vec::new();
        // 🔴 extraction_gaps 与 docs 不是同一集合（还含「当前文章尚未入库」这类
        // 不对应任何已选文档的条目），按数量比较会把集合不同误判成 notReady/partial。
        // 逐条记录缺口归属的文档，按集合语义判断覆盖状态。
        let mut extraction_gap_documents: HashSet<String> = HashSet::new();
        let mut fresh_docs = Vec::with_capacity(docs.len());
        for document in docs {
            let disk_hash = if scope_hash.is_some() {
                // `with_verified_scope` already hashed and fingerprint-checked
                // every selected file immediately before entering this lock.
                document.hash.clone()
            } else if Path::new(&document.path).is_file() {
                sha256_file(Path::new(&document.path))?
            } else {
                String::new()
            };
            if disk_hash.is_empty() {
                extraction_gap_documents.insert(document.id.clone());
                extraction_gaps.push(CoverageGap::NotExtracted {
                    document_id: document.id.clone(),
                    detail: "知识库文件已删除，等待同步后移除旧索引".into(),
                });
            } else if disk_hash != document.hash {
                extraction_gap_documents.insert(document.id.clone());
                extraction_gaps.push(CoverageGap::VersionMismatch {
                    expected: document.hash.clone(),
                    actual: disk_hash,
                    detail: "知识库文件已修改，等待同步后建立新索引".into(),
                });
            } else {
                fresh_docs.push(document);
            }
        }
        docs = fresh_docs;
        let mut source_evidence = None;
        match self.current_document_for_path(&request.source.path)? {
            Some(document) if document.hash == source_hash => {
                if !docs.iter().any(|item| item.id == document.id) {
                    docs.push(document.clone());
                }
                if !request.source.quote.is_empty()
                    && matches!(document.status, DocumentStatus::Ready | DocumentStatus::Partial { .. })
                {
                    source_evidence = self.source_evidence_from_document(&document, &request.source)?;
                    if source_evidence.is_none() {
                        extraction_gap_documents.insert(document.id.clone());
                        extraction_gaps.push(CoverageGap::NotExtracted {
                            document_id: document.id.clone(),
                            detail: "当前文章 quote/UTF-16 locator 未在提取快照中定位".into(),
                        });
                    }
                }
            }
            Some(document) => {
                extraction_gap_documents.insert(document.id.clone());
                extraction_gaps.push(CoverageGap::VersionMismatch {
                expected: source_hash.clone(),
                actual: document.hash.clone(),
                detail: "当前文章磁盘版本与索引版本不一致，不能混用旧快照".into(),
            })
            },
            None => extraction_gaps.push(CoverageGap::NotExtracted {
                document_id: stable_id("source-doc", &[&request.source.path]),
                detail: "当前文章尚未加入本地提取索引".into(),
            }),
        }
        let mut ready_pages = 0usize;
        let mut total_pages = 0usize;
        let mut ready_sections = 0usize;
        let mut total_sections = 0usize;
        for doc in &docs {
            if !matches!(doc.status, DocumentStatus::Ready) {
                extraction_gap_documents.insert(doc.id.clone());
            }
            match &doc.status {
                DocumentStatus::Ready => {}
                DocumentStatus::Unsupported { .. } => extraction_gaps.push(CoverageGap::Unsupported {
                    document_id: doc.id.clone(),
                    detail: "文件格式暂不支持全文提取".into(),
                }),
                DocumentStatus::Pending | DocumentStatus::Extracting { .. } => {
                    extraction_gaps.push(CoverageGap::NotExtracted {
                        document_id: doc.id.clone(),
                        detail: "文档尚未完成提取".into(),
                    })
                }
                DocumentStatus::Partial { detail, .. } => extraction_gaps.push(CoverageGap::NotExtracted {
                    document_id: doc.id.clone(),
                    detail: detail.clone(),
                }),
                DocumentStatus::Failed { error, .. } => extraction_gaps.push(CoverageGap::NotExtracted {
                    document_id: doc.id.clone(),
                    detail: error.clone(),
                }),
            }
            ready_pages += if matches!(doc.status, DocumentStatus::Ready) {
                doc.page_count.unwrap_or(0)
            } else {
                0
            };
            total_pages += doc.page_count.unwrap_or(0);
            ready_sections += if matches!(doc.status, DocumentStatus::Ready) {
                doc.section_count
            } else {
                0
            };
            total_sections += doc.section_count;
        }

        let mut evidence = Vec::new();
        if let Some(source_evidence) = source_evidence {
            evidence.push(source_evidence);
        }
        if docs.is_empty() {
            for library_id in &request.library_ids {
                gaps.push(RetrievalGap::NoIndex {
                    library_id: library_id.clone(),
                    detail: "知识库没有可检索文档".into(),
                });
            }
            if request.library_ids.is_empty() {
                gaps.push(RetrievalGap::NoIndex {
                    library_id: "source".into(),
                    detail: "当前文章没有可检索提取快照".into(),
                });
            }
        }
        let chunks = self.load_selected_chunks(&docs)?;
        let focus_document_id = request.focus_section_id.as_ref().and_then(|_| {
            canonical_file(&request.source.path)
                .ok()
                .and_then(|path| {
                    let path = path_string(&path);
                    docs.iter().find(|document| document.path == path).map(|document| document.id.clone())
                })
        });
        let focus_chunk_ids = request
            .focus_section_id
            .as_deref()
            .map(|focus_section_id| {
                chunks
                    .iter()
                    .filter(|chunk| {
                        chunk.section_id.as_deref() == Some(focus_section_id)
                            && focus_document_id.as_deref() == Some(chunk.document_id.as_str())
                    })
                    .map(|chunk| chunk.id.clone())
                    .collect::<HashSet<_>>()
            })
            .unwrap_or_default();
        let mut lexical = lexical_rank(&self.conn, &chunks, &queries, request.retrieval.max_candidates)?;
        let semantic_requested = matches!(request.retrieval.method, RetrievalMethod::Semantic | RetrievalMethod::Hybrid);
        let mut semantic_available = false;
        if semantic_requested {
            if let Some(vectors) = query_vectors {
                let semantic = semantic_rank(
                    &self.conn,
                    &chunks,
                    &queries,
                    vectors,
                    embedding::EMBEDDING_MODEL_ID,
                    embedding::EMBEDDING_MODEL_REVISION,
                    request.retrieval.max_candidates,
                )?;
                semantic_available = true;
                lexical = fuse_ranked(lexical, semantic, request.retrieval.max_candidates);
                if lexical.is_empty() {
                    gaps.push(RetrievalGap::NoIndex {
                        library_id: "semantic".into(),
                        detail: "embedding provider 已返回向量，但当前版本没有可用 chunk vector".into(),
                    });
                }
            }
        }
        if !focus_chunk_ids.is_empty() {
            let mut focused = chunks
                .iter()
                .filter(|chunk| focus_chunk_ids.contains(&chunk.id))
                .cloned()
                .map(|chunk| RankedChunk {
                    chunk,
                    score: 1_000_000.0,
                    role: EvidenceRole::CurrentClaim,
                })
                .collect::<Vec<_>>();
            let focused_ids = focus_chunk_ids.clone();
            focused.extend(lexical.into_iter().filter(|candidate| !focused_ids.contains(&candidate.chunk.id)));
            lexical = focused;
        }
        if semantic_requested && !semantic_available {
            gaps.push(RetrievalGap::NoIndex {
                library_id: "semantic".into(),
                detail: "本地 semantic provider 尚未就绪；当前 packet 的语义覆盖为 notReady，未生成伪向量".into(),
            });
        }
        let no_ranked_candidates = lexical.is_empty();
        let budget = request
            .budget
            .first_round_input_tokens
            .min(request.budget.cumulative_input_tokens)
            .saturating_sub(TOKEN_BUDGET_RESERVE);
        let mut budget_exhausted = false;
        if evidence.first().map(estimate_evidence_tokens).unwrap_or(0) > budget {
            evidence.remove(0);
            budget_exhausted = true;
            gaps.push(RetrievalGap::Budget {
                detail: "当前文章选区证据本身超过首轮应用可见预算，未纳入发送 packet；需要缩小选区或发起补检".into(),
            });
        }
        let source_doc_path = canonical_file(&request.source.path).ok().map(|path| path_string(&path));
        let mut selected = Vec::new();
        let mut seen_text = HashSet::new();
        if let Some(source) = evidence.first() {
            seen_text.insert(normalize_for_dedupe(&source.text));
        }
        let mut estimated_tokens = evidence.iter().map(estimate_evidence_tokens).sum::<usize>();
        let mut candidates = lexical;
        budget_exhausted |= estimated_tokens > budget;
        if matches!(request.mode, RetrievalMode::Document) && request.focus_section_id.is_none() {
            let source_chunks = chunks.iter().filter(|chunk| {
                docs.iter().any(|doc| doc.id == chunk.document_id && Some(doc.path.as_str()) == source_doc_path.as_deref())
            }).collect::<Vec<_>>();
            let fits_count = source_chunks.len().saturating_add(evidence.len()) <= request.retrieval.max_evidence;
            let mut source_tokens = 0usize;
            if fits_count {
                for chunk in &source_chunks {
                    if let Some(doc) = docs.iter().find(|doc| doc.id == chunk.document_id) {
                        source_tokens = source_tokens.saturating_add(estimate_evidence_tokens(
                            &evidence_from_chunk(&self.conn, doc, chunk, EvidenceRole::CurrentClaim)?,
                        ));
                    }
                }
            }
            let fits_whole = fits_count && source_tokens.saturating_add(estimated_tokens) <= budget;
            let mut candidate_ids = candidates.iter().map(|candidate| candidate.chunk.id.clone()).collect::<HashSet<_>>();
            let mut represented_sections = HashSet::new();
            for chunk in source_chunks {
                // Short documents are supplied in full. For longer documents,
                // visit each section independently of the user's summary;
                // role queries still take priority and uncovered chunks stay partial.
                let section_key = (chunk.section_id.clone(), chunk.page);
                let first_in_section = represented_sections.insert(section_key);
                if (fits_whole || first_in_section) && candidate_ids.insert(chunk.id.clone()) {
                    candidates.push(RankedChunk {
                        chunk: chunk.clone(),
                        score: if fits_whole { 1_000_000.0 } else { 0.0 },
                        role: if fits_whole { EvidenceRole::CurrentClaim } else { EvidenceRole::AuthorConclusion },
                    });
                }
            }
        }
        candidates.sort_by(|left, right| {
            let left_source = source_doc_path.as_deref() == self.document_path(&left.chunk.document_id).ok().as_deref();
            let right_source = source_doc_path.as_deref() == self.document_path(&right.chunk.document_id).ok().as_deref();
            right_source.cmp(&left_source)
                .then_with(|| left.role.priority().cmp(&right.role.priority()))
                .then_with(|| right.score.total_cmp(&left.score))
        });
        let max_evidence = request
            .retrieval
            .max_evidence
            .saturating_sub(if evidence.is_empty() { 0 } else { 1 });
        for candidate in candidates {
            if selected.len() >= max_evidence {
                break;
            }
            let doc = match docs.iter().find(|doc| doc.id == candidate.chunk.document_id) {
                Some(doc) => doc,
                None => continue,
            };
            let next = evidence_from_chunk(&self.conn, doc, &candidate.chunk, candidate.role.clone())?;
            let duplicate_key = normalize_for_dedupe(&next.text);
            if !seen_text.insert(duplicate_key) {
                if let Some(existing) = selected
                    .iter_mut()
                    .find(|item: &&mut Evidence| normalize_for_dedupe(&item.text) == normalize_for_dedupe(&next.text))
                {
                    existing.aliases.push(evidence_alias(&next));
                } else if let Some(source) = evidence.first_mut() {
                    if normalize_for_dedupe(&source.text) == normalize_for_dedupe(&next.text) {
                        source.aliases.push(evidence_alias(&next));
                    }
                }
                continue;
            }
            let tokens = estimate_evidence_tokens(&next);
            if estimated_tokens.saturating_add(tokens) > budget {
                budget_exhausted = true;
                gaps.push(RetrievalGap::Budget {
                    detail: if matches!(next.role, EvidenceRole::CurrentClaim | EvidenceRole::Definition | EvidenceRole::Condition | EvidenceRole::Counterexample) {
                        "预算不足，决定性证据未能全部纳入 packet；需要保留 partial 状态或发起有目的补检".into()
                    } else {
                        "预算不足，已跳过可选证据".into()
                    },
                });
                continue;
            }
            estimated_tokens = estimated_tokens.saturating_add(tokens);
            selected.push(next);
        }
        evidence.extend(selected);
        let covered_chunk_ids = covered_chunk_ids(&evidence, &chunks);
        let selected_chunk_count = covered_chunk_ids.len();
        let selected_focus_count = covered_chunk_ids.intersection(&focus_chunk_ids).count();
        if selected_chunk_count < chunks.len()
            && (no_ranked_candidates || evidence.len() < request.retrieval.max_evidence.min(2))
        {
            gaps.push(RetrievalGap::NoMatch {
                query: "definition/condition/counterexample".into(),
                detail: "关键角色未检索到足够证据，覆盖状态保持 partial".into(),
            });
        }
        let mut role_counts: BTreeMap<String, (EvidenceRole, usize)> = BTreeMap::new();
        for item in &evidence {
            let key = item.role.as_str().to_owned();
            role_counts
                .entry(key)
                .and_modify(|value| value.1 += 1)
                .or_insert((item.role.clone(), 1));
        }
        let evidence_ids = evidence.iter().map(|item| item.id.clone()).collect::<Vec<_>>();
        let mut selection_gaps = Vec::new();
        if chunks.is_empty() || selected_chunk_count == 0 {
            selection_gaps.push(CoverageGap::NotRetrieved {
                detail: "没有从知识库提取到可核对的补充证据".into(),
            });
        } else if selected_chunk_count < chunks.len() {
            let focus_complete = request.focus_section_id.is_some()
                && focus_document_id.is_some()
                && selected_focus_count == focus_chunk_ids.len();
            if focus_complete {
                let focus_section_id = request.focus_section_id.as_deref().unwrap();
                let focus_document_id = focus_document_id.as_deref().unwrap();
                selection_gaps.push(CoverageGap::OutsideFocus {
                    document_id: focus_document_id.to_owned(),
                    section_id: focus_section_id.to_owned(),
                    detail: "focus section 已完整纳入；其余文档上下文未全部发送".into(),
                });
            } else {
                selection_gaps.push(CoverageGap::NotRetrieved {
                    detail: "只选择了部分检索分块，不能代表所选文档已被全文审读".into(),
                });
            }
        }
        if !focus_chunk_ids.is_empty() && selected_focus_count < focus_chunk_ids.len() {
            selection_gaps.push(CoverageGap::NotRetrieved {
                detail: "focus section 的全部分块未能纳入当前 evidence budget".into(),
            });
        }
        // 🔴 缺口与文档不是同一集合：`extraction_gaps` 还包含「当前文章尚未入库」
        // 与「已删除文档」两类条目，比数量会把集合不同误判成 notReady/partial。
        // 按集合语义比较：每个已选文档都有缺口才算全部未就绪。
        let documents_with_gap = |document_id: &str| extraction_gap_documents.contains(document_id);
        let extraction_status = if docs.is_empty()
            || docs.iter().all(|doc| documents_with_gap(doc.id.as_str()))
        {
            CoverageStatus::NotReady
        } else if docs.iter().any(|doc| documents_with_gap(doc.id.as_str())) {
            CoverageStatus::Partial
        } else {
            CoverageStatus::Complete
        };
        if budget_exhausted && !gaps.iter().any(|gap| matches!(gap, RetrievalGap::Budget { .. })) {
            gaps.push(RetrievalGap::Budget {
                detail: "应用可见材料已达到预算，packet 保留 partial 覆盖说明".into(),
            });
        }
        let selected_status = if selection_gaps.is_empty() && (!semantic_requested || semantic_available) && !budget_exhausted {
            CoverageStatus::Complete
        } else if evidence.len() > 1 {
            CoverageStatus::Partial
        } else {
            CoverageStatus::NotReady
        };
        Ok(RetrievalPacket {
            contract_version: KNOWLEDGE_CONTRACT_VERSION,
            request_id: request.request_id.clone(),
            scope_version_hash: request.scope_version_hash.clone(),
            evidence,
            coverage: Coverage {
                extraction: ExtractionCoverage {
                    status: extraction_status,
                    document_count: docs.len(),
                    page_count: CountPair {
                        ready: ready_pages,
                        total: if total_pages == 0 { None } else { Some(total_pages) },
                    },
                    section_count: CountPair {
                        ready: ready_sections,
                        total: if total_sections == 0 { None } else { Some(total_sections) },
                    },
                    gaps: extraction_gaps,
                },
                selected_evidence: SelectedEvidenceCoverage {
                    status: selected_status,
                    evidence_ids,
                    roles: role_counts.into_values().map(|(role, count)| RoleCount { role, count }).collect(),
                    gaps: selection_gaps,
                },
            },
            estimated_tokens,
            queries: query_texts,
            gaps,
        })
    }

    fn selected_documents(&self, library_ids: &[String]) -> Result<Vec<DbDocumentRow>, String> {
        let mut documents = Vec::new();
        for id in library_ids {
            self.library_by_id(id)?;
            let mut statement = self
                .conn
                .prepare(
                    "SELECT id, library_id, path, name, format, hash, extraction_version, status_json,
                            source_kind, page_count, section_count, chunk_count, limits_json, active,
                            processed_pages, total_pages, issues_json
                     FROM documents WHERE library_id = ?1 AND active = 1 ORDER BY path COLLATE NOCASE, id",
                )
                .map_err(|e| format!("准备检索文档失败：{e}"))?;
            let rows = statement
                .query_map(params![id], decode_document_row)
                .map_err(|e| format!("读取检索文档失败：{e}"))?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|e| format!("读取检索文档失败：{e}"))?;
            documents.extend(rows);
        }
        documents.sort_by(|a, b| a.id.cmp(&b.id));
        documents.dedup_by(|a, b| a.id == b.id);
        Ok(documents)
    }

    fn search_text(&self, request: &TextSearchRequest) -> Result<TextSearchResponse, String> {
        validate_text_search_request(request)?;
        let query = request.query.trim().to_owned();
        let max_results = if request.max_results == 0 { 12 } else { request.max_results };
        let candidate_limit = max_results.saturating_mul(4).min(MAX_CANDIDATES).max(max_results);
        let placeholders = (1..=request.library_ids.len())
            .map(|index| format!("?{index}"))
            .collect::<Vec<_>>()
            .join(", ");
        let indexed_sql = format!(
            "SELECT COUNT(*) FROM documents
             WHERE library_id IN ({placeholders}) AND active = 1
               AND extraction_version IS NOT NULL AND chunk_count > 0"
        );
        let indexed_args = request
            .library_ids
            .iter()
            .cloned()
            .map(Value::Text)
            .collect::<Vec<_>>();
        let indexed_documents: i64 = self
            .conn
            .query_row(&indexed_sql, params_from_iter(indexed_args), |row| row.get(0))
            .map_err(|error| format!("统计正文索引失败：{error}"))?;

        // Body search should match the complete query. OR-ing each token would
        // turn "潮汐灯塔" into unrelated hits containing only "潮" or "潮位".
        let Some(match_query) = fts_match_query_all(&query) else {
            return Ok(TextSearchResponse {
                query,
                status: if indexed_documents == 0 { TextSearchStatus::NoIndex } else { TextSearchStatus::Ready },
                results: Vec::new(),
                indexed_documents: indexed_documents.max(0) as usize,
                stale_documents: Vec::new(),
            });
        };
        let match_index = request.library_ids.len() + 1;
        let limit_index = match_index + 1;
        let candidate_sql = format!(
            "SELECT chunks_fts.chunk_key, chunks_fts.document_id, chunks_fts.document_hash, chunks_fts.extraction_version
             FROM chunks_fts
             JOIN documents AS d ON d.id = chunks_fts.document_id
             WHERE d.library_id IN ({placeholders}) AND d.active = 1
               AND d.extraction_version IS NOT NULL AND d.chunk_count > 0
               AND d.hash = chunks_fts.document_hash AND d.extraction_version = chunks_fts.extraction_version
               AND chunks_fts MATCH ?{match_index}
             ORDER BY bm25(chunks_fts) ASC, chunks_fts.chunk_key
             LIMIT ?{limit_index}"
        );
        let mut candidate_args = request
            .library_ids
            .iter()
            .cloned()
            .map(Value::Text)
            .collect::<Vec<_>>();
        candidate_args.push(Value::Text(match_query));
        candidate_args.push(Value::Integer(candidate_limit as i64));
        let candidates = self
            .conn
            .prepare(&candidate_sql)
            .map_err(|error| format!("准备正文搜索候选失败：{error}"))?
            .query_map(params_from_iter(candidate_args), |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                ))
            })
            .map_err(|error| format!("执行正文搜索候选失败：{error}"))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|error| format!("读取正文搜索候选失败：{error}"))?;

        let mut documents = HashMap::<String, DbDocumentRow>::new();
        let mut stale_documents = Vec::new();
        let mut stale_ids = HashSet::new();
        let mut results = Vec::new();
        for (chunk_id, document_id, document_hash, extraction_version) in candidates {
            if results.len() >= max_results { break; }
            if stale_ids.contains(&document_id) { continue; }
            if !documents.contains_key(&document_id) {
                let document = self.document_row(&document_id)?;
                if !document.active
                    || document.hash != document_hash
                    || document.extraction_version.as_deref() != Some(extraction_version.as_str())
                {
                    continue;
                }
                let actual_hash = match sha256_regular_file(Path::new(&document.path)) {
                    Ok(hash) => hash,
                    Err(_) => {
                        if stale_ids.insert(document.id.clone()) {
                            stale_documents.push(TextSearchStaleDocument {
                                path: document.path.clone(),
                                expected_hash: document.hash.clone(),
                                actual_hash: None,
                            });
                        }
                        continue;
                    }
                };
                if actual_hash != document.hash {
                    if stale_ids.insert(document.id.clone()) {
                        stale_documents.push(TextSearchStaleDocument {
                            path: document.path.clone(),
                            expected_hash: document.hash.clone(),
                            actual_hash: Some(actual_hash),
                        });
                    }
                    continue;
                }
                documents.insert(document_id.clone(), document);
            }
            let Some(document) = documents.get(&document_id) else { continue; };
            let Some(chunk) = load_chunk_row(&self.conn, &document.id, &document.hash, &extraction_version, &chunk_id)? else {
                continue;
            };
            let mut evidence = evidence_from_chunk(&self.conn, document, &chunk, EvidenceRole::CurrentClaim)?;
            if let Some(section_id) = chunk.section_id.as_deref() {
                if let Some(label) = section_heading(
                    &self.conn,
                    &document.id,
                    &document.hash,
                    &extraction_version,
                    section_id,
                )? {
                    evidence.section = Some(label);
                }
            }
            results.push(evidence);
        }
        let status = if indexed_documents == 0 {
            TextSearchStatus::NoIndex
        } else if results.is_empty() && !stale_documents.is_empty() {
            TextSearchStatus::Stale
        } else {
            TextSearchStatus::Ready
        };
        Ok(TextSearchResponse {
            query,
            status,
            results,
            indexed_documents: indexed_documents.max(0) as usize,
            stale_documents,
        })
    }

    fn current_document_for_path(&self, path: &str) -> Result<Option<DbDocumentRow>, String> {
        let canonical = canonical_file(path)?;
        self.conn
            .query_row(
                "SELECT id, library_id, path, name, format, hash, extraction_version, status_json,
                        source_kind, page_count, section_count, chunk_count, limits_json, active,
                        processed_pages, total_pages, issues_json
                 FROM documents WHERE path = ?1 AND active = 1
                 ORDER BY CASE WHEN library_id = ?2 THEN 1 ELSE 0 END, id LIMIT 1",
                params![path_string(&canonical), INTERNAL_LIBRARY_ID],
                decode_document_row,
            )
            .optional()
            .map_err(|e| format!("读取当前文章索引失败：{e}"))
    }

    fn source_matches_document(
        &self,
        document: &DbDocumentRow,
        source: &ReadingSourceWire,
    ) -> Result<bool, String> {
        let Some(version) = document.extraction_version.as_deref() else {
            return Ok(false);
        };
        let segments = load_segment_rows(&self.conn, &document.id, &document.hash, version)?;
        Ok(source_locator_in_segments(&segments, source).is_some())
    }

    fn source_evidence_from_document(
        &self,
        document: &DbDocumentRow,
        source: &ReadingSourceWire,
    ) -> Result<Option<Evidence>, String> {
        let Some(version) = document.extraction_version.as_deref() else {
            return Ok(None);
        };
        let segments = load_segment_rows(&self.conn, &document.id, &document.hash, version)?;
        let Some(locator) = source_locator_in_segments(&segments, source) else { return Ok(None); };
        let chunks = load_chunk_rows(&self.conn, &document.id, &document.hash, version)?;
        let anchor = chunks
            .iter()
            .find(|chunk| chunk.locator.start <= locator.start && chunk.locator.end >= locator.end)
            .or_else(|| chunks.iter().find(|chunk| chunk.page == source.pdf.as_ref().map(|pdf| pdf.page)));
        let Some(anchor) = anchor else { return Ok(None); };
        let mut evidence = evidence_from_chunk(&self.conn, document, anchor, EvidenceRole::CurrentClaim)?;
        evidence.id = stable_id("source", &[&document.id, &anchor.id]);
        evidence.text = source.quote.clone();
        evidence.locator = locator;
        let first_segment = segments.iter().find(|segment| {
            source.pdf.as_ref().map_or(true, |pdf| segment.page == Some(pdf.page))
                && segment.locator.start <= source.start && segment.locator.end > source.start
        });
        evidence.page = source.pdf.as_ref().map(|pdf| pdf.page).or_else(|| first_segment.and_then(|segment| segment.page));
        evidence.section = first_segment.and_then(|segment| segment.section_id.clone());
        evidence.pdf = pdf_anchor_for_locator(&self.conn, document, evidence.page, &evidence.locator)?;
        Ok(Some(evidence))
    }

    fn focus_section_has_text(&self, document: &DbDocumentRow, section_id: &str) -> Result<bool, String> {
        let Some(version) = document.extraction_version.as_deref() else { return Ok(false); };
        let section_exists: Option<i64> = self
            .conn
            .query_row(
                "SELECT 1 FROM sections WHERE document_id = ?1 AND document_hash = ?2
                 AND extraction_version = ?3 AND id = ?4 LIMIT 1",
                params![document.id, document.hash, version, section_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(|error| format!("读取 focus section 失败：{error}"))?;
        if section_exists.is_none() { return Ok(false); }
        let segments = load_segment_rows(&self.conn, &document.id, &document.hash, version)?;
        Ok(segments
            .iter()
            .any(|segment| segment.section_id.as_deref() == Some(section_id) && !segment.text.is_empty()))
    }

    fn load_selected_chunks(&self, documents: &[DbDocumentRow]) -> Result<Vec<ChunkRow>, String> {
        let mut chunks = Vec::new();
        for document in documents {
            let Some(version) = document.extraction_version.as_deref() else {
                continue;
            };
            if !matches!(document.status, DocumentStatus::Ready | DocumentStatus::Partial { .. }) {
                continue;
            }
            chunks.extend(load_chunk_rows(&self.conn, &document.id, &document.hash, version)?);
        }
        Ok(chunks)
    }

    fn embedding_work_for_request(
        &self,
        request: &RetrievalRequest,
    ) -> Result<Vec<EmbeddingChunkBatch>, String> {
        let mut documents = self.selected_documents(&request.library_ids)?;
        let source_hash = match &request.source_version.document_hash {
            Some(hash) => hash.clone(),
            None => String::new(),
        };
        if let Some(document) = self.current_document_for_path(&request.source.path)? {
            if (source_hash.is_empty() || document.hash == source_hash) && !documents.iter().any(|item| item.id == document.id) {
                documents.push(document);
            }
        }
        self.embedding_work_for_documents(&documents)
    }

    /// 全库问答没有「当前文章」，只为所选知识库补齐缺失的 chunk 向量。
    fn embedding_work_for_libraries(&self, library_ids: &[String]) -> Result<Vec<EmbeddingChunkBatch>, String> {
        let documents = self.selected_documents(library_ids)?;
        self.embedding_work_for_documents(&documents)
    }

    fn embedding_work_for_documents(&self, documents: &[DbDocumentRow]) -> Result<Vec<EmbeddingChunkBatch>, String> {
        let chunks = self.load_selected_chunks(documents)?;
        let mut grouped: BTreeMap<(String, String, String), Vec<(String, String)>> = BTreeMap::new();
        // 语句只编译一次：范围内每个 chunk 都要查一遍。
        let mut vector_exists = self
            .conn
            .prepare(
                "SELECT 1 FROM chunk_vectors
                 WHERE document_id = ?1 AND document_hash = ?2 AND extraction_version = ?3
                   AND chunk_id = ?4 AND model_id = ?5 AND model_revision = ?6
                 LIMIT 1",
            )
            .map_err(|error| format!("检查 chunk vector 失败：{error}"))?;
        for chunk in chunks {
            let exists: Option<i64> = vector_exists
                .query_row(
                    params![
                        chunk.document_id,
                        chunk.document_hash,
                        chunk.extraction_version,
                        chunk.id,
                        embedding::EMBEDDING_MODEL_ID,
                        embedding::EMBEDDING_MODEL_REVISION,
                    ],
                    |row| row.get(0),
                )
                .optional()
                .map_err(|error| format!("检查 chunk vector 失败：{error}"))?;
            if exists.is_some() {
                continue;
            }
            grouped
                .entry((
                    chunk.document_id,
                    chunk.document_hash,
                    chunk.extraction_version,
                ))
                .or_default()
                .push((chunk.id, chunk.text));
        }
        Ok(grouped
            .into_iter()
            .map(|((document_id, document_hash, extraction_version), chunks)| EmbeddingChunkBatch {
                document_id,
                document_hash,
                extraction_version,
                chunks,
            })
            .collect())
    }

    fn document_path(&self, id: &str) -> Result<String, String> {
        self.conn
            .query_row("SELECT path FROM documents WHERE id = ?1", params![id], |row| row.get(0))
            .map_err(|e| format!("读取文档路径失败：{e}"))
    }

    #[cfg(test)]
    fn validate_packet(
        &self,
        source: &reading_ai::ReadingSource,
        library_ids: &[String],
        packet: &RetrievalPacket,
    ) -> Result<(), String> {
        self.validate_packet_with_scope(source, library_ids, packet, None)
    }

    fn validate_packet_with_scope(
        &self,
        source: &reading_ai::ReadingSource,
        library_ids: &[String],
        packet: &RetrievalPacket,
        scope_hash: Option<&str>,
    ) -> Result<(), String> {
        if packet.contract_version != KNOWLEDGE_CONTRACT_VERSION {
            return Err("packet contractVersion 不匹配".into());
        }
        validate_id(&packet.request_id, "packet requestId", MAX_REQUEST_ID)?;
        validate_hash(&packet.scope_version_hash, "packet scopeVersionHash")?;
        let actual_scope = match scope_hash {
            Some(value) => value.to_owned(),
            None => self.scope_hash(Some(&source.path), library_ids)?,
        };
        if actual_scope != packet.scope_version_hash {
            return Err(format!(
                "packet scopeVersionHash 不匹配：expected {}, actual {}",
                packet.scope_version_hash, actual_scope
            ));
        }
        if packet.evidence.len() > MAX_EVIDENCE {
            return Err(format!("packet evidence 不能超过 {MAX_EVIDENCE} 条"));
        }
        if packet.evidence.is_empty()
            && !matches!(&packet.coverage.selected_evidence.status, CoverageStatus::NotReady | CoverageStatus::Partial)
        {
            return Err("空 packet 必须明确 selectedEvidence 为 notReady/partial".into());
        }
        let source_canonical = path_string(&canonical_file(&source.path)?);
        let selected_library_ids = library_ids.iter().collect::<HashSet<_>>();
        let mut ids = HashSet::new();
        for evidence in &packet.evidence {
            validate_id(&evidence.id, "evidence id", 256)?;
            if !ids.insert(evidence.id.clone()) {
                return Err(format!("packet evidence id 重复：{}", evidence.id));
            }
            validate_hash(&evidence.doc_hash, "evidence docHash")?;
            validate_text(&evidence.extraction_version, "evidence extractionVersion", MAX_EXTRACTION_VERSION)?;
            validate_text(&evidence.file_name, "evidence fileName", 512)?;
            validate_text(&evidence.text, "evidence text", MAX_TEXT)?;
            validate_path_input(&evidence.path, "evidence path")?;
            validate_locator(&evidence.locator, &evidence.text, "evidence locator")?;
            let row = self.document_row(&evidence.doc_id)?;
            if !row.active {
                return Err(format!("evidence 文档已失效：{}", evidence.doc_id));
            }
            if row.hash != evidence.doc_hash {
                return Err(format!("evidence 文档版本不匹配：{}", evidence.doc_id));
            }
            if row.extraction_version.as_deref() != Some(evidence.extraction_version.as_str()) {
                return Err(format!("evidence 提取版本不匹配：{}", evidence.doc_id));
            }
            if row.path != evidence.path {
                return Err(format!("evidence 路径不属于文档：{}", evidence.doc_id));
            }
            if evidence.file_name != row.name {
                return Err(format!("evidence fileName 不属于文档：{}", evidence.doc_id));
            }
            if evidence.source_kind.as_str() != row.source_kind.as_str() {
                return Err(format!("evidence sourceKind 与文档落库标签不一致：{}", evidence.doc_id));
            }
            if !selected_library_ids.contains(&row.library_id) && row.path != source_canonical {
                return Err(format!("evidence 文档不属于本次检索 scope：{}", evidence.doc_id));
            }
            if scope_hash.is_none() {
                let disk_hash = if Path::new(&row.path).is_file() {
                    sha256_file(Path::new(&row.path))?
                } else {
                    String::new()
                };
                if disk_hash != evidence.doc_hash {
                    return Err(format!("evidence 文档磁盘版本已变化：{}", evidence.doc_id));
                }
            }
            if matches!(row.format, DocumentFormat::Pdf) {
                let pdf = evidence.pdf.as_ref().ok_or_else(|| "PDF evidence 缺少页级 anchor".to_string())?;
                if evidence.page != Some(pdf.page)
                    || !self.pdf_anchor_matches(&row, &evidence.extraction_version, &evidence.locator, pdf)?
                {
                    return Err(format!("evidence PDF anchor 不是当前文档快照的精确定位：{}", evidence.id));
                }
            } else if evidence.pdf.is_some() {
                return Err("非 PDF evidence 不能附带 PDF anchor".into());
            }
            if evidence.id.starts_with("source_") {
                if evidence.path != source_canonical {
                    return Err(format!("source evidence 路径与 task source 不一致：{}", evidence.id));
                }
                if !source.quote.contains(&evidence.locator.quote) {
                    return Err(format!("source evidence quote 不属于 task source：{}", evidence.id));
                }
                let source_wire = source_to_wire(source);
                let segments = load_segment_rows(&self.conn, &row.id, &row.hash, &evidence.extraction_version)?;
                let source_match = source_locator_in_segments(&segments, &source_wire)
                    .map(|locator| {
                        locator.start == evidence.locator.start
                            && locator.end == evidence.locator.end
                            && locator.quote == evidence.locator.quote
                            && evidence.text == source.quote
                    })
                    .unwrap_or(false);
                if !source_match {
                    return Err(format!("source evidence 不是当前文档快照的精确摘录：{}", evidence.id));
                }
                let source_segment = segments.iter().find(|segment| {
                    source.pdf.as_ref().map_or(true, |pdf| segment.page == Some(pdf.page as usize))
                        && segment.locator.start <= evidence.locator.start
                        && segment.locator.end > evidence.locator.start
                });
                if source_segment.map(|segment| segment.page) != Some(evidence.page)
                    || source_segment.and_then(|segment| segment.section_id.as_deref()) != evidence.section.as_deref()
                {
                    return Err(format!("source evidence page/section 不是当前文档快照的精确定位：{}", evidence.id));
                }
            } else {
                let stored = self.chunk_matches(
                    &evidence.doc_id,
                    &evidence.doc_hash,
                    &evidence.extraction_version,
                    evidence,
                )?;
                if !stored {
                    return Err(format!("evidence 不是索引中已落库的精确摘录：{}", evidence.id));
                }
            }
            for alias in &evidence.aliases {
                validate_hash(&alias.doc_hash, "evidence alias docHash")?;
                validate_text(&alias.extraction_version, "evidence alias extractionVersion", MAX_EXTRACTION_VERSION)?;
                validate_text(&alias.file_name, "evidence alias fileName", 512)?;
                validate_text(&alias.text, "evidence alias text", MAX_TEXT)?;
                validate_path_input(&alias.path, "evidence alias path")?;
                validate_locator(&alias.locator, &alias.text, "evidence alias locator")?;
                if normalize_for_dedupe(&alias.text) != normalize_for_dedupe(&evidence.text) {
                    return Err(format!("evidence alias 不是同一规范化摘录：{}", evidence.id));
                }
                let alias_row = self.document_row(&alias.doc_id)?;
                if !alias_row.active
                    || alias_row.hash != alias.doc_hash
                    || alias_row.extraction_version.as_deref() != Some(alias.extraction_version.as_str())
                    || alias_row.path != alias.path
                {
                    return Err(format!("evidence alias 文档版本不匹配：{}", alias.doc_id));
                }
                if alias.file_name != alias_row.name || alias.source_kind.as_str() != alias_row.source_kind.as_str() {
                    return Err(format!("evidence alias source metadata 与文档不一致：{}", alias.doc_id));
                }
                if !selected_library_ids.contains(&alias_row.library_id) && alias_row.path != source_canonical {
                    return Err(format!("evidence alias 文档不属于本次检索 scope：{}", alias.doc_id));
                }
                if scope_hash.is_none() {
                    let alias_disk_hash = if Path::new(&alias_row.path).is_file() {
                        sha256_file(Path::new(&alias_row.path))?
                    } else {
                        String::new()
                    };
                    if alias_disk_hash != alias.doc_hash {
                        return Err(format!("evidence alias 文档磁盘版本已变化：{}", alias.doc_id));
                    }
                }
                let alias_evidence = Evidence {
                    id: format!("{}-alias", evidence.id),
                    doc_id: alias.doc_id.clone(),
                    doc_hash: alias.doc_hash.clone(),
                    extraction_version: alias.extraction_version.clone(),
                    file_name: alias.file_name.clone(),
                    section: alias.section.clone(),
                    page: alias.page,
                    text: alias.text.clone(),
                    source_kind: alias.source_kind.clone(),
                    role: alias.role.clone(),
                    path: alias.path.clone(),
                    pdf: None,
                    aliases: Vec::new(),
                    locator: alias.locator.clone(),
                };
                if !self.chunk_matches(&alias.doc_id, &alias.doc_hash, &alias.extraction_version, &alias_evidence)? {
                    return Err(format!("evidence alias 不是索引中已落库的精确摘录：{}", alias.doc_id));
                }
            }
        }
        self.validate_packet_coverage(source, library_ids, packet, scope_hash)?;
        self.validate_packet_selection(packet)?;
        Ok(())
    }

    /// `selectedEvidence.status == complete` 不能只看 gap 为空：还要核对
    /// `estimatedTokens` 是否与 evidence 实际体量一致，以及 complete 时
    /// 真的有证据。应用自己生成的 packet 不会触发，但这一层让「错报 complete」
    /// 在任何来源下都能被拦下。
    fn validate_packet_selection(&self, packet: &RetrievalPacket) -> Result<(), String> {
        // `estimated_tokens` 在 native 侧就是 `sum(estimate_evidence_tokens(e))`，
        // 只留 24 的取整余量；少报会让上层以为还有预算而继续扩张。
        let actual_tokens = packet.evidence.iter().map(estimate_evidence_tokens).sum::<usize>();
        if actual_tokens > packet.estimated_tokens.saturating_add(24) {
            return Err(format!(
                "packet estimatedTokens 与 evidence 体量不一致：claimed {}, actual {}",
                packet.estimated_tokens, actual_tokens
            ));
        }
        if packet.coverage.selected_evidence.status == CoverageStatus::Complete && packet.evidence.is_empty() {
            return Err("packet 声称选区覆盖完整，但 evidence 为空".into());
        }
        Ok(())
    }

    fn validate_packet_coverage(
        &self,
        source: &reading_ai::ReadingSource,
        library_ids: &[String],
        packet: &RetrievalPacket,
        scope_hash: Option<&str>,
    ) -> Result<(), String> {
        let mut docs = self
            .selected_documents(library_ids)?
            .into_iter()
            .filter(|document| {
                Path::new(&document.path).is_file()
                    && (scope_hash.is_some()
                        || sha256_file(Path::new(&document.path)).map(|hash| hash == document.hash).unwrap_or(false))
            })
            .collect::<Vec<_>>();
        let source_hash = if scope_hash.is_some() {
            self.current_document_for_path(&source.path)?.map(|document| document.hash).unwrap_or_default()
        } else {
            sha256_file(&canonical_file(&source.path)?)?
        };
        if let Some(document) = self.current_document_for_path(&source.path)? {
            if document.hash == source_hash && !docs.iter().any(|item| item.id == document.id) {
                docs.push(document);
            }
        }
        let document_count = docs.len();
        let ready_pages = docs
            .iter()
            .filter(|doc| matches!(doc.status, DocumentStatus::Ready))
            .map(|doc| doc.page_count.unwrap_or(0))
            .sum::<usize>();
        let total_pages = docs.iter().map(|doc| doc.page_count.unwrap_or(0)).sum::<usize>();
        let ready_sections = docs
            .iter()
            .filter(|doc| matches!(doc.status, DocumentStatus::Ready))
            .map(|doc| doc.section_count)
            .sum::<usize>();
        let total_sections = docs.iter().map(|doc| doc.section_count).sum::<usize>();
        let actual_extraction = if docs.is_empty() {
            CoverageStatus::NotReady
        } else if docs.iter().all(|doc| matches!(doc.status, DocumentStatus::Ready)) {
            CoverageStatus::Complete
        } else {
            CoverageStatus::Partial
        };
        if packet.coverage.extraction.document_count != document_count
            || packet.coverage.extraction.page_count.ready != ready_pages
            || packet.coverage.extraction.page_count.total.unwrap_or_default() != total_pages
            || packet.coverage.extraction.section_count.ready != ready_sections
            || packet.coverage.extraction.section_count.total.unwrap_or_default() != total_sections
        {
            return Err("packet extraction coverage 与当前 SQLite 快照不一致".into());
        }
        if packet.coverage.extraction.status == CoverageStatus::Complete
            && actual_extraction != CoverageStatus::Complete
        {
            return Err("packet 将当前未完成 extraction 错报为 complete".into());
        }
        let packet_ids = packet.evidence.iter().map(|evidence| evidence.id.clone()).collect::<Vec<_>>();
        if packet.coverage.selected_evidence.evidence_ids != packet_ids {
            return Err("packet selectedEvidence.evidenceIds 与 evidence 不一致".into());
        }
        if packet.coverage.selected_evidence.status == CoverageStatus::Complete
            && (!packet.coverage.selected_evidence.gaps.is_empty() || !packet.gaps.is_empty())
        {
            return Err("packet 将存在 gap 的 selected evidence 错报为 complete".into());
        }
        Ok(())
    }

    fn chunk_matches(
        &self,
        document_id: &str,
        document_hash: &str,
        extraction_version: &str,
        evidence: &Evidence,
    ) -> Result<bool, String> {
        let mut statement = self
            .conn
            .prepare(
                "SELECT id, text, locator_json, page, section_id FROM chunks
                 WHERE document_id = ?1 AND document_hash = ?2 AND extraction_version = ?3",
            )
            .map_err(|e| format!("准备 evidence 校验失败：{e}"))?;
        let rows = statement
            .query_map(params![document_id, document_hash, extraction_version], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, Option<i64>>(3)?,
                    row.get::<_, Option<String>>(4)?,
                ))
            })
            .map_err(|e| format!("读取 evidence 校验数据失败：{e}"))?;
        for row in rows {
            let (_, text, locator_json, page, section_id) = row.map_err(|e| format!("读取 evidence 校验数据失败：{e}"))?;
            let locator: QuoteLocator = json_parse(&locator_json, "chunk locator")?;
            if text == evidence.text
                && page.map(|value| value as usize) == evidence.page
                && section_id == evidence.section
                && locator.start == evidence.locator.start
                && locator.end == evidence.locator.end
                && locator.quote == evidence.locator.quote
                && locator.prefix == evidence.locator.prefix
                && locator.suffix == evidence.locator.suffix
            {
                return Ok(true);
            }
        }
        Ok(false)
    }

    fn pdf_anchor_matches(
        &self,
        document: &DbDocumentRow,
        extraction_version: &str,
        locator: &QuoteLocator,
        anchor: &PdfAnchorWire,
    ) -> Result<bool, String> {
        if anchor.document_hash != document.hash
            || document.extraction_version.as_deref() != Some(extraction_version)
        {
            return Ok(false);
        }
        let Some(expected) = pdf_anchor_for_locator(&self.conn, document, Some(anchor.page), locator)? else {
            return Ok(false);
        };
        Ok(json_string(&expected)? == json_string(anchor)?)
    }

    #[cfg(test)]
    pub(crate) fn validate_packet_public(
        &self,
        source: &reading_ai::ReadingSource,
        library_ids: &[String],
        packet: &RetrievalPacket,
    ) -> Result<(), String> {
        self.validate_packet(source, library_ids, packet)
    }

    #[cfg(test)]
    fn validate_packet_focus(
        &self,
        source: &reading_ai::ReadingSource,
        library_ids: &[String],
        focus_section_id: &str,
        packet: &RetrievalPacket,
    ) -> Result<(), String> {
        self.validate_packet_focus_with_scope(source, library_ids, focus_section_id, packet, None)
    }

    fn validate_packet_focus_with_scope(
        &self,
        source: &reading_ai::ReadingSource,
        library_ids: &[String],
        focus_section_id: &str,
        packet: &RetrievalPacket,
        scope_hash: Option<&str>,
    ) -> Result<(), String> {
        validate_id(focus_section_id, "focusSectionId", 256)?;
        self.validate_packet_with_scope(source, library_ids, packet, scope_hash)?;
        let document = self
            .current_document_for_path(&source.path)?
            .ok_or_else(|| "focusSectionId 当前文章快照不存在".to_string())?;
        let version = document
            .extraction_version
            .as_deref()
            .ok_or_else(|| "focusSectionId 当前文章尚未完成 extraction".to_string())?;
        if !self.focus_section_has_text(&document, focus_section_id)? {
            return Err("focusSectionId 不属于当前文章 extraction version".into());
        }
        let focus_chunks = load_chunk_rows(&self.conn, &document.id, &document.hash, version)?
            .into_iter()
            .filter(|chunk| chunk.section_id.as_deref() == Some(focus_section_id))
            .map(|chunk| chunk.id)
            .collect::<HashSet<_>>();
        let covered = covered_chunk_ids(&packet.evidence, &load_chunk_rows(&self.conn, &document.id, &document.hash, version)?);
        if covered.intersection(&focus_chunks).count() < focus_chunks.len() {
            let explicit_gap = packet.coverage.selected_evidence.gaps.iter().any(|gap| {
                matches!(gap, CoverageGap::NotRetrieved { detail } if detail.contains("focus section"))
            });
            if !explicit_gap || packet.coverage.selected_evidence.status == CoverageStatus::Complete {
                return Err("packet 未完整覆盖 focusSectionId，且没有合法 partial focus gap".into());
            }
        }
        Ok(())
    }

    #[cfg(test)]
    pub(crate) fn validate_packet_focus_public(
        &self,
        source: &reading_ai::ReadingSource,
        library_ids: &[String],
        focus_section_id: &str,
        packet: &RetrievalPacket,
    ) -> Result<(), String> {
        self.validate_packet_focus(source, library_ids, focus_section_id, packet)
    }
}









