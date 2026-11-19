//! 全库问答的检索（2.0 A1）。
//!
//! 与 `knowledge_retrieve` 的区别：这里没有「当前文章」和选区，只按用户的
//! 问题在所选知识库里找证据。检索仍然只读本机索引：关键词走 SQLite FTS5，
//! 语义走随包的本地向量模型；不会调用任何远程服务。

use super::*;

/// 一次问答最多发送的证据条数。
pub(crate) const QUESTION_MAX_EVIDENCE: usize = 12;
const QUESTION_DEFAULT_EVIDENCE: usize = 8;
/// 单文档对话默认少取几条：范围小，排名靠后的片段多半不相关。
const DOCUMENT_DEFAULT_EVIDENCE: usize = 6;
/// 证据部分的估算 token 上限；问题与说明另算。
const QUESTION_TOKEN_BUDGET: usize = 6_000;
const QUESTION_MAX_CANDIDATES: usize = 200;
const QUESTION_MAX_CHARS: usize = 2_000;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct QuestionRetrievalRequest {
    pub question: String,
    pub library_ids: Vec<String>,
    /// 0 表示默认值。
    #[serde(default)]
    pub max_evidence: usize,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct QuestionRetrievalPacket {
    pub question: String,
    pub evidence: Vec<Evidence>,
    pub gaps: Vec<RetrievalGap>,
    /// 所选范围内已有正文索引的文档数。
    pub indexed_documents: usize,
    /// 本次是否用上了本地语义检索。
    pub semantic: bool,
    /// 全部候选证据的输入估算。
    pub estimated_tokens: usize,
    /// 每条证据的输入估算，与 `evidence` 一一对应。界面按用户勾选的证据求和，
    /// 不得把全部候选的估算当成勾选范围的估算显示。
    #[serde(default)]
    pub evidence_tokens: Vec<usize>,
}

pub(crate) fn validate_question_request(request: &QuestionRetrievalRequest) -> Result<(), String> {
    validate_text(&request.question, "问题", QUESTION_MAX_CHARS)?;
    if request.library_ids.is_empty() {
        return Err("全库问答至少需要选择一个知识库".into());
    }
    if request.library_ids.len() > 64 {
        return Err("全库问答的知识库不能超过 64 个".into());
    }
    for id in &request.library_ids {
        validate_id(id, "library id", MAX_DOCUMENT_ID)?;
    }
    if request.max_evidence > QUESTION_MAX_EVIDENCE {
        return Err(format!("证据条数不能超过 {QUESTION_MAX_EVIDENCE}"));
    }
    Ok(())
}

/// 单文档对话的检索请求：范围是一篇文档，按路径定位。
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DocumentQuestionRequest {
    pub question: String,
    pub path: String,
    /// 0 表示默认值。
    #[serde(default)]
    pub max_evidence: usize,
}

pub(crate) fn validate_document_question_request(request: &DocumentQuestionRequest) -> Result<(), String> {
    validate_text(&request.question, "问题", QUESTION_MAX_CHARS)?;
    validate_path_input(&request.path, "文档路径")?;
    if request.max_evidence > QUESTION_MAX_EVIDENCE {
        return Err(format!("证据条数不能超过 {QUESTION_MAX_EVIDENCE}"));
    }
    Ok(())
}

/// 生产入口：先补齐所选范围缺失的 chunk 向量（DB 锁外运行模型），再在
/// 核对过磁盘版本的范围内检索。语义检索不可用时退回关键词检索并写明缺口。
pub(crate) fn retrieve_for_question(request: QuestionRetrievalRequest) -> Result<QuestionRetrievalPacket, String> {
    validate_question_request(&request)?;
    let (query_vector, vector_gap) =
        question_vector(&request.question, || with_global_db(|db| db.embedding_work_for_libraries(&request.library_ids)));
    let mut packet = with_verified_scope(None, &request.library_ids, |db, _scope| {
        db.question_retrieve(&request, query_vector.as_deref())
    })?;
    note_vector_gap(&mut packet, vector_gap);
    Ok(packet)
}

/// 单文档对话（2.0 A4）的检索：只在当前这一篇文档里找证据。
/// 文档必须已经提取过正文（前端先调用 `knowledge_ensure_document` 并等提取完成），
/// 且磁盘上的文件与索引一致；不一致时报错，不用旧正文回答。
pub(crate) fn retrieve_for_document_question(request: DocumentQuestionRequest) -> Result<QuestionRetrievalPacket, String> {
    validate_document_question_request(&request)?;
    let document = with_global_db(|db| db.current_document_for_path(&request.path))?
        .ok_or_else(|| "这篇文档还没有提取正文，请稍后重试".to_string())?;
    if document.extraction_version.is_none() || document.chunk_count == 0 {
        return Err("这篇文档还没有可检索的正文".into());
    }
    if sha256_file(Path::new(&document.path))? != document.hash {
        return Err("文档在提取后被修改过，请等重新提取完成后再问".into());
    }
    let (query_vector, vector_gap) = question_vector(&request.question, || {
        with_global_db(|db| db.embedding_work_for_documents(std::slice::from_ref(&document)))
    });
    let mut packet = with_global_db(|db| {
        let current = db.current_document_for_path(&request.path)?;
        let unchanged = current.as_ref().is_some_and(|row| {
            row.id == document.id && row.hash == document.hash && row.extraction_version == document.extraction_version
        });
        if !unchanged {
            return Err("文档索引在检索期间发生变化，请重试".into());
        }
        let max_evidence = if request.max_evidence == 0 { DOCUMENT_DEFAULT_EVIDENCE } else { request.max_evidence };
        db.rank_question_evidence(request.question.trim(), max_evidence, std::slice::from_ref(&document), query_vector.as_deref())
    })?;
    note_vector_gap(&mut packet, vector_gap);
    Ok(packet)
}

/// 问题的查询向量，并在 DB 锁外补齐范围内缺失的 chunk 向量。
/// 返回 (向量, 是否有片段没能补齐)。本地语义模型不可用时向量为 None。
fn question_vector(
    question: &str,
    work: impl FnOnce() -> Result<Vec<EmbeddingChunkBatch>, String>,
) -> (Option<Vec<f32>>, bool) {
    let mut vector_gap = false;
    let query_vector = production_embedding_runtime().ok().and_then(|runtime| {
        let vector = embed_texts_batched(&runtime, vec![truncate_query_window(question.trim())])
            .ok()?
            .into_iter()
            .next()?;
        match work() {
            Ok(batches) => {
                'batches: for batch in batches {
                    for chunk_batch in batch.chunks.chunks(embedding::EMBEDDING_MAX_BATCH_SIZE) {
                        let texts = chunk_batch.iter().map(|(_, text)| text.clone()).collect::<Vec<_>>();
                        let Ok(vectors) = runtime.embed_texts(texts) else {
                            vector_gap = true;
                            break 'batches;
                        };
                        let stored = chunk_batch
                            .iter()
                            .cloned()
                            .zip(vectors)
                            .map(|((chunk_id, _), vector)| (chunk_id, vector))
                            .collect::<Vec<_>>();
                        if !store_batch_vectors(&batch, stored) {
                            vector_gap = true;
                        }
                    }
                }
            }
            Err(_) => vector_gap = true,
        }
        Some(vector)
    });
    (query_vector, vector_gap)
}

