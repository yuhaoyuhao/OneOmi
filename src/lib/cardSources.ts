// 把别处的结果转成复习卡片（2.0 B12）。纯函数，不写盘。
import { sourceFromEvidence } from "./evidenceSource";
import type { Evidence, UnderstandingCheckV2 } from "./knowledgeTypes";
import type { NewStudyCard } from "./studyCards";

const KIND_LABEL: Record<UnderstandingCheckV2["kind"], string> = {
  correct: "理解正确",
  missing: "有遗漏",
  misread: "可能误读",
  unsupported: "材料不足",
};

function locate(evidence: Evidence): string {
  return `${evidence.fileName}${evidence.page ? ` · 第 ${evidence.page} 页` : evidence.section ? ` · ${evidence.section}` : ""}`;
}

/**
 * 理解检查里判为有偏差的一条（遗漏、误读、材料不足）转成问答卡：
 * 正面是检查指出的问题，背面是原文出处和建议。判为「理解正确」的不转。
 */
export function cardFromCheck(check: UnderstandingCheckV2, originId: string, evidenceById: ReadonlyMap<string, Evidence>): NewStudyCard | null {
  if (check.kind === "correct") return null;
  const cited = check.sources
    .map((source) => ({ quote: source.exactQuote, evidence: evidenceById.get(source.evidenceId) }))
    .filter((item): item is { quote: string; evidence: Evidence } => item.evidence !== undefined);
  const back = [
    ...cited.map((item) => `「${item.quote}」——${locate(item.evidence)}`),
    check.suggestion.trim() ? `建议：${check.suggestion.trim()}` : "",
  ].filter(Boolean).join("\n");
  const first = cited[0];
  return {
    front: `【${KIND_LABEL[check.kind]}】${check.text.trim()}\n原文是怎么说的？`,
    back: back || "这条检查没有给出原文出处。",
    ...(first ? { source: sourceFromEvidence(first.evidence, first.quote) } : {}),
    origin: "check",
    originId,
  };
}
