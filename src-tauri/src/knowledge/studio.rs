//! 工作室（2.0 C1–C4）的材料抽样。
//!
//! 摘要、测验和闪卡没有问题可以检索，所以按章节均匀抽取正文片段：
//!   - 每篇文档先取每个章节的一个片段，再取第二个，依此类推；
//!   - 章节之间、章节之内都按「先首尾、再中点」的顺序取，预算不够时已选片段也分布在全文各处；
//!   - 多篇文档轮流取，直到片段数或估算 token 用完。
//! 只读本机索引，不调用任何模型。

use super::*;
use std::collections::VecDeque;

/// 多篇文档范围一次最多纳入的文档数。
pub(crate) const STUDIO_MAX_DOCUMENTS: usize = 20;
const STUDIO_MAX_LIBRARIES: usize = 16;
/// 一次最多发送的片段数；提示里编号 E1…E40。
pub(crate) const STUDIO_MAX_MATERIALS: usize = 40;
/// 片段部分的估算 token 上限；说明与输出另算。
pub(crate) const STUDIO_TOKEN_BUDGET: usize = 12_000;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StudioCoverage {
    pub file_name: String,
    pub path: String,
    /// 有正文的章节数。没有章节信息的正文算一个章节。
    pub sections: usize,
    pub chunks: usize,
    pub sampled_sections: usize,
    pub sampled_chunks: usize,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StudioSample {
    /// 按文档、再按原文位置排序。
    pub evidence: Vec<Evidence>,
    pub coverage: Vec<StudioCoverage>,
    pub gaps: Vec<RetrievalGap>,
    pub estimated_tokens: usize,
    /// 范围内全部正文的估算 token，界面据此说明抽样比例。
    pub total_tokens: usize,
}

pub(crate) fn validate_studio_paths(paths: &[String]) -> Result<(), String> {
    if paths.is_empty() {
        return Err("请至少选择一篇文档".into());
    }
    if paths.len() > STUDIO_MAX_DOCUMENTS {
        return Err(format!("一次最多选择 {STUDIO_MAX_DOCUMENTS} 篇文档"));
    }
    for path in paths {
        validate_path_input(path, "文档路径")?;
    }
    Ok(())
}

pub(crate) fn validate_studio_libraries(library_ids: &[String]) -> Result<(), String> {
    if library_ids.is_empty() {
        return Err("请至少选择一个知识库".into());
    }
    if library_ids.len() > STUDIO_MAX_LIBRARIES {
        return Err(format!("一次最多选择 {STUDIO_MAX_LIBRARIES} 个知识库"));
    }
    for id in library_ids {
        validate_id(id, "library id", MAX_DOCUMENT_ID)?;
    }
    Ok(())
}

/// 文档范围：每篇都必须已经提取过正文，且磁盘上的文件与索引一致；不一致时报错，不用旧正文。
/// 前端必须先对每篇调用 `knowledge_ensure_document` 并等提取完成。
pub(crate) fn sample_documents(paths: &[String]) -> Result<StudioSample, String> {
    validate_studio_paths(paths)?;
    let mut documents: Vec<DbDocumentRow> = Vec::new();
    for path in paths {
        let label = Path::new(path).file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_default();
        let document = with_global_db(|db| db.current_document_for_path(path))?
            .ok_or_else(|| format!("「{label}」还没有提取正文，请稍后重试"))?;
        if document.extraction_version.is_none() || document.chunk_count == 0 {
            return Err(format!("「{}」还没有可用的正文", document.name));
        }
        if sha256_file(Path::new(&document.path))? != document.hash {
            return Err(format!("「{}」在提取后被修改过，请等重新提取完成后再试", document.name));
        }
        if !documents.iter().any(|item| item.id == document.id) {
            documents.push(document);
        }
    }
    with_global_db(|db| {
        for document in &documents {
            let current = db.current_document_for_path(&document.path)?;
            let unchanged = current.as_ref().is_some_and(|row| {
                row.id == document.id && row.hash == document.hash && row.extraction_version == document.extraction_version
            });
            if !unchanged {
                return Err("文档索引在抽样期间发生变化，请重试".into());
            }
        }
        db.studio_sample(&documents, STUDIO_MAX_MATERIALS, STUDIO_TOKEN_BUDGET)
    })
}

/// 知识库范围：核对过范围版本后再抽样。
pub(crate) fn sample_libraries(library_ids: &[String]) -> Result<StudioSample, String> {
    validate_studio_libraries(library_ids)?;
    with_verified_scope(None, library_ids, |db, _scope| {
        let mut documents = db.selected_documents(library_ids)?;
        documents.sort_by(|a, b| a.path.cmp(&b.path));
        let mut sample = db.studio_sample(&documents, STUDIO_MAX_MATERIALS, STUDIO_TOKEN_BUDGET)?;
        if sample.evidence.is_empty() {
            sample.gaps.extend(library_ids.iter().map(|library_id| RetrievalGap::NoIndex {
                library_id: library_id.clone(),
                detail: "这个知识库还没有可用的正文；请等待提取完成".into(),
            }));
        }
        Ok(sample)
    })
}

/// 抽样计划的输入：一个片段所在的章节与估算 token。
#[derive(Clone, Debug)]
pub(crate) struct PlanChunk {
    pub(crate) section: Option<String>,
    pub(crate) tokens: usize,
}

/// 0..n 的取样顺序：先首尾，再逐层取中点。每个下标恰好出现一次。
pub(crate) fn spread_order(n: usize) -> Vec<usize> {
    if n == 0 {
        return Vec::new();
    }
    let mut order = vec![0];
    if n > 1 {
        order.push(n - 1);
    }
    let mut queue = VecDeque::from([(0usize, n - 1)]);
    while let Some((low, high)) = queue.pop_front() {
        if high <= low + 1 {
            continue;
        }
        let middle = low + (high - low) / 2;
        order.push(middle);
        queue.push_back((low, middle));
        queue.push_back((middle, high));
    }
    order
}

/// 一篇文档的候选顺序：第 k 轮从每个章节各取一个片段；章节与章节内的片段都按 `spread_order`。
fn candidate_order(chunks: &[PlanChunk]) -> VecDeque<usize> {
    let mut sections: Vec<Vec<usize>> = Vec::new();
    let mut by_key: HashMap<Option<&str>, usize> = HashMap::new();
    for (index, chunk) in chunks.iter().enumerate() {
        let slot = *by_key.entry(chunk.section.as_deref()).or_insert_with(|| {
            sections.push(Vec::new());
            sections.len() - 1
        });
        sections[slot].push(index);
    }
    let inner: Vec<Vec<usize>> = sections.iter().map(|items| spread_order(items.len())).collect();
    let deepest = sections.iter().map(Vec::len).max().unwrap_or(0);
    let mut queue = VecDeque::new();
    for round in 0..deepest {
        for section in spread_order(sections.len()) {
            if let Some(&local) = inner[section].get(round) {
                queue.push_back(sections[section][local]);
            }
        }
    }
    queue
}

/// 选出要发送的片段，返回 (文档序号, 片段序号)，按文档、再按片段序号排序。
/// 文档之间轮流取；放不进剩余预算的片段跳过，继续看后面的片段。
pub(crate) fn plan_sample(documents: &[Vec<PlanChunk>], max_items: usize, budget: usize) -> Vec<(usize, usize)> {
    let mut queues: Vec<VecDeque<usize>> = documents.iter().map(|chunks| candidate_order(chunks)).collect();
    let mut chosen = Vec::new();
    let mut used = 0usize;
    'rounds: loop {
        let mut progressed = false;
        for (document, queue) in queues.iter_mut().enumerate() {
            if chosen.len() >= max_items {
                break 'rounds;
            }
            while let Some(index) = queue.pop_front() {
                progressed = true;
                let tokens = documents[document][index].tokens;
                if used.saturating_add(tokens) > budget {
                    continue;
                }
                used += tokens;
                chosen.push((document, index));
                break;
            }
        }
        if !progressed {
            break;
        }
    }
    chosen.sort_unstable();
    chosen
}