fn note_vector_gap(packet: &mut QuestionRetrievalPacket, vector_gap: bool) {
    if vector_gap {
        packet.gaps.push(RetrievalGap::NoIndex {
            library_id: "semantic".into(),
            detail: "部分片段的语义索引没有建好，本次语义检索不完整；下次检索会重试".into(),
        });
    }
}

impl KnowledgeDb {
    pub(super) fn question_retrieve(
        &self,
        request: &QuestionRetrievalRequest,
        query_vector: Option<&[f32]>,
    ) -> Result<QuestionRetrievalPacket, String> {
        validate_question_request(request)?;
        let max_evidence = if request.max_evidence == 0 { QUESTION_DEFAULT_EVIDENCE } else { request.max_evidence };
        let documents = self.selected_documents(&request.library_ids)?;
        let mut packet = self.rank_question_evidence(request.question.trim(), max_evidence, &documents, query_vector)?;
        if packet.evidence.is_empty() && packet.indexed_documents == 0 {
            packet.gaps = request
                .library_ids
                .iter()
                .map(|library_id| RetrievalGap::NoIndex {
                    library_id: library_id.clone(),
                    detail: "这个知识库还没有可检索的正文；请等待提取完成".into(),
                })
                .collect();
        }
        Ok(packet)
    }

