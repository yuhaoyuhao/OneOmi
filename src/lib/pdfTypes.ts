/** Coordinates in the page's intrinsic orientation, normalized to 0..1, top-left origin. */
export interface PdfRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PdfAnchor {
  /** Physical PDF page number, starting at 1. */
  page: number;
  /** SHA-256 of the opened PDF bytes. */
  documentHash: string;
  textSource: "text" | "ocr";
  rects: PdfRect[];
}

export interface PdfOcrLine {
  text: string;
  confidence: number;
  rect: PdfRect;
}

export interface PdfOcrResult {
  version: 1;
  width: number;
  height: number;
  lines: PdfOcrLine[];
}
