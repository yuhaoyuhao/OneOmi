import { invoke } from "@tauri-apps/api/core";
import { useEffect, useMemo, useRef, useState } from "react";

const ROW_PAGE_SIZE = 200;
const COLUMN_PAGE_SIZE = 40;
const MAX_PAGE_CACHE = 6;
const MAX_TABLE_SEARCH_QUERY_CHARS = 1024;
const MAX_TABLE_SEARCH_HITS = 100;

export interface PagedTableViewerProps {
  path: string;
  formulaPath?: string;
}

interface TablePage {
  rows: string[][];
  startRow: number;
  totalRows: number;
  totalCols: number;
  startCol: number;
  rowCount: number;
  delimiter: string;
  fingerprint: string;
}

interface TableSearchHit {
  row: number;
  column: number;
  excerpt: string;
}

interface TableSearchResult {
  hits: TableSearchHit[];
  truncated: boolean;
  fingerprint: string;
}

type TableMode = "values" | "formulas";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonNegativeInteger(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`表格分页响应的 ${label} 不合法`);
  }
  return value;
}

function parseTablePage(value: unknown): TablePage {
  if (!isRecord(value) || !Array.isArray(value.rows)) {
    throw new Error("表格分页响应格式不合法");
  }
  const rows = value.rows.map((row) => {
    if (!Array.isArray(row) || !row.every((cell) => typeof cell === "string")) {
      throw new Error("表格分页响应包含非文本单元格");
    }
    return row;
  });
  const rowCount = value.rowCount === undefined
    ? rows.length
    : nonNegativeInteger(value.rowCount, "rowCount");
  if (rowCount !== rows.length) {
    throw new Error("表格分页响应的 rowCount 与 rows 不一致");
  }
  if (typeof value.delimiter !== "string" || typeof value.fingerprint !== "string") {
    throw new Error("表格分页响应缺少分隔符或文件指纹");
  }
  return {
    rows,
    startRow: nonNegativeInteger(value.startRow, "startRow"),
    totalRows: nonNegativeInteger(value.totalRows, "totalRows"),
    totalCols: nonNegativeInteger(value.totalCols, "totalCols"),
    startCol: nonNegativeInteger(value.startCol, "startCol"),
    rowCount,
    delimiter: value.delimiter,
    fingerprint: value.fingerprint,
  };
}

function errorMessage(error: unknown): string {
  if (isRecord(error) && typeof error.message === "string") return error.message;
  return String(error);
}

function boundedStart(value: string, total: number, pageSize: number): number | null {
  const parsed = Number(value.trim());
  if (!Number.isFinite(parsed) || !Number.isSafeInteger(parsed) || parsed < 1) return null;
  const requested = parsed - 1;
  const maximum = Math.max(0, total - pageSize);
  return Math.min(requested, maximum);
}

function cacheKey(path: string, row: number, col: number): string {
  return `${path}\u0000${row}\u0000${col}`;
}

function readCached(cache: Map<string, TablePage>, key: string): TablePage | undefined {
  const value = cache.get(key);
  if (value) {
    cache.delete(key);
    cache.set(key, value);
  }
  return value;
}

function writeCached(cache: Map<string, TablePage>, key: string, value: TablePage): void {
  cache.delete(key);
  cache.set(key, value);
  while (cache.size > MAX_PAGE_CACHE) {
    const oldest = cache.keys().next().value;
    if (typeof oldest !== "string") break;
    cache.delete(oldest);
  }
}

function clearPathCache(cache: Map<string, TablePage>, path: string): void {
  const prefix = `${path}\u0000`;
  for (const key of cache.keys()) {
    if (key.startsWith(prefix)) cache.delete(key);
  }
}

function parseTableSearch(value: unknown): TableSearchResult {
  if (!isRecord(value) || !Array.isArray(value.hits) || typeof value.truncated !== "boolean" || typeof value.fingerprint !== "string") {
    throw new Error("表格搜索响应格式不合法");
  }
  if (value.hits.length > MAX_TABLE_SEARCH_HITS) {
    throw new Error("表格搜索响应超过命中上限");
  }
  const hits = value.hits.map((hit) => {
    if (!isRecord(hit) || typeof hit.excerpt !== "string") {
      throw new Error("表格搜索响应包含不合法命中");
    }
    return {
      row: nonNegativeInteger(hit.row, "命中行"),
      column: nonNegativeInteger(hit.column, "命中列"),
      excerpt: hit.excerpt,
    };
  });
  return { hits, truncated: value.truncated, fingerprint: value.fingerprint };
}

/**
 * CSV/TSV 与 Office 导出 CSV 共用的窗口化表格查看器。
 * 只有当前页进入 React 树，行列跳转不会创建整张表的 DOM。
 */
