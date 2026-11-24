import { api } from "./api";
import type { PDFDataRangeTransport } from "pdfjs-dist/types/src/display/api";

/** The range size used by pdf.js for local PDF reads. */
export const PDF_RANGE_CHUNK_SIZE = 256 * 1024;
/** Never let one IPC request grow beyond the native reader contract. */
export const PDF_MAX_CHUNK_SIZE = 4 * 1024 * 1024;
const BASE64_CHUNK_UNITS = 1 << 21;

/** Both the reader and background extraction can be the first PDF.js caller. */
export async function loadPdfJs() {
  const [pdfjs, worker] = await Promise.all([
    import("pdfjs-dist"),
    import("pdfjs-dist/build/pdf.worker.min.mjs?url"),
  ]);
  pdfjs.GlobalWorkerOptions.workerSrc = worker.default;
  return pdfjs;
}

export function pdfAssetOptions() {
  if (typeof window === "undefined") return {};
  try {
    const base = new URL("/pdfjs/", window.location.href);
    return {
      cMapUrl: new URL("cmaps/", base).href,
      cMapPacked: true,
      standardFontDataUrl: new URL("standard_fonts/", base).href,
    };
  } catch {
    return {};
  }
}

export interface PdfFileReaderInfo {
  id: string;
  size: number;
  fingerprint: string;
}

/** The raw IPC boundary is intentionally kept here instead of widening api.ts. */
export interface PdfReaderApi {
  openFileReader?: (path: string) => Promise<PdfFileReaderInfo>;
  readFileChunk?: (id: string, offset: number, length: number) => Promise<unknown>;
  hashFileReader?: (id: string) => Promise<string>;
  closeFileReader?: (id: string) => Promise<void> | void;
  readBinaryFile?: (path: string) => Promise<{ path?: string; size: number; base64: string }>;
}

export type PdfRangeTransport = PDFDataRangeTransport;

export interface PdfRangeTransportConstructor {
  new (
    length: number,
    initialData: Uint8Array | null,
    progressiveDone?: boolean,
    contentDispositionFilename?: string,
  ): PDFDataRangeTransport;
}

export interface PdfSourceDocumentOptions {
  data?: Uint8Array;
  range?: PdfRangeTransport;
  rangeChunkSize?: number;
  disableAutoFetch?: boolean;
  disableStream?: boolean;
}

export type PdfJsDocumentOptions = PdfSourceDocumentOptions;

