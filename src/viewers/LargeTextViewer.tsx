import { invoke } from "@tauri-apps/api/core";
import { useEffect, useMemo, useRef, useState } from "react";

const TEXT_PAGE_BYTES = 256 * 1024;
const MAX_PAGE_CACHE = 4;

export interface LargeTextViewerProps {
  path: string;
}

interface TextPage {
  text: string;
  nextOffset: number;
  eof: boolean;
  size: number;
  encoding: string;
  fingerprint: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonNegativeInteger(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`文本分页响应的 ${label} 不合法`);
  }
  return value;
}

function parseTextPage(value: unknown): TextPage {
  if (!isRecord(value) || typeof value.text !== "string" || typeof value.eof !== "boolean") {
    throw new Error("文本分页响应格式不合法");
  }
  if (typeof value.encoding !== "string" || typeof value.fingerprint !== "string") {
    throw new Error("文本分页响应缺少编码或文件指纹");
  }
  return {
    text: value.text,
    nextOffset: nonNegativeInteger(value.nextOffset, "nextOffset"),
    eof: value.eof,
    size: nonNegativeInteger(value.size, "size"),
    encoding: value.encoding,
    fingerprint: value.fingerprint,
  };
}

function errorMessage(error: unknown): string {
  if (isRecord(error) && typeof error.message === "string") return error.message;
  return String(error);
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MiB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GiB`;
}

function cacheKey(path: string, offset: number): string {
  return `${path}\u0000${offset}`;
}

function readCached(cache: Map<string, TextPage>, key: string): TextPage | undefined {
  const value = cache.get(key);
  if (value) {
    cache.delete(key);
    cache.set(key, value);
  }
  return value;
}

function writeCached(cache: Map<string, TextPage>, key: string, value: TextPage): void {
  cache.delete(key);
  cache.set(key, value);
  while (cache.size > MAX_PAGE_CACHE) {
    const oldest = cache.keys().next().value;
    if (typeof oldest !== "string") break;
    cache.delete(oldest);
  }
}

function clearPathCache(cache: Map<string, TextPage>, path: string): void {
  const prefix = `${path}\u0000`;
  for (const key of cache.keys()) {
    if (key.startsWith(prefix)) cache.delete(key);
  }
}

// İ 等字符的小写会变长；逐码元折叠保持偏移与原文 1:1，高亮才不会错位。
function foldForSearch(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i += 1) {
    const lower = text[i].toLowerCase();
    out += lower.length === 1 ? lower : lower[0];
  }
  return out;
}

function searchSegments(text: string, positions: number[], length: number, current: number): Array<string | JSX.Element> {
  const parts: Array<string | JSX.Element> = [];
  let cursor = 0;
  positions.forEach((start, index) => {
    if (start > cursor) parts.push(text.slice(cursor, start));
    parts.push(
      <mark key={index} data-current={index === current ? "true" : undefined} style={{ background: index === current ? "#ffb300" : "#fff3b0", color: "inherit" }}>
        {text.slice(start, start + length)}
      </mark>,
    );
    cursor = start + length;
  });
  if (cursor < text.length) parts.push(text.slice(cursor));
  return parts;
}

/** 大文本只把当前字节页放进 DOM；搜索范围也明确限制在当前页。 */
export function LargeTextViewer({ path }: LargeTextViewerProps) {
  const [offset, setOffset] = useState(0);
  const [offsetInput, setOffsetInput] = useState("0");
  const [query, setQuery] = useState("");
  const [searchCursor, setSearchCursor] = useState(0);
  const [page, setPage] = useState<TextPage | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reloadToken, setReloadToken] = useState(0);
  const cache = useRef(new Map<string, TextPage>());
  const requestGeneration = useRef(0);
  const fingerprint = useRef<string | null>(null);
  const loadedReloadToken = useRef(0);

  useEffect(() => {
    setOffset(0);
    setOffsetInput("0");
    setQuery("");
    setSearchCursor(0);
    cache.current.clear();
    fingerprint.current = null;
  }, [path]);

  useEffect(() => {
    const generation = ++requestGeneration.current;
    let dead = false;
    setPage(null);
    setError(null);
    setBusy(true);
    const key = cacheKey(path, offset);
    const forceReload = reloadToken !== loadedReloadToken.current;
    const cached = forceReload ? undefined : readCached(cache.current, key);
    if (cached && (!fingerprint.current || cached.fingerprint === fingerprint.current)) {
      fingerprint.current = cached.fingerprint;
      loadedReloadToken.current = reloadToken;
      setPage(cached);
      setBusy(false);
      return () => {
        dead = true;
      };
    }
    if (cached) clearPathCache(cache.current, path);

    void (async () => {
      try {
        const raw = await invoke<unknown>("text_page", {
          path,
          offset,
          maxBytes: TEXT_PAGE_BYTES,
        });
        const next = parseTextPage(raw);
        if (dead || generation !== requestGeneration.current) return;
        if (fingerprint.current && fingerprint.current !== next.fingerprint) {
          clearPathCache(cache.current, path);
        }
        fingerprint.current = next.fingerprint;
        loadedReloadToken.current = reloadToken;
        writeCached(cache.current, key, next);
        setPage(next);
      } catch (cause) {
        if (!dead && generation === requestGeneration.current) setError(errorMessage(cause));
      } finally {
        if (!dead && generation === requestGeneration.current) setBusy(false);
      }
    })();

    return () => {
      dead = true;
    };
  }, [path, offset, reloadToken]);

  const matches = useMemo(() => {
    if (!page || query.length === 0) return [];
    const source = foldForSearch(page.text);
    const needle = foldForSearch(query);
    const positions: number[] = [];
    let cursor = 0;
    while (cursor < source.length) {
      const found = source.indexOf(needle, cursor);
      if (found < 0) break;
      positions.push(found);
      cursor = found + Math.max(1, needle.length);
    }
    return positions;
  }, [page, query]);

  useEffect(() => {
    setSearchCursor(0);
  }, [page, query]);

  useEffect(() => {
    if (matches.length === 0) return;
    document.querySelector<HTMLElement>("[data-current]")?.scrollIntoView?.({ block: "nearest" });
  }, [matches, searchCursor]);

  const jumpOffset = () => {
    if (!page) return;
    const parsed = Number(offsetInput.trim());
    if (!Number.isSafeInteger(parsed) || parsed < 0) return;
    const next = Math.min(parsed, page.size);
    setOffset(next);
    setOffsetInput(String(next));
  };
  const previousOffset = Math.max(0, offset - TEXT_PAGE_BYTES);
  const canPrevious = offset > 0;
  const canNext = Boolean(page && !page.eof && page.nextOffset > offset);
  const stepSearch = (direction: -1 | 1) => {
    if (matches.length === 0) return;
    setSearchCursor((current) => (current + direction + matches.length) % matches.length);
  };
  const refresh = () => setReloadToken((value) => value + 1);

  if (error) {
    return (
      <div className="center-msg" role="alert">
        <h2>大文本分页读取失败</h2>
        <p className="hint">{error}</p>
      </div>
    );
  }
  if (!page) {
    return <div className="center-msg" role="status"><span className="spin" />{busy ? "正在读取文本页…" : "正在准备文本页…"}</div>;
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", minHeight: 0, flex: 1 }}>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 5, alignItems: "center", padding: "6px 10px", borderBottom: "1px solid var(--border)" }}>
        <button type="button" className="tool-btn" disabled={!canPrevious} onClick={() => { setOffset(previousOffset); setOffsetInput(String(previousOffset)); }}>上一页</button>
        <button type="button" className="tool-btn" disabled={!canNext} onClick={() => { if (page.nextOffset > offset) { setOffset(page.nextOffset); setOffsetInput(String(page.nextOffset)); } }}>下一页</button>
        <button type="button" className="tool-btn" onClick={refresh} disabled={busy}>刷新</button>
        <span className="hint" style={{ fontSize: 11 }}>
          字节 {offset.toLocaleString()}–{page.nextOffset.toLocaleString()} / {page.size.toLocaleString()}（{formatBytes(page.size)}）
        </span>
        <span style={{ flex: 1 }} />
        <label style={{ display: "inline-flex", gap: 4, alignItems: "center", fontSize: 11 }}>
          跳到字节
          <input aria-label="跳到字节位置" inputMode="numeric" value={offsetInput} onChange={(event) => setOffsetInput(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter") jumpOffset(); }} style={{ width: 96 }} />
          <button type="button" className="tool-btn" onClick={jumpOffset}>定位</button>
        </label>
      </div>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 5, alignItems: "center", padding: "4px 10px", borderBottom: "1px solid var(--border)", color: "var(--text-faint)", fontSize: 11 }}>
        <span>编码：{page.encoding}</span>
        <span>·</span>
        <span>文件大小：{formatBytes(page.size)}</span>
        <span>·</span>
        <label style={{ display: "inline-flex", gap: 4, alignItems: "center" }}>
          当前页搜索
          <input aria-label="当前页搜索" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="只搜索当前页" style={{ width: 150 }} />
        </label>
        <button type="button" className="tool-btn" disabled={matches.length === 0} onClick={() => stepSearch(-1)}>上一个</button>
        <button type="button" className="tool-btn" disabled={matches.length === 0} onClick={() => stepSearch(1)}>下一个</button>
        <span role="status">{query ? `当前页 ${matches.length.toLocaleString()} 个匹配${matches.length ? `，第 ${searchCursor + 1} 个` : ""}；不会扫描全文` : "搜索范围：当前页（不会扫描全文）"}</span>
        {busy && <span role="status" style={{ marginLeft: 8 }}>正在更新…</span>}
      </div>
      <div className="viewer-wrap" style={{ overflow: "auto" }}>
        <pre className="code-view" style={{ margin: 0, userSelect: "text", WebkitUserSelect: "text" }}>
          {matches.length === 0 ? page.text : searchSegments(page.text, matches, query.length, searchCursor)}
        </pre>
      </div>
    </div>
  );
}
