/**
 * 左栏「信息」：当前文档的元数据（2.0 F3）与知识库里的相关内容（2.0 F4）。
 *
 * 元数据只存本机（doc-meta.json）。相关内容只在本机检索，不调用模型。
 */

import { useCallback, useEffect, useId, useRef, useState } from "react";
import { api } from "../lib/api";
import {
  effectiveMeta,
  readingStatus,
  READING_STATUSES,
  STATUS_LABELS,
  updateDocMeta,
  useDocMeta,
  type EditableMeta,
  type MetaOrigin,
} from "../lib/docMeta";
import { sourceFromEvidence } from "../lib/evidenceSource";
import type { Evidence, Library } from "../lib/knowledgeTypes";
import type { ReadingSource, ReadingSourceOpenOptions } from "../lib/readingAiTypes";
import type { ReadingRecord } from "../lib/readingProgress";
import { groupRelated, relatedQuery, snippet, visibleText, type RelatedDoc } from "../lib/relatedDocs";
import "./doc-info.css";

interface Props {
  path: string | null;
  /** 面板可见时才自动查找相关内容。 */
  active: boolean;
  progress: ReadingRecord | null;
  getRoot: () => ParentNode | null;
  onOpenSource: (source: ReadingSource, options?: ReadingSourceOpenOptions) => Promise<boolean>;
  onOpenFile: (path: string) => void;
  onOpenKnowledge: () => void;
}

/** 换文档后等这么久再查相关内容，快速翻文档时不连发。 */
const RELATED_DELAY_MS = 1_200;

function errorMessage(error: unknown): string {
  return String((error as { message?: unknown })?.message ?? error ?? "未知错误").replace(/^Error:\s*/i, "") || "请求失败";
}

function fileName(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() ?? path;
}