impl KnowledgeDb {
    /// 在给定文档里按章节均匀抽样。没有提取完成的文档跳过，并写进缺口说明。
    pub(super) fn studio_sample(
        &self,
        documents: &[DbDocumentRow],
        max_items: usize,
        budget: usize,
    ) -> Result<StudioSample, String> {
        let mut usable: Vec<(&DbDocumentRow, Vec<ChunkRow>)> = Vec::new();
        let mut pending = 0usize;
        for document in documents {
            let Some(version) = document.extraction_version.as_deref() else {
                pending += 1;
                continue;
            };
            if !matches!(document.status, DocumentStatus::Ready | DocumentStatus::Partial { .. }) {
                pending += 1;
                continue;
            }
            let chunks = load_chunk_rows(&self.conn, &document.id, &document.hash, version)?;
            if chunks.is_empty() {
                pending += 1;
                continue;
            }
            usable.push((document, chunks));
        }

        let plan_input: Vec<Vec<PlanChunk>> = usable
            .iter()
            .map(|(document, chunks)| {
                let overhead = crate::codex_runner::estimate_visible_tokens(&document.name) + 24;
                chunks
                    .iter()
                    .map(|chunk| PlanChunk {
                        section: chunk.section_id.clone(),
                        tokens: crate::codex_runner::estimate_visible_tokens(&chunk.text) + overhead,
                    })
                    .collect()
            })
            .collect();
        let total_tokens = plan_input.iter().flatten().map(|chunk| chunk.tokens).sum::<usize>();
        let total_chunks = plan_input.iter().map(Vec::len).sum::<usize>();
        let chosen = plan_sample(&plan_input, max_items, budget);

        let mut headings: HashMap<(usize, String), Option<String>> = HashMap::new();
        let mut evidence = Vec::with_capacity(chosen.len());
        let mut estimated_tokens = 0usize;
        for &(document_index, chunk_index) in &chosen {
            let (document, chunks) = &usable[document_index];
            let chunk = &chunks[chunk_index];
            let mut next = evidence_from_chunk(&self.conn, document, chunk, EvidenceRole::CurrentClaim)?;
            // evidence_from_chunk 把章节 id 放在 section 里；这里换成标题，没有标题时留空，不把内部 id 发给模型。
            next.section = None;
            if let (Some(section_id), Some(version)) = (chunk.section_id.as_deref(), document.extraction_version.as_deref()) {
                let key = (document_index, section_id.to_owned());
                if !headings.contains_key(&key) {
                    let label = section_heading(&self.conn, &document.id, &document.hash, version, section_id)?;
                    headings.insert(key.clone(), label);
                }
                next.section = headings.get(&key).cloned().flatten();
            }
            estimated_tokens = estimated_tokens.saturating_add(estimate_evidence_tokens(&next));
            evidence.push(next);
        }

        let coverage = usable
            .iter()
            .enumerate()
            .map(|(document_index, (document, chunks))| {
                let sections = chunks.iter().map(|chunk| chunk.section_id.as_deref()).collect::<HashSet<_>>().len();
                let picked = chosen.iter().filter(|(index, _)| *index == document_index).map(|(_, chunk)| *chunk).collect::<Vec<_>>();
                let sampled_sections = picked.iter().map(|&index| chunks[index].section_id.as_deref()).collect::<HashSet<_>>().len();
                StudioCoverage {
                    file_name: document.name.clone(),
                    path: document.path.clone(),
                    sections,
                    chunks: chunks.len(),
                    sampled_sections,
                    sampled_chunks: picked.len(),
                }
            })
            .collect::<Vec<_>>();

        let mut gaps = Vec::new();
        if chosen.len() < total_chunks {
            gaps.push(RetrievalGap::Budget {
                detail: format!("范围内共 {total_chunks} 个正文片段，超过单次发送上限；按章节均匀抽取了 {} 个", chosen.len()),
            });
        }
        if pending > 0 {
            gaps.push(RetrievalGap::NoIndex {
                library_id: "pending".into(),
                detail: format!("{pending} 篇文档还没有提取完成，没有纳入"),
            });
        }
        Ok(StudioSample { evidence, coverage, gaps, estimated_tokens, total_tokens })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn chunks(sections: &[(&str, usize)], tokens: usize) -> Vec<PlanChunk> {
        sections
            .iter()
            .flat_map(|(section, count)| (0..*count).map(move |_| PlanChunk { section: Some((*section).to_owned()), tokens }))
            .collect()
    }

    #[test]
    fn spread_order_starts_with_both_ends_and_covers_every_index() {
        assert!(spread_order(0).is_empty());
        assert_eq!(spread_order(1), vec![0]);
        assert_eq!(spread_order(5), vec![0, 4, 2, 1, 3]);
        let mut order = spread_order(37);
        assert_eq!(&order[..3], &[0, 36, 18]);
        order.sort_unstable();
        assert_eq!(order, (0..37).collect::<Vec<_>>());
    }

    #[test]
    fn small_scope_is_sent_whole() {
        let documents = vec![chunks(&[("一", 2), ("二", 1)], 100)];
        assert_eq!(plan_sample(&documents, 40, 12_000), vec![(0, 0), (0, 1), (0, 2)]);
    }

    #[test]
    fn tight_budget_still_covers_every_chapter_and_both_ends() {
        // 10 章，每章 5 个片段；预算只够 10 个：每章各取一个。
        let sections: Vec<(String, usize)> = (0..10).map(|index| (format!("第{index}章"), 5)).collect();
        let refs: Vec<(&str, usize)> = sections.iter().map(|(name, count)| (name.as_str(), *count)).collect();
        let documents = vec![chunks(&refs, 100)];
        let chosen = plan_sample(&documents, 40, 1_000);
        assert_eq!(chosen.len(), 10);
        let chapters: HashSet<usize> = chosen.iter().map(|(_, index)| index / 5).collect();
        assert_eq!(chapters.len(), 10, "每一章都要有片段");
    }

    #[test]
    fn a_document_without_chapters_is_sampled_across_its_whole_length() {
        let documents = vec![(0..100).map(|_| PlanChunk { section: None, tokens: 100 }).collect::<Vec<_>>()];
        let chosen = plan_sample(&documents, 5, 12_000);
        let indexes: Vec<usize> = chosen.iter().map(|(_, index)| *index).collect();
        assert_eq!(indexes.first(), Some(&0));
        assert_eq!(indexes.last(), Some(&99), "不能只取开头");
        assert!(indexes.iter().any(|&index| (40..60).contains(&index)), "{indexes:?}");
    }

    #[test]
    fn several_documents_take_turns_and_oversized_chunks_are_skipped() {
        let mut first = chunks(&[("甲", 6)], 100);
        first[0].tokens = 5_000;
        let second = chunks(&[("乙", 6)], 100);
        let chosen = plan_sample(&[first, second], 6, 1_000);
        assert_eq!(chosen.iter().filter(|(document, _)| *document == 0).count(), 3);
        assert_eq!(chosen.iter().filter(|(document, _)| *document == 1).count(), 3);
        assert!(!chosen.contains(&(0, 0)), "放不进预算的片段跳过");
    }

    #[test]
    fn studio_scope_validation() {
        assert!(validate_studio_paths(&[]).is_err());
        assert!(validate_studio_paths(&vec!["/tmp/a.md".to_owned(); STUDIO_MAX_DOCUMENTS + 1]).is_err());
        let valid_path = std::env::temp_dir().join("a.md").to_string_lossy().into_owned();
        assert!(validate_studio_paths(&[valid_path]).is_ok());
        assert!(validate_studio_libraries(&[]).is_err());
        assert!(validate_studio_libraries(&vec!["lib".to_owned(); STUDIO_MAX_LIBRARIES + 1]).is_err());
        assert!(validate_studio_libraries(&["lib".to_owned()]).is_ok());
    }
}