    /// 在给定文档范围内按问题排序证据：关键词检索，加上可用时的语义检索。
    pub(super) fn rank_question_evidence(
        &self,
        question: &str,
        max_evidence: usize,
        documents: &[DbDocumentRow],
        query_vector: Option<&[f32]>,
    ) -> Result<QuestionRetrievalPacket, String> {
        let chunks = self.load_selected_chunks(documents)?;
        let indexed_documents = documents
            .iter()
            .filter(|document| document.extraction_version.is_some() && document.chunk_count > 0)
            .count();
        let mut gaps = Vec::new();
        if chunks.is_empty() {
            return Ok(QuestionRetrievalPacket {
                question: question.to_owned(),
                evidence: Vec::new(),
                gaps,
                indexed_documents: 0,
                semantic: false,
                estimated_tokens: 0,
                evidence_tokens: Vec::new(),
            });
        }

        let mut queries = Vec::new();
        push_query_windows(&mut queries, question, EvidenceRole::CurrentClaim);
        let mut ranked = lexical_rank(&self.conn, &chunks, &queries, QUESTION_MAX_CANDIDATES)?;
        let mut semantic = false;
        match query_vector {
            Some(vector) => {
                let spec = [QuerySpec { text: truncate_query_window(question), role: EvidenceRole::CurrentClaim }];
                let by_meaning = semantic_rank(
                    &self.conn,
                    &chunks,
                    &spec,
                    &[vector.to_vec()],
                    embedding::EMBEDDING_MODEL_ID,
                    embedding::EMBEDDING_MODEL_REVISION,
                    QUESTION_MAX_CANDIDATES,
                )?;
                semantic = !by_meaning.is_empty();
                ranked = fuse_ranked(ranked, by_meaning, QUESTION_MAX_CANDIDATES);
            }
            None => gaps.push(RetrievalGap::NoIndex {
                library_id: "semantic".into(),
                detail: "本地语义检索不可用，本次只用关键词检索".into(),
            }),
        }

        let by_id: HashMap<&str, &DbDocumentRow> =
            documents.iter().map(|document| (document.id.as_str(), document)).collect();
        let mut evidence: Vec<Evidence> = Vec::new();
        let mut seen = HashSet::new();
        let mut estimated_tokens = 0usize;
        let mut evidence_tokens = Vec::new();
        let mut budget_noted = false;
        for candidate in ranked {
            if evidence.len() >= max_evidence {
                break;
            }
            let Some(document) = by_id.get(candidate.chunk.document_id.as_str()) else { continue };
            let mut next = evidence_from_chunk(&self.conn, document, &candidate.chunk, EvidenceRole::CurrentClaim)?;
            if !seen.insert(normalize_for_dedupe(&next.text)) {
                continue;
            }
            let tokens = estimate_evidence_tokens(&next);
            if estimated_tokens.saturating_add(tokens) > QUESTION_TOKEN_BUDGET {
                if !budget_noted {
                    budget_noted = true;
                    gaps.push(RetrievalGap::Budget {
                        detail: "证据总量超过本次发送上限，排名靠后的片段没有纳入".into(),
                    });
                }
                continue;
            }
            if let (Some(section_id), Some(version)) = (candidate.chunk.section_id.as_deref(), document.extraction_version.as_deref()) {
                if let Some(label) = section_heading(&self.conn, &document.id, &document.hash, version, section_id)? {
                    next.section = Some(label);
                }
            }
            estimated_tokens = estimated_tokens.saturating_add(tokens);
            evidence_tokens.push(tokens);
            evidence.push(next);
        }
        if evidence.is_empty() {
            gaps.push(RetrievalGap::NoMatch {
                query: question.chars().take(80).collect(),
                detail: "没有找到与问题相关的正文片段".into(),
            });
        }
        Ok(QuestionRetrievalPacket {
            question: question.to_owned(),
            evidence,
            gaps,
            indexed_documents,
            semantic,
            estimated_tokens,
            evidence_tokens,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request(question: &str, library_ids: Vec<String>) -> QuestionRetrievalRequest {
        QuestionRetrievalRequest { question: question.into(), library_ids, max_evidence: 0 }
    }

    #[test]
    fn question_request_validation_rejects_bad_input() {
        assert!(validate_question_request(&request("  ", vec!["lib".into()])).is_err());
        assert!(validate_question_request(&request("问题", Vec::new())).is_err());
        let mut too_many = request("问题", vec!["lib".into()]);
        too_many.max_evidence = QUESTION_MAX_EVIDENCE + 1;
        assert!(validate_question_request(&too_many).is_err());
        assert!(validate_question_request(&request("问题", vec!["lib".into()])).is_ok());
    }
}