function requestId(): string {
  try {
    const id = globalThis.crypto?.randomUUID?.();
    if (id) return `related-${id}`;
  } catch { /* 老版本 WebView 没有 randomUUID */ }
  return `related-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

const ORIGIN_NOTES: Record<MetaOrigin, string> = { user: "", file: "读自文件内嵌信息", name: "取自文件名" };

function MetaField({ label, value, placeholder, origin, inputMode, onCommit }: {
  label: string;
  value: string;
  placeholder: string;
  origin: MetaOrigin | null;
  inputMode?: "numeric";
  onCommit: (value: string) => Promise<void>;
}) {
  const id = useId();
  const [draft, setDraft] = useState(value);
  const [error, setError] = useState<string | null>(null);
  const focusedRef = useRef(false);
  useEffect(() => { if (!focusedRef.current) setDraft(value); }, [value]);
  const commit = async () => {
    if (draft.trim() === value) { setDraft(value); setError(null); return; }
    try {
      await onCommit(draft.trim());
      setError(null);
    } catch (cause) {
      setError(errorMessage(cause));
    }
  };
  const note = !value && origin && origin !== "user" ? ORIGIN_NOTES[origin] : "";
  return (
    <div className="doc-info-field">
      <label htmlFor={id}>{label}</label>
      <input
        id={id}
        value={draft}
        placeholder={placeholder}
        inputMode={inputMode}
        aria-invalid={error ? true : undefined}
        aria-describedby={error || note ? `${id}-note` : undefined}
        onFocus={() => { focusedRef.current = true; }}
        onBlur={() => { focusedRef.current = false; void commit(); }}
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter") { event.preventDefault(); (event.target as HTMLInputElement).blur(); }
          if (event.key === "Escape") { setDraft(value); setError(null); }
        }}
      />
      {(error || note) && <small id={`${id}-note`} className={error ? "is-error" : ""} role={error ? "alert" : undefined}>{error ?? note}</small>}
    </div>
  );
}

function MetaSection({ path, progress }: { path: string; progress: ReadingRecord | null }) {
  const { meta, loaded, error } = useDocMeta(path);
  const [saveError, setSaveError] = useState<string | null>(null);
  const shown = effectiveMeta(meta, fileName(path));
  const status = readingStatus(meta, progress);

  /** 文本字段的错误显示在字段下面；状态和评分的错误显示在本节末尾。 */
  const save = useCallback(async (patch: Partial<Record<keyof EditableMeta, unknown>>) => {
    await updateDocMeta(path, patch);
    setSaveError(null);
  }, [path]);
  const saveChoice = (patch: Partial<Record<keyof EditableMeta, unknown>>) => {
    save(patch).catch((cause) => setSaveError(`保存失败：${errorMessage(cause)}`));
  };

  return (
    <section className="doc-info-section" aria-labelledby="doc-info-meta-title">
      <h2 id="doc-info-meta-title">文档信息</h2>
      {error && <p className="doc-info-error" role="alert">读取文档信息失败：{error}</p>}
      {!loaded && !error && <p className="doc-info-muted">正在读取…</p>}
      {loaded && (
        <>
          <MetaField label="标题" value={meta?.title ?? ""} placeholder={shown.title} origin={shown.titleFrom} onCommit={(value) => save({ title: value })} />
          <MetaField label="作者" value={meta?.author ?? ""} placeholder={shown.author ?? "未填写"} origin={shown.authorFrom} onCommit={(value) => save({ author: value })} />
          <MetaField label="年份" value={meta?.year ? String(meta.year) : ""} placeholder={shown.year ? String(shown.year) : "例如 2024"} origin={shown.yearFrom} inputMode="numeric" onCommit={(value) => save({ year: value })} />
          <MetaField label="来源" value={meta?.source ?? ""} placeholder="网址、期刊或书名" origin={null} onCommit={(value) => save({ source: value })} />

          <div className="doc-info-field">
            <span className="doc-info-label" id="doc-info-status-label">阅读状态</span>
            <div className="doc-info-segmented" role="radiogroup" aria-labelledby="doc-info-status-label">
              {READING_STATUSES.map((value) => (
                <button
                  key={value}
                  type="button"
                  role="radio"
                  aria-checked={status.status === value}
                  className={status.status === value ? "is-on" : ""}
                  onClick={() => saveChoice({ status: value })}
                >{STATUS_LABELS[value]}</button>
              ))}
            </div>
            <small>
              {status.auto ? "按阅读进度自动判断。点一下改成手动。" : "手动设置。"}
              {!status.auto && <button type="button" className="doc-info-link" onClick={() => saveChoice({ status: null })}>改回自动</button>}
            </small>
          </div>

          <div className="doc-info-field">
            <span className="doc-info-label" id="doc-info-rating-label">评分</span>
            <div className="doc-info-stars" role="radiogroup" aria-labelledby="doc-info-rating-label">
              {[1, 2, 3, 4, 5].map((value) => (
                <button
                  key={value}
                  type="button"
                  role="radio"
                  aria-checked={shown.rating === value}
                  aria-label={`${value} 星`}
                  className={(shown.rating ?? 0) >= value ? "is-on" : ""}
                  onClick={() => saveChoice({ rating: shown.rating === value ? null : value })}
                >★</button>
              ))}
            </div>
            <small>{shown.rating ? `${shown.rating} 星。再点一次同一颗星清除。` : "还没评分。"}</small>
          </div>
          {saveError && <p className="doc-info-error" role="alert">{saveError}</p>}
        </>
      )}
    </section>
  );
}

interface RelatedState {
  path: string;
  docs: RelatedDoc[];
  passages: Evidence[];
  semantic: boolean;
  indexed: number;
}

function RelatedSection({ path, active, getRoot, onOpenSource, onOpenFile, onOpenKnowledge }: Omit<Props, "progress" | "path"> & { path: string }) {
  const { meta } = useDocMeta(path);
  const [libraries, setLibraries] = useState<Library[] | null>(null);
  const [libraryError, setLibraryError] = useState<string | null>(null);
  const [result, setResult] = useState<RelatedState | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const seqRef = useRef(0);
  const titleRef = useRef("");
  titleRef.current = effectiveMeta(meta, fileName(path)).title;
  const getRootRef = useRef(getRoot);
  getRootRef.current = getRoot;

  useEffect(() => {
    if (!active || libraries !== null) return;
    api.knowledgeLibraries()
      .then((items) => setLibraries(items))
      .catch((cause) => { setLibraries([]); setLibraryError(`读取知识库失败：${errorMessage(cause)}`); });
  }, [active, libraries]);

  const libraryIds = (libraries ?? []).filter((item) => !item.paused).map((item) => item.id);
  const idsKey = libraryIds.join(",");

  const search = useCallback(async () => {
    if (libraryIds.length === 0) return;
    const seq = ++seqRef.current;
    const question = relatedQuery(titleRef.current, visibleText(getRootRef.current()));
    if (!question.trim()) { setError("当前文档没有可用的文字。"); return; }
    setLoading(true);
    setError(null);
    try {
      const packet = await api.libraryQaRetrieve(requestId(), { question, libraryIds, maxEvidence: 12 });
      if (seq !== seqRef.current) return;
      const grouped = groupRelated(packet.evidence, path);
      setResult({ path, ...grouped, semantic: packet.semantic, indexed: packet.indexedDocuments });
    } catch (cause) {
      if (seq === seqRef.current) setError(`查找失败：${errorMessage(cause)}`);
    } finally {
      if (seq === seqRef.current) setLoading(false);
    }
    // idsKey 代表 libraryIds 的内容。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [idsKey, path]);

  useEffect(() => {
    if (!active || libraries === null || libraryIds.length === 0 || result?.path === path) return;
    const timer = window.setTimeout(() => { void search(); }, RELATED_DELAY_MS);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, idsKey, libraries === null, path, result?.path, search]);

  const current = result?.path === path ? result : null;

  return (
    <section className="doc-info-section" aria-labelledby="doc-info-related-title" aria-busy={loading}>
      <div className="doc-info-section-head">
        <h2 id="doc-info-related-title">相关内容</h2>
        {libraryIds.length > 0 && (
          <button type="button" className="doc-info-link" onClick={() => void search()} disabled={loading}>
            {loading ? "查找中…" : "按当前位置查找"}
          </button>
        )}
      </div>
      {libraryError && <p className="doc-info-error" role="alert">{libraryError}</p>}
      {libraries === null && !libraryError && <p className="doc-info-muted">正在读取知识库…</p>}
      {libraries !== null && libraryIds.length === 0 && (
        <div className="doc-info-empty">
          <p>{libraries.length === 0 ? "还没有知识库。" : "知识库都已暂停。"}把常读的文件夹加入知识库后，这里显示与正在读的内容相近的文档和段落。</p>
          <button type="button" className="tool-btn" onClick={onOpenKnowledge}>打开知识库</button>
        </div>
      )}
      {error && <p className="doc-info-error" role="alert">{error}</p>}
      {current && (
        <>
          <p className="doc-info-muted">
            {current.semantic ? "按本机语义向量和文字匹配查找，不调用模型。" : "本机语义检索不可用，只按文字匹配。"}
            {` 范围：${current.indexed} 篇已建索引的文档。`}
          </p>
          {current.docs.length === 0 ? (
            <p className="doc-info-muted">知识库里没有找到相近的内容。可以滚动到别的段落后点「按当前位置查找」。</p>
          ) : (
            <>
              <h3>相关文档</h3>
              <ul className="doc-info-related">
                {current.docs.map((doc) => (
                  <li key={doc.path}>
                    <button type="button" onClick={() => onOpenFile(doc.path)} title={doc.path}>
                      <strong>{doc.fileName}</strong>
                      <span>{doc.hits > 1 ? `${doc.hits} 段相近 · ` : ""}{snippet(doc.best.text, 80)}</span>
                    </button>
                  </li>
                ))}
              </ul>
              <h3>相关段落</h3>
              <ul className="doc-info-related">
                {current.passages.map((item) => (
                  <li key={item.id}>
                    <button type="button" onClick={() => void onOpenSource(sourceFromEvidence(item), { focusExpectedHash: item.docHash })} title={`${item.fileName}${item.page ? ` · 第 ${item.page} 页` : ""}`}>
                      <span>{snippet(item.text)}</span>
                      <small>{item.fileName}{item.page ? ` · 第 ${item.page} 页` : item.section ? ` · ${item.section}` : ""}</small>
                    </button>
                  </li>
                ))}
              </ul>
            </>
          )}
        </>
      )}
    </section>
  );
}

export function DocInfoPanel(props: Props) {
  const { path, progress } = props;
  if (!path) {
    return (
      <div className="doc-info">
        <div className="pane-empty">
          <strong>文档信息</strong>
          <p>打开一篇文档后，这里可以填写标题、作者、年份、来源、阅读状态和评分，并列出知识库里的相关内容。</p>
        </div>
      </div>
    );
  }
  return (
    <div className="doc-info">
      <MetaSection key={`meta:${path}`} path={path} progress={progress} />
      <RelatedSection key={`related:${path}`} {...props} path={path} />
    </div>
  );
}
