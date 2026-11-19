import type { PDFDocumentProxy } from "pdfjs-dist/types/src/display/api";
import type { PdfSource } from "./pdfSource";

export interface PdfSessionRecord {
  readonly identityPath: string;
  readonly realPath: string;
  readonly hash: string;
  readonly fingerprint: string;
  readonly pdf: PDFDocumentProxy;
  readonly source: PdfSource;
}

export interface PdfSessionLease extends PdfSessionRecord {
  /** Releases one owner/borrow reference; safe to call more than once. */
  release(): Promise<void>;
}

interface SessionEntry extends PdfSessionRecord {
  key: string;
  owners: number;
  borrowers: number;
  eligible: boolean;
  closing: boolean;
  pdfDestroyed: boolean;
  sourceReleased: boolean;
}

const sessions = new Map<string, SessionEntry>();
const latestByRealPath = new Map<string, SessionEntry>();

function sessionKey(realPath: string, hash: string): string {
  return `${realPath}\u0000${hash}`;
}

function leaseFor(entry: SessionEntry, kind: "owner" | "borrower"): PdfSessionLease {
  let released = false;
  if (kind === "owner") entry.owners += 1;
  else entry.borrowers += 1;
  return {
    identityPath: entry.identityPath,
    realPath: entry.realPath,
    hash: entry.hash,
    fingerprint: entry.fingerprint,
    pdf: entry.pdf,
    source: entry.source,
    release: async () => {
      if (released) return;
      released = true;
      if (kind === "owner") entry.owners = Math.max(0, entry.owners - 1);
      else entry.borrowers = Math.max(0, entry.borrowers - 1);
      await maybeDispose(entry);
    },
  };
}

async function maybeDispose(entry: SessionEntry): Promise<void> {
  if (entry.closing || entry.owners > 0 || entry.borrowers > 0) return;
  entry.closing = true;
  if (sessions.get(entry.key) === entry) sessions.delete(entry.key);
  if (latestByRealPath.get(entry.realPath) === entry) latestByRealPath.delete(entry.realPath);
  try {
    if (!entry.pdfDestroyed) {
      entry.pdfDestroyed = true;
      await entry.pdf.destroy();
    }
  } catch {
    // The source must still be closed if pdf.js already destroyed the proxy.
  }
  if (!entry.sourceReleased) {
    entry.sourceReleased = true;
    await entry.source.release().catch(() => undefined);
  }
}

export interface RegisterPdfSessionInput {
  identityPath: string;
  realPath: string;
  hash: string;
  pdf: PDFDocumentProxy;
  source: PdfSource;
}

/**
 * Registers an unlocked document. Passwords never enter this object; the
 * unlocked PDF proxy and its range source are the only reusable state.
 */
export function registerPdfSession(input: RegisterPdfSessionInput): PdfSessionLease {
  const key = sessionKey(input.realPath, input.hash);
  const previousLatest = latestByRealPath.get(input.realPath);
  if (previousLatest && previousLatest !== sessions.get(key)) previousLatest.eligible = false;
  const existing = sessions.get(key);
  if (existing && !existing.closing) {
    void input.pdf.destroy().catch(() => undefined);
    void input.source.release().catch(() => undefined);
    existing.eligible = true;
    latestByRealPath.set(input.realPath, existing);
    return leaseFor(existing, "owner");
  }
  const entry: SessionEntry = {
    key,
    identityPath: input.identityPath,
    realPath: input.realPath,
    hash: input.hash,
    fingerprint: input.source.fingerprint,
    pdf: input.pdf,
    source: input.source,
    owners: 0,
    borrowers: 0,
    eligible: true,
    closing: false,
    pdfDestroyed: false,
    sourceReleased: false,
  };
  sessions.set(key, entry);
  latestByRealPath.set(input.realPath, entry);
  return leaseFor(entry, "owner");
}

export interface BorrowPdfSessionInput {
  realPath: string;
  hash?: string;
}

/**
 * Borrow by the actual PDF path (and, when known, its raw hash). The logical
 * identity may intentionally differ for Office previews, so it is metadata,
 * not an eligibility gate.
 */
export function borrowPdfSession(input: BorrowPdfSessionInput): PdfSessionLease | null {
  const latest = latestByRealPath.get(input.realPath);
  if (!latest || !latest.eligible || latest.closing) return null;
  if (input.hash && latest.hash !== input.hash) return null;
  return leaseFor(latest, "borrower");
}

/**
 * 按打开时用的路径借用（2.0 F3 读 PDF 内嵌信息）。路径是符号链接时 realPath 与它不同，
 * 先按 realPath 找，找不到再按 identityPath 找。
 */
export function borrowPdfSessionForPath(path: string): PdfSessionLease | null {
  const direct = borrowPdfSession({ realPath: path });
  if (direct) return direct;
  for (const entry of latestByRealPath.values()) {
    if (entry.identityPath === path && entry.eligible && !entry.closing) return leaseFor(entry, "borrower");
  }
  return null;
}