export interface PdfSource {
  readonly kind: "range" | "memory";
  readonly path: string;
  readonly realPath: string;
  readonly size: number;
  readonly fingerprint: string;
  readonly readerId?: string;
  readonly transport?: PdfRangeTransport;
  readonly data?: Uint8Array;
  /** Computes the raw PDF hash without materializing the file in JavaScript. */
  hash(): Promise<string>;
  /** Idempotently aborts pending ranges and closes the native reader. */
  release(): Promise<void>;
  /** Returns the first range error observed by the transport, if any. */
  getError(): Error | null;
  /** Subscribes to native range/file-guard failures. */
  onError(listener: (error: Error) => void): () => void;
  documentOptions(): PdfSourceDocumentOptions;
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

function fileNameOf(path: string): string {
  const parts = path.split(/[\\/]/u);
  return parts[parts.length - 1] || path;
}

function base64ByteLength(base64: string): number {
  if (base64.length % 4 !== 0) return Math.ceil((base64.length * 3) / 4);
  const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
  return (base64.length / 4) * 3 - padding;
}

/** Kept chunked for the small/legacy test adapter and non-PDF callers. */
export function decodeBase64(base64: string): Uint8Array {
  let bytes = new Uint8Array(base64ByteLength(base64));
  let filled = 0;
  const step = BASE64_CHUNK_UNITS * 4;
  for (let offset = 0; offset < base64.length; offset += step) {
    const binary = globalThis.atob(base64.slice(offset, Math.min(base64.length, offset + step)));
    if (filled + binary.length > bytes.length) {
      const grown = new Uint8Array(Math.max(filled + binary.length, bytes.length * 2));
      grown.set(bytes.subarray(0, filled));
      bytes = grown;
    }
    for (let index = 0; index < binary.length; index += 1) bytes[filled + index] = binary.charCodeAt(index);
    filled += binary.length;
  }
  if (filled === bytes.length) return bytes;
  return bytes.slice(0, filled);
}

export async function sha256Hex(input: Uint8Array | string): Promise<string> {
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : input;
  const cryptoApi = globalThis.crypto;
  if (!cryptoApi?.subtle) throw new Error("当前运行环境没有可用的 SHA-256 实现");
  const source = bytes.byteOffset === 0
    && bytes.byteLength === bytes.buffer.byteLength
    && bytes.buffer instanceof ArrayBuffer
    ? bytes.buffer
    : new Uint8Array(bytes).buffer;
  const digest = await cryptoApi.subtle.digest("SHA-256", source as BufferSource);
  return Array.from(new Uint8Array(digest), (value) => value.toString(16).padStart(2, "0")).join("");
}

function toBytes(value: unknown): Uint8Array {
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  throw new Error("文件块 IPC 返回的不是原始 ArrayBuffer");
}

function readerApiOf(value?: PdfReaderApi): PdfReaderApi {
  return value ?? (api as unknown as PdfReaderApi);
}

export function getPdfReaderApi(): PdfReaderApi {
  return readerApiOf();
}

export function hasRangeReaderApi(readerApi: PdfReaderApi): boolean {
  return typeof readerApi.openFileReader === "function"
    && typeof readerApi.readFileChunk === "function"
    && typeof readerApi.hashFileReader === "function"
    && typeof readerApi.closeFileReader === "function";
}

function hasAnyRangeReaderMethod(readerApi: PdfReaderApi): boolean {
  return [readerApi.openFileReader, readerApi.readFileChunk, readerApi.hashFileReader, readerApi.closeFileReader]
    .some((method) => typeof method === "function");
}

function validateReaderInfo(info: PdfFileReaderInfo): PdfFileReaderInfo {
  if (!info || typeof info.id !== "string" || info.id.length === 0) throw new Error("文件读取器没有返回有效 id");
  if (!Number.isSafeInteger(info.size) || info.size < 0) throw new Error("文件读取器没有返回有效 size");
  if (typeof info.fingerprint !== "string") throw new Error("文件读取器没有返回有效 fingerprint");
  return info;
}

function createRangeTransport(
  info: PdfFileReaderInfo,
  filename: string,
  readerApi: PdfReaderApi,
  Transport: PdfRangeTransportConstructor,
  onError: (error: Error) => void,
): PdfRangeTransport {
  const transport = new Transport(info.size, null, false, filename);
  let aborted = false;
  const pending = new Set<Promise<void>>();
  const nativeAbort = transport.abort?.bind(transport);

  const readChunk = async (offset: number, length: number): Promise<Uint8Array> => {
    const raw = await readerApi.readFileChunk!(info.id, offset, length);
    const chunk = toBytes(raw);
    if (chunk.byteLength !== length) {
      throw new Error(`PDF 文件块长度变化：请求 ${length} 字节，收到 ${chunk.byteLength} 字节`);
    }
    return chunk;
  };

  const readRange = async (begin: number, end: number): Promise<Uint8Array> => {
    if (!Number.isSafeInteger(begin) || !Number.isSafeInteger(end) || begin < 0 || end <= begin || end > info.size) {
      throw new Error(`PDF 范围无效：${begin}-${end}`);
    }
    const length = end - begin;
    if (!Number.isSafeInteger(length) || length <= 0 || length > info.size) {
      throw new Error(`PDF 范围长度无效：${length}`);
    }
    let output: Uint8Array;
    try {
      // pdf.js 4.x consumes one logical range reader with one transferable
      // buffer. Native IPC remains bounded below; only this requested range
      // is materialized, never the whole file.
      output = new Uint8Array(length);
    } catch {
      throw new Error(`PDF 逻辑范围过大，无法分配 ${length} 字节缓冲区`);
    }
    let filled = 0;
    while (filled < length) {
      const chunkLength = Math.min(PDF_MAX_CHUNK_SIZE, length - filled);
      const chunk = await readChunk(begin + filled, chunkLength);
      output.set(chunk, filled);
      filled += chunk.byteLength;
    }
    return output;
  };

  transport.requestDataRange = (begin, end) => {
    if (aborted) return;
    const work = readRange(begin, end)
      .then((chunk) => {
        if (aborted) return;
        transport.onDataRange(begin, chunk);
        transport.onDataProgress?.(end, info.size);
      })
      .catch((cause: unknown) => {
        if (aborted) return;
        const error = asError(cause);
        onError(error);
      })
      .finally(() => { pending.delete(work); });
    pending.add(work);
  };
  transport.abort = () => {
    if (aborted) return;
    aborted = true;
    pending.clear();
    nativeAbort?.();
  };
  return transport;
}

export interface OpenPdfSourceOptions {
  api?: PdfReaderApi;
  pdfjs?: { PDFDataRangeTransport?: PdfRangeTransportConstructor };
}

export async function openPdfSource(path: string, options: OpenPdfSourceOptions = {}): Promise<PdfSource> {
  const readerApi = readerApiOf(options.api);
  const completeRangeApi = hasRangeReaderApi(readerApi);
  if (hasAnyRangeReaderMethod(readerApi) && !completeRangeApi) {
    throw new Error("PDF 范围读取器接口不完整，已停止回退整文件读取");
  }

  if (completeRangeApi) {
    const Transport = options.pdfjs?.PDFDataRangeTransport;
    if (!Transport) throw new Error("当前 pdf.js 不支持 PDFDataRangeTransport");
    const info = validateReaderInfo(await readerApi.openFileReader!(path));
    let released = false;
    let releasePromise: Promise<void> | null = null;
    let hashPromise: Promise<string> | null = null;
    let firstError: Error | null = null;
    const errorListeners = new Set<(error: Error) => void>();
    const reportError = (error: Error) => {
      if (firstError) return;
      firstError = error;
      for (const listener of errorListeners) listener(error);
    };
    let transport: PdfRangeTransport;
    try {
      transport = createRangeTransport(info, fileNameOf(path), readerApi, Transport, reportError);
    } catch (error) {
      await Promise.resolve(readerApi.closeFileReader!(info.id)).catch(() => undefined);
      throw error;
    }
    const source: PdfSource = {
      kind: "range",
      path,
      realPath: path,
      size: info.size,
      fingerprint: info.fingerprint,
      readerId: info.id,
      transport,
      hash: () => {
        if (released) return Promise.reject(new Error("PDF 文件读取器已关闭"));
        hashPromise ??= Promise.resolve(readerApi.hashFileReader!(info.id)).then((hash) => {
          if (typeof hash !== "string" || hash.length === 0) throw new Error("文件读取器没有返回有效 SHA-256");
          return hash;
        });
        return hashPromise;
      },
      release: () => {
        if (releasePromise) return releasePromise;
        released = true;
        transport.abort();
        // Native close is also the cancellation channel for hashFileReader;
        // waiting for the hash before closing would deadlock that contract.
        void hashPromise?.catch(() => undefined);
        releasePromise = Promise.resolve(readerApi.closeFileReader!(info.id)).then(() => undefined);
        return releasePromise;
      },
      getError: () => firstError,
      onError: (listener) => {
        if (firstError) {
          listener(firstError);
          return () => {};
        }
        errorListeners.add(listener);
        return () => errorListeners.delete(listener);
      },
      documentOptions: () => ({
        range: transport,
        rangeChunkSize: PDF_RANGE_CHUNK_SIZE,
        disableAutoFetch: true,
        disableStream: true,
      }),
    };
    return source;
  }

  if (typeof readerApi.readBinaryFile !== "function") throw new Error("当前环境没有可用的 PDF 文件读取接口");
  const binary = await readerApi.readBinaryFile(path);
  const data = decodeBase64(binary.base64);
  const size = Number.isSafeInteger(binary.size) && binary.size >= 0 ? binary.size : data.byteLength;
  return {
    kind: "memory",
    path,
    realPath: path,
    size,
    fingerprint: `legacy:${path}:${size}`,
    data,
    hash: () => sha256Hex(data),
    release: async () => {},
    getError: () => null,
    onError: () => () => {},
    documentOptions: () => ({ data }),
  };
}
