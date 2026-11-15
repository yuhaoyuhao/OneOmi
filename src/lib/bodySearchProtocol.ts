/**
 * Pure protocol helpers for the command-palette body search.
 *
 * This file deliberately has no Tauri or React imports.  Keeping the request
 * shape here makes the search boundary easy to validate without opening an
 * application window or touching the user's local files.
 */

export interface BodySearchPdfAnchor {
  page: number;
  documentHash: string;
  textSource: "text" | "ocr";
  rects: Array<{ x: number; y: number; width: number; height: number }>;
}

export interface BodySearchEvidence {
  id: string;
  path: string;
  fileName: string;
  section: string | null;
  page: number | null;
  text: string;
  quote: string;
  start: number;
  end: number;
  prefix: string;
  suffix: string;
  docHash: string;
  extractionVersion: string;
  pdf?: BodySearchPdfAnchor;
}

export interface BodySearchResult extends BodySearchEvidence {
  heading: string;
}

export function bodySearchResultFromEvidence(evidence: BodySearchEvidence): BodySearchResult {
  const heading = evidence.section?.trim() || (evidence.page ? `第 ${evidence.page} 页` : "正文");
  return { ...evidence, heading };
}

export function bodySearchDetail(result: BodySearchResult): string {
  const location = [result.section?.trim(), result.page ? `第 ${result.page} 页` : ""]
    .filter(Boolean)
    .join(" · ");
  return [result.fileName || result.path.split(/[\\/]/).pop() || result.path, location]
    .filter(Boolean)
    .join(" · ");
}
