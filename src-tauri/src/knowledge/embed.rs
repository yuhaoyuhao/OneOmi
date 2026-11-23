//! 语义检索的向量计算：查询向量、缺向量 chunk 的补算（前台限时 + 后台补完）与落库。
//! 从 knowledge.rs 拆出。所有 SQLite 操作都在模型调用之外短暂持锁。

use super::*;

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
pub(crate) fn store_batch_vectors(batch: &EmbeddingChunkBatch, vectors: Vec<(String, Vec<f32>)>) -> bool {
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

pub(crate) fn store_batch_vectors_with<F>(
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

pub(crate) fn production_embedding_runtime() -> Result<embedding::EmbeddingRuntime, String> {
    PRODUCTION_EMBEDDING
        .get_or_init(embedding::production_runtime)
        .clone()
}

pub(crate) fn semantic_query_texts(request: &RetrievalRequest, extra_queries: &[String]) -> Vec<String> {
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

pub(crate) fn embed_texts_batched(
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

/// 🔴 首次语义检索时，整个库的 chunk 都没有向量。以前这里同步算完全部向量
///    才返回，大库要等几分钟，期间无法取消。现在前台只算这么久，
///    剩下的交给一个后台线程，本次检索用已有向量，并在 gaps 里说明。
pub(crate) const FOREGROUND_EMBED_BUDGET: Duration = Duration::from_secs(6);

/// 同一时刻只跑一个后台补向量线程；新检索不会重复启动。
pub(crate) static EMBEDDING_BACKFILL_RUNNING: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

pub(crate) struct EmbedOutcome {
    pub(crate) failed: bool,
    pub(crate) rest: Vec<EmbeddingChunkBatch>,
}

/// 把每篇文档的待算 chunk 切成模型单次能吃下的批次。
pub(crate) fn split_embedding_work(batches: Vec<EmbeddingChunkBatch>) -> Vec<EmbeddingChunkBatch> {
    let mut work = Vec::new();
    for batch in batches {
        for chunk_batch in batch.chunks.chunks(embedding::EMBEDDING_MAX_BATCH_SIZE) {
            work.push(EmbeddingChunkBatch {
                document_id: batch.document_id.clone(),
                document_hash: batch.document_hash.clone(),
                extraction_version: batch.extraction_version.clone(),
                chunks: chunk_batch.to_vec(),
            });
        }
    }
    work
}

/// 逐批计算并写入向量。到 `deadline` 时停下，没算的批次放进 `rest`。
pub(crate) fn embed_work(
    runtime: &embedding::EmbeddingRuntime,
    work: Vec<EmbeddingChunkBatch>,
    deadline: Option<std::time::Instant>,
) -> EmbedOutcome {
    let mut failed = false;
    let mut queue = work.into_iter();
    while let Some(batch) = queue.next() {
        if deadline.is_some_and(|deadline| std::time::Instant::now() >= deadline) {
            let mut rest = vec![batch];
            rest.extend(queue);
            return EmbedOutcome { failed, rest };
        }
        let texts = batch.chunks.iter().map(|(_, text)| text.clone()).collect::<Vec<_>>();
        let vectors = match runtime.embed_texts(texts) {
            Ok(vectors) => vectors,
            Err(error) => {
                // 一个 chunk 批次失败（例如单条过长、helper 瞬断）不应
                // 让整次检索/理解检查直接失败；保留已有向量与词法结果，
                // 并把语义覆盖标成不完整。
                eprintln!("[knowledge] 向量批次失败，保留词法结果并标记语义缺口：{error}");
                return EmbedOutcome { failed: true, rest: Vec::new() };
            }
        };
        let stored = batch
            .chunks
            .iter()
            .cloned()
            .zip(vectors)
            .map(|((chunk_id, _), vector)| (chunk_id, vector))
            .collect::<Vec<_>>();
        if !store_batch_vectors(&batch, stored) {
            failed = true;
        }
    }
    EmbedOutcome { failed, rest: Vec::new() }
}

/// 在后台算完剩下的向量。已有线程在跑时直接返回：
/// 下一次检索会重新列出仍缺向量的 chunk，不会漏。
pub(crate) fn spawn_embedding_backfill(runtime: embedding::EmbeddingRuntime, rest: Vec<EmbeddingChunkBatch>) {
    use std::sync::atomic::Ordering;
    if EMBEDDING_BACKFILL_RUNNING
        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
        .is_err()
    {
        return;
    }
    let spawned = std::thread::Builder::new()
        .name("oneomi-embedding-backfill".into())
        .spawn(move || {
            embed_work(&runtime, rest, None);
            EMBEDDING_BACKFILL_RUNNING.store(false, Ordering::Release);
        });
    if spawned.is_err() {
        EMBEDDING_BACKFILL_RUNNING.store(false, Ordering::Release);
    }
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
    let work = split_embedding_work(with_global_db(|db| db.embedding_work_for_request(&request))?);
    let deadline = std::time::Instant::now() + FOREGROUND_EMBED_BUDGET;
    let outcome = embed_work(&runtime, work, Some(deadline));
    let vector_write_failed = outcome.failed;
    let backfilling = !outcome.rest.is_empty();
    if backfilling {
        spawn_embedding_backfill(runtime.clone(), outcome.rest);
    }
    let mut packet = with_verified_scope(Some(&request.source.path), &request.library_ids, |db, scope| {
        db.retrieve_with_vectors_and_queries_scoped(&request, &extra_queries, &query_vectors, Some(scope))
    })?;
    if backfilling {
        packet.gaps.push(RetrievalGap::NoIndex {
            library_id: "semantic".into(),
            detail: "语义索引仍在后台建立，本次结果只用到已建好的部分；稍后再检索会更完整".into(),
        });
        packet.coverage.selected_evidence.status = CoverageStatus::Partial;
        packet.coverage.selected_evidence.gaps.push(CoverageGap::NotRetrieved {
            detail: "语义索引尚未建完，当前结果以词法证据为主".into(),
        });
    }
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
