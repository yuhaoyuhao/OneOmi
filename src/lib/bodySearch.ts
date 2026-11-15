import { api } from "./api";
import type { Evidence } from "./knowledgeTypes";
import {
  bodySearchResultFromEvidence,
  type BodySearchResult,
} from "./bodySearchProtocol";

export type BodySearchResponse =
  | { status: "ready"; results: BodySearchResult[]; warning?: string }
  | { status: "unavailable"; results: []; reason: string };

const MAX_RESULTS = 12;

function evidenceToBodyResult(evidence: Evidence): BodySearchResult {
  return bodySearchResultFromEvidence({
    id: evidence.id,
    path: evidence.path,
    fileName: evidence.fileName,
    section: evidence.section,
    page: evidence.page,
    text: evidence.text,
    quote: evidence.quote,
    start: evidence.start,
    end: evidence.end,
    prefix: evidence.prefix,
    suffix: evidence.suffix,
    docHash: evidence.docHash,
    extractionVersion: evidence.extractionVersion,
    pdf: evidence.pdf,
  });
}

export async function searchBody(query: string, currentPath?: string): Promise<BodySearchResponse> {
  const trimmed = query.trim();
  if (trimmed.length < 1) return { status: "ready", results: [] };

  const libraries = await api.knowledgeLibraries();
  const libraryIds = libraries.map((library) => library.id).filter(Boolean);
  if (libraryIds.length === 0) {
    return { status: "unavailable", results: [], reason: "还没有可搜索的本地正文索引" };
  }
  // The native command decides whether each document is actually indexed and
  // whether its on-disk hash is still current.  The previous UI-side filter
  // incorrectly hid paused/scanning libraries that already had usable chunks.
  void currentPath;
  const response = await api.knowledgeSearchText({ query: trimmed, libraryIds, maxResults: MAX_RESULTS });
  if (response.status === "noIndex") {
    return { status: "unavailable", results: [], reason: "还没有可搜索的本地正文索引" };
  }
  if (response.status === "stale" && response.results.length === 0) {
    return { status: "unavailable", results: [], reason: "正文索引已过期，请先重新扫描知识库" };
  }

  const results = response.results
    .filter((evidence) => Boolean(evidence.path && evidence.text.trim()))
    .slice(0, MAX_RESULTS)
    .map(evidenceToBodyResult);
  const staleCount = response.staleDocuments?.length ?? 0;
  return {
    status: "ready",
    results,
    warning: staleCount > 0 ? `有 ${staleCount} 个文件的正文索引已过期，结果可能不完整` : undefined,
  };
}

export { bodySearchDetail, bodySearchResultFromEvidence } from "./bodySearchProtocol";
export type { BodySearchResult } from "./bodySearchProtocol";
