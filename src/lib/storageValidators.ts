import type { PdfAnchor, PdfRect } from "./pdfTypes";

// Shared building blocks for modules that validate a JSON document read from
// app data. Each module keeps its own error class and its own wording: the
// validators here only throw whatever `fail` builds, and the label passed by the
// caller is part of the message, so existing messages stay byte-for-byte equal.

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isFiniteInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && Number.isInteger(value);
}

export function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

export function clonePdfAnchor(pdf: PdfAnchor | undefined): PdfAnchor | undefined {
  if (!pdf) return undefined;
  return {
    page: pdf.page,
    documentHash: pdf.documentHash,
    textSource: pdf.textSource,
    rects: pdf.rects.map((rect) => ({ ...rect })),
  };
}

export type StorageErrorFactory = (message: string) => Error;

/**
 * The assertion signatures live on an interface because TypeScript only lets
 * an assertion function narrow its argument when the call target has an
 * explicit type annotation. A module therefore binds the ones it needs like
 * `const assertRecord: StorageValidators["assertRecord"] = validators.assertRecord;`.
 */
export interface StorageValidators {
  assertRecord(value: unknown, label: string): asserts value is Record<string, unknown>;
  /** Reject any key that is not in `keys`. */
  assertKeys(value: Record<string, unknown>, keys: readonly string[], label: string): void;
  /** `max` counts Unicode code points, not UTF-16 units. */
  assertString(value: unknown, label: string, max?: number): asserts value is string;
  assertNonEmptyString(value: unknown, label: string, max?: number): asserts value is string;
  assertNonNegativeInteger(value: unknown, label: string): asserts value is number;
  /** Rect in page-relative 0..1 coordinates. Checks only; the value is not copied. */
  assertPdfRect(value: unknown, label: string): asserts value is PdfRect;
  /** Anchor with a SHA-256 document hash and 1..500 rects. Checks only; the value is not copied. */
  assertPdfAnchor(value: unknown, label: string): asserts value is PdfAnchor;
}

/**
 * `defaultMaxChars` is the length limit `assertString` and `assertNonEmptyString`
 * apply when the caller passes none.
 */
export function createValidators(fail: StorageErrorFactory, defaultMaxChars = 20_000): StorageValidators {
  function assertRecord(value: unknown, label: string): asserts value is Record<string, unknown> {
    if (!isRecord(value)) throw fail(`${label} 必须是对象`);
  }

  function assertKeys(value: Record<string, unknown>, keys: readonly string[], label: string): void {
    const allowed = new Set(keys);
    for (const key of Object.keys(value)) {
      if (!allowed.has(key)) throw fail(`${label} 包含未知字段：${key}`);
    }
  }

  function assertString(value: unknown, label: string, max = defaultMaxChars): asserts value is string {
    if (typeof value !== "string") throw fail(`${label} 必须是字符串`);
    if (Array.from(value).length > max) throw fail(`${label} 超过长度上限`);
    if (value.includes("\0")) throw fail(`${label} 不能包含 NUL 字符`);
  }

  function assertNonEmptyString(value: unknown, label: string, max = defaultMaxChars): asserts value is string {
    assertString(value, label, max);
    if (value.trim().length === 0) throw fail(`${label} 不能为空`);
  }

  function assertNonNegativeInteger(value: unknown, label: string): asserts value is number {
    if (!isFiniteInteger(value) || value < 0) throw fail(`${label} 必须是非负整数`);
  }

  function assertPdfRect(value: unknown, label: string): asserts value is PdfRect {
    if (!isRecord(value)) throw fail(`${label} 必须是对象`);
    if (!["x", "y", "width", "height"].every((field) => isFiniteNumber(value[field]))) {
      throw fail(`${label} 坐标必须是有限数字`);
    }
    const x = value.x as number;
    const y = value.y as number;
    const width = value.width as number;
    const height = value.height as number;
    if (x < 0 || y < 0 || width <= 0 || height <= 0 || x + width > 1.001 || y + height > 1.001) {
      throw fail(`${label} 坐标范围无效`);
    }
  }

  function assertPdfAnchor(value: unknown, label: string): asserts value is PdfAnchor {
    if (!isRecord(value)) throw fail(`${label} 必须是对象`);
    if (!isFiniteInteger(value.page) || value.page <= 0) {
      throw fail(`${label}.page 必须是正整数`);
    }
    if (typeof value.documentHash !== "string" || !/^[0-9a-fA-F]{64}$/.test(value.documentHash)) {
      throw fail(`${label}.documentHash 必须是 64 位十六进制 SHA-256`);
    }
    if (value.textSource !== "text" && value.textSource !== "ocr") {
      throw fail(`${label}.textSource 只能是 text 或 ocr`);
    }
    if (!Array.isArray(value.rects) || value.rects.length < 1 || value.rects.length > 500) {
      throw fail(`${label}.rects 数量必须在 1..500 之间`);
    }
    value.rects.forEach((rect, index) => assertPdfRect(rect, `${label}.rects[${index}]`));
  }

  return { assertRecord, assertKeys, assertString, assertNonEmptyString, assertNonNegativeInteger, assertPdfRect, assertPdfAnchor };
}