export function PagedTableViewer({ path, formulaPath }: PagedTableViewerProps) {
  const hasFormulas = typeof formulaPath === "string" && formulaPath.length > 0;
  const [mode, setMode] = useState<TableMode>("values");
  const activePath = mode === "formulas" && formulaPath ? formulaPath : path;
  const activeLabel = mode === "formulas" ? "公式" : "值";
  const [rowStart, setRowStart] = useState(0);
  const [colStart, setColStart] = useState(0);
  const [rowInput, setRowInput] = useState("1");
  const [colInput, setColInput] = useState("1");
  const [page, setPage] = useState<TablePage | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchHits, setSearchHits] = useState<TableSearchHit[]>([]);
  const [searchTruncated, setSearchTruncated] = useState(false);
  const [searchBusy, setSearchBusy] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [reloadToken, setReloadToken] = useState(0);
  const cache = useRef(new Map<string, TablePage>());
  const fingerprints = useRef(new Map<string, string>());
  const requestGeneration = useRef(0);
  const searchGeneration = useRef(0);
  const loadedReloadToken = useRef(0);
  const activePathRef = useRef(activePath);
  activePathRef.current = activePath;

  useEffect(() => {
    if (!hasFormulas && mode === "formulas") setMode("values");
  }, [hasFormulas, mode]);

  useEffect(() => {
    setRowStart(0);
    setColStart(0);
    setRowInput("1");
    setColInput("1");
    cache.current.clear();
    fingerprints.current.clear();
  }, [path, formulaPath]);

  useEffect(() => {
    searchGeneration.current += 1;
    setSearchQuery("");
    setSearchHits([]);
    setSearchTruncated(false);
    setSearchError(null);
    setSearchBusy(false);
  }, [activePath]);

  useEffect(() => {
    const generation = ++requestGeneration.current;
    let dead = false;
    setPage(null);
    setError(null);
    setBusy(true);
    const key = cacheKey(activePath, rowStart, colStart);
    const forceReload = reloadToken !== loadedReloadToken.current;
    const cached = forceReload ? undefined : readCached(cache.current, key);
    const knownFingerprint = fingerprints.current.get(activePath);
    if (cached && (!knownFingerprint || cached.fingerprint === knownFingerprint)) {
      fingerprints.current.set(activePath, cached.fingerprint);
      loadedReloadToken.current = reloadToken;
      setPage(cached);
      setBusy(false);
      return () => {
        dead = true;
      };
    }
    if (cached) clearPathCache(cache.current, activePath);

    void (async () => {
      try {
        const raw = await invoke<unknown>("table_page", {
          path: activePath,
          startRow: rowStart,
          rowCount: ROW_PAGE_SIZE,
          startCol: colStart,
          colCount: COLUMN_PAGE_SIZE,
        });
        const next = parseTablePage(raw);
        if (dead || generation !== requestGeneration.current) return;
        const previousFingerprint = fingerprints.current.get(activePath);
        if (previousFingerprint && previousFingerprint !== next.fingerprint) {
          clearPathCache(cache.current, activePath);
          searchGeneration.current += 1;
          setSearchQuery("");
          setSearchHits([]);
          setSearchTruncated(false);
          setSearchError(null);
          setSearchBusy(false);
        }
        fingerprints.current.set(activePath, next.fingerprint);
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
  }, [activePath, rowStart, colStart, reloadToken]);

  const visibleColumns = useMemo(() => {
    if (!page || colStart >= page.totalCols) return 0;
    return Math.min(COLUMN_PAGE_SIZE, page.totalCols - colStart);
  }, [colStart, page]);

  const maxRowStart = page ? Math.max(0, page.totalRows - ROW_PAGE_SIZE) : 0;
  const maxColStart = page ? Math.max(0, page.totalCols - COLUMN_PAGE_SIZE) : 0;
  const firstRow = page && page.rowCount > 0 ? page.startRow + 1 : 0;
  const lastRow = page && page.rowCount > 0 ? page.startRow + page.rowCount : 0;

  const moveRows = (next: number) => {
    const bounded = Math.max(0, Math.min(next, maxRowStart));
    setRowStart(bounded);
    setRowInput(String(bounded + 1));
  };
  const moveColumns = (next: number) => {
    const bounded = Math.max(0, Math.min(next, maxColStart));
    setColStart(bounded);
    setColInput(String(bounded + 1));
  };
  const jumpRows = () => {
    if (!page) return;
    const next = boundedStart(rowInput, page.totalRows, ROW_PAGE_SIZE);
    if (next !== null) moveRows(next);
  };
  const jumpColumns = () => {
    if (!page) return;
    const next = boundedStart(colInput, page.totalCols, COLUMN_PAGE_SIZE);
    if (next !== null) moveColumns(next);
  };
  const refresh = () => {
    searchGeneration.current += 1;
    setSearchQuery("");
    setSearchHits([]);
    setSearchTruncated(false);
    setSearchError(null);
    setSearchBusy(false);
    setReloadToken((value) => value + 1);
  };
  const submitSearch = () => {
    if (!page) return;
    const value = searchQuery.trim();
    if (!value) {
      searchGeneration.current += 1;
      setSearchHits([]);
      setSearchTruncated(false);
      setSearchError("请输入搜索词");
      setSearchBusy(false);
      return;
    }
    if (Array.from(value).length > MAX_TABLE_SEARCH_QUERY_CHARS) {
      setSearchError(`搜索词不能超过 ${MAX_TABLE_SEARCH_QUERY_CHARS} 个字符`);
      return;
    }
    const generation = ++searchGeneration.current;
    const searchPath = activePath;
    const searchDelimiter = page.delimiter;
    setSearchBusy(true);
    setSearchError(null);
    setSearchHits([]);
    setSearchTruncated(false);
    void (async () => {
      try {
        const raw = await invoke<unknown>("table_search", {
          path: searchPath,
          query: value,
          delimiter: searchDelimiter,
        });
        const result = parseTableSearch(raw);
        if (generation !== searchGeneration.current || searchPath !== activePathRef.current) return;
        const previousFingerprint = fingerprints.current.get(searchPath);
        if (previousFingerprint && previousFingerprint !== result.fingerprint) {
          clearPathCache(cache.current, searchPath);
          fingerprints.current.set(searchPath, result.fingerprint);
          setReloadToken((token) => token + 1);
        } else {
          fingerprints.current.set(searchPath, result.fingerprint);
        }
        setSearchHits(result.hits);
        setSearchTruncated(result.truncated);
      } catch (cause) {
        if (generation === searchGeneration.current) setSearchError(errorMessage(cause));
      } finally {
        if (generation === searchGeneration.current) setSearchBusy(false);
      }
    })();
  };
  const locateHit = (hit: TableSearchHit) => {
    if (!page) return;
    const nextRow = Math.min(hit.row, Math.max(0, page.totalRows - ROW_PAGE_SIZE));
    const nextCol = Math.min(hit.column, Math.max(0, page.totalCols - COLUMN_PAGE_SIZE));
    moveRows(nextRow);
    moveColumns(nextCol);
  };

  if (error) {
    return (
      <div className="center-msg" role="alert">
        <h2>表格分页读取失败</h2>
        <p className="hint">{error}</p>
      </div>
    );
  }
  if (!page) {
    return <div className="center-msg" role="status"><span className="spin" />{busy ? "正在读取表格页…" : "正在准备表格页…"}</div>;
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", minHeight: 0, flex: 1 }}>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 5, alignItems: "center", padding: "6px 10px", borderBottom: "1px solid var(--border)" }}>
        <button type="button" className={`tool-btn ${mode === "values" ? "on" : ""}`} aria-pressed={mode === "values"} onClick={() => setMode("values")}>值</button>
        <button type="button" className={`tool-btn ${mode === "formulas" ? "on" : ""}`} aria-pressed={mode === "formulas"} disabled={!hasFormulas} onClick={() => setMode("formulas")}>公式</button>
        <button type="button" className="tool-btn" onClick={refresh} disabled={busy}>刷新</button>
        <span className="hint" style={{ margin: "0 4px", fontSize: 11 }}>
          {activeLabel} · {page.totalRows.toLocaleString()} 行 × {page.totalCols.toLocaleString()} 列
        </span>
        <span style={{ flex: 1 }} />
        <label style={{ display: "inline-flex", gap: 4, alignItems: "center", fontSize: 11 }}>
          跳到行
          <input aria-label="跳到行" inputMode="numeric" value={rowInput} onChange={(event) => setRowInput(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter") jumpRows(); }} style={{ width: 72 }} />
          <button type="button" className="tool-btn" onClick={jumpRows}>定位</button>
        </label>
        <label style={{ display: "inline-flex", gap: 4, alignItems: "center", fontSize: 11 }}>
          跳到列
          <input aria-label="跳到列" inputMode="numeric" value={colInput} onChange={(event) => setColInput(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter") jumpColumns(); }} style={{ width: 64 }} />
          <button type="button" className="tool-btn" onClick={jumpColumns}>定位</button>
        </label>
      </div>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 5, alignItems: "center", padding: "4px 10px", borderBottom: "1px solid var(--border)", color: "var(--text-faint)", fontSize: 11 }}>
        <button type="button" className="tool-btn" disabled={rowStart <= 0} onClick={() => moveRows(rowStart - ROW_PAGE_SIZE)}>上一页</button>
        <button type="button" className="tool-btn" disabled={rowStart >= maxRowStart || page.totalRows === 0} onClick={() => moveRows(rowStart + ROW_PAGE_SIZE)}>下一页</button>
        <span>{firstRow ? `${firstRow.toLocaleString()}–${lastRow.toLocaleString()}` : "0"} / {page.totalRows.toLocaleString()} 行</span>
        <span style={{ marginLeft: 8 }} />
        <button type="button" className="tool-btn" disabled={colStart <= 0} onClick={() => moveColumns(colStart - COLUMN_PAGE_SIZE)}>前列页</button>
        <button type="button" className="tool-btn" disabled={colStart >= maxColStart || page.totalCols === 0} onClick={() => moveColumns(colStart + COLUMN_PAGE_SIZE)}>后列页</button>
        <span>{visibleColumns ? `${(colStart + 1).toLocaleString()}–${(colStart + visibleColumns).toLocaleString()}` : "0"} / {page.totalCols.toLocaleString()} 列</span>
        {busy && <span role="status" style={{ marginLeft: 8 }}>正在更新…</span>}
      </div>
      <form
        onSubmit={(event) => { event.preventDefault(); submitSearch(); }}
        style={{ display: "flex", flexWrap: "wrap", gap: 5, alignItems: "center", padding: "5px 10px", borderBottom: "1px solid var(--border)", color: "var(--text-faint)", fontSize: 11 }}
      >
        <label style={{ display: "inline-flex", gap: 4, alignItems: "center" }}>
          搜索当前工作表
          <input
            aria-label="搜索当前工作表"
            value={searchQuery}
            onChange={(event) => setSearchQuery(event.target.value)}
            placeholder={`搜索全部数据（${activeLabel}）`}
            style={{ width: 180 }}
          />
        </label>
        <button type="submit" className="tool-btn" disabled={searchBusy}>{searchBusy ? "搜索中…" : "搜索"}</button>
        <span role="status">搜索范围：当前工作表（{activeLabel}），扫描全部行列</span>
      </form>
      {searchError && <p role="alert" className="hint" style={{ margin: "5px 10px", fontSize: 11.5 }}>{searchError}</p>}
      {searchHits.length > 0 && (
        <div style={{ maxHeight: 180, overflow: "auto", padding: "4px 10px", borderBottom: "1px solid var(--border)" }}>
          {searchHits.map((hit, index) => (
            <button
              key={`${hit.row}:${hit.column}:${index}`}
              type="button"
              className="tool-btn"
              onClick={() => locateHit(hit)}
              style={{ display: "block", width: "100%", marginBottom: 3, textAlign: "left", whiteSpace: "normal" }}
            >
              <strong>第 { (hit.row + 1).toLocaleString() } 行 · 第 { (hit.column + 1).toLocaleString() } 列</strong>
              <span style={{ display: "block", marginTop: 2, color: "var(--text-dim)" }}>{hit.excerpt}</span>
            </button>
          ))}
        </div>
      )}
      {searchTruncated && <p className="hint" style={{ margin: "5px 10px", fontSize: 11.5 }}>结果已到上限，先显示前 {searchHits.length} 条。</p>}
      {!searchBusy && searchQuery.trim() && !searchError && searchHits.length === 0 && <p className="hint" style={{ margin: "5px 10px", fontSize: 11.5 }}>没有找到匹配内容。</p>}
      <div className="viewer-wrap" style={{ overflow: "auto" }}>
        {page.rowCount === 0 ? (
          <div className="center-msg"><h2>没有可显示的行</h2><p className="hint">当前页范围为空，可以跳到其他行或列。</p></div>
        ) : (
          <table className="grid" aria-label={`${activeLabel}表格页`}>
            <thead>
              <tr>
                <th scope="col">行</th>
                {Array.from({ length: visibleColumns }, (_, index) => <th scope="col" key={colStart + index}>{(colStart + index + 1).toLocaleString()}</th>)}
              </tr>
            </thead>
            <tbody>
              {page.rows.map((row, rowIndex) => (
                <tr key={page.startRow + rowIndex}>
                  <th scope="row">{(page.startRow + rowIndex + 1).toLocaleString()}</th>
                  {Array.from({ length: visibleColumns }, (_, colIndex) => {
                    const value = row[colIndex] ?? "";
                    const numeric = value !== "" && !Number.isNaN(Number(value));
                    return <td key={colStart + colIndex} className={numeric ? "num" : ""}>{value}</td>;
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}
