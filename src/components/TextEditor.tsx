import { LINK_STATUS_EVENT } from "../lib/externalLinks";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { confirm as confirmDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import { api } from "../lib/api";
import { renderMarkdown } from "../lib/markdown";
import { ImageLightbox } from "./ImageLightbox";
import { ReaderSettingsPanel } from "./ReaderSettingsPanel";
import {
  settingsToCss,
  useReaderSettings,
} from "../lib/readerSettings";
import {
  MARKDOWN_EXTENSIONS as MARKDOWN_EXTENSION_SET,
  fileNameOf,
  kindOfExtension,
  useReadingProgress,
} from "../lib/readingProgress";
import "./editor.css";

export interface TextEditorProps {
  /** 正在编辑的文件；null 表示一个尚未落盘的 Markdown 文档。 */
  path: string | null;
  /** 保存成功后通知父级更新当前文件、侧边栏和元信息。 */
  onSaved: (path: string) => void;
  /** dirty 状态用于父级切换文件前确认。 */
  onDirtyChange?: (dirty: boolean) => void;
  /** 保存进行中时通知父级暂缓导航与窗口关闭。 */
  onSavingChange?: (saving: boolean) => void;
  /** 暴露「另存为」等需要编辑器内部状态的操作；卸载时回调 null。 */
  onHandle?: (handle: TextEditorHandle | null) => void;
  /** 从「继续阅读」进来时为 true：跳回上次的滚动位置。普通打开为 false。 */
  resume?: boolean;
}

/** App 的「另存为」菜单直接复用编辑器自身的保存流程。 */
export interface TextEditorHandle {
  /** 另存为：写**缓冲区内容**（不是磁盘上的旧版本），返回新路径；取消返回 null。 */
  saveAs: () => Promise<string | null>;
  /** 保存当前文档（与工具栏按钮同一条路径）。 */
  save: () => Promise<boolean>;
  /** 用给定文本替换缓冲区（agent 的 fill 控件用）。 */
  fill: (text: string) => void;
}

type EditorMode = "edit" | "preview";

// 🔴 扩展名集合来自 readingProgress.ts —— 曾经在这里另写一份，导致
//    .mdown/.mkdn 在进度记录里被判成 other、侧边栏图标显示错。
const MARKDOWN_EXTENSIONS = MARKDOWN_EXTENSION_SET;

function extensionOf(path: string | null): string {
  return (path?.split(/[\\/]/).pop()?.split(".").pop() ?? "md").toLowerCase();
}

function displayName(path: string | null): string {
  if (!path) return "未命名.md";
  return fileNameOf(path);
}

function errorMessage(error: unknown): string {
  const raw = String((error as { message?: string })?.message ?? error);
  if (raw.includes("外部更改")) {
    return "文件已在外部更改，编辑内容未覆盖磁盘文件。请重新加载后再保存，或另存为新文件。";
  }
  return raw;
}

/** 可滚动范围内已经读过的比例。内容还没超过一屏时恒为 0（没什么可跳的）。 */
function scrollRatio(element: HTMLElement): number {
  const span = element.scrollHeight - element.clientHeight;
  if (span <= 0) return 0;
  const ratio = element.scrollTop / span;
  return ratio < 0 ? 0 : ratio > 1 ? 1 : ratio;
}

export default function TextEditor({ path, onSaved, onDirtyChange, onSavingChange, onHandle, resume = false }: TextEditorProps) {
  const [activePath, setActivePath] = useState<string | null>(path);
  const [text, setText] = useState("");
  const [mode, setMode] = useState<EditorMode>("edit");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [previewHtml, setPreviewHtml] = useState("");
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [lightbox, setLightbox] = useState<{ src: string; alt: string } | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [progress, setProgress] = useState(0);
  const reader = useReaderSettings();
  const reading = useReadingProgress();
  const originalRef = useRef("");
  const activePathRef = useRef<string | null>(path);
  const savingRef = useRef(false);
  const pathRevisionRef = useRef(0);
  const skipPathLoadRef = useRef<string | null>(null);
  const textRef = useRef("");
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const previewRef = useRef<HTMLDivElement>(null);

  // 父级切换文件时重新读取磁盘。父级负责在 dirty 时先确认是否切换，
  // 组件只保证一次加载完成后不会用旧异步结果覆盖新文件。
  useEffect(() => {
    let dead = false;
    pathRevisionRef.current += 1;
    setLoading(true);
    setLoadError(false);
    setStatus(null);
    setMode("edit");
    setActivePath(path);
    activePathRef.current = path;

    // 新文件保存成功后，父级通常会把 path 从 null 更新为新路径。
    // 这次更新不应重新读取旧快照，否则会覆盖保存期间用户继续输入的内容。
    if (path && skipPathLoadRef.current === path) {
      skipPathLoadRef.current = null;
      setLoading(false);
      return () => { dead = true; };
    }

    if (path === null) {
      originalRef.current = "";
      textRef.current = "";
      setText("");
      setLoading(false);
      return () => { dead = true; };
    }

    void api.readTextFile(path)
      .then((result) => {
        if (dead) return;
        originalRef.current = result.text;
        textRef.current = result.text;
        setText(result.text);
        setLoading(false);
      })
      .catch((error) => {
        if (dead) return;
        originalRef.current = "";
        textRef.current = "";
        setText("");
        setStatus(`打开失败：${errorMessage(error)}`);
        setLoadError(true);
        setLoading(false);
      });

    return () => { dead = true; };
  }, [path]);

  const dirty = text !== originalRef.current;

  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);

  // 桌面应用退出或窗口关闭时给 WebView 一个原生离开提示。
  useEffect(() => {
    const beforeUnload = (event: BeforeUnloadEvent) => {
      if (text === originalRef.current) return;
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", beforeUnload);
    return () => window.removeEventListener("beforeunload", beforeUnload);
  }, [text]);

  const stats = useMemo(() => {
    const characters = Array.from(text).length;
    const lines = text.length === 0 ? 0 : text.split(/\r?\n/).length;
    const words = text.trim() ? text.trim().split(/\s+/).length : 0;
    return { characters, lines, words };
  }, [text]);

  const reloadFromDisk = useCallback(async () => {
    const current = activePathRef.current;
    if (!current) return;
    const confirmed = await confirmDialog(
      "重新加载会丢弃当前编辑内容，确定继续吗？",
      { title: "重新加载", kind: "warning" },
    );
    if (!confirmed) return;
    setLoading(true);
    setLoadError(false);
    setStatus(null);
    try {
      const result = await api.readTextFile(current);
      originalRef.current = result.text;
      textRef.current = result.text;
      setText(result.text);
      setMode("edit");
    } catch (error) {
      setStatus(`重新加载失败：${errorMessage(error)}`);
      setLoadError(true);
    } finally {
      setLoading(false);
    }
  }, []);

  const saveText = useCallback(async () => {
    if (savingRef.current || loading || loadError) return false;
    savingRef.current = true;
    setSaving(true);
    setStatus(null);

    let target = activePathRef.current;
    let createNew = false;
    let expectedOriginal: string | null = originalRef.current;
    const operationPath = activePathRef.current;
    const operationRevision = pathRevisionRef.current;
    const operationText = text;
    try {
      onSavingChange?.(true);
      if (!target) {
        const selected = await saveDialog({
          title: "保存 Markdown",
          defaultPath: "未命名.md",
          filters: [{ name: "Markdown / 文本", extensions: ["md", "markdown", "txt"] }],
        });
        if (!selected || typeof selected !== "string") return false;
        target = selected;
        createNew = true;
        expectedOriginal = null;
      }

      const result = await api.saveTextFile(target, text, expectedOriginal, createNew);
      // 父级应阻止保存期间切换文件，但这里仍做最后一道竞态保护：
      // 若 path 已变化，保存结果不能通过 onSaved 抢占用户当前文件。
      if (pathRevisionRef.current !== operationRevision || activePathRef.current !== operationPath) {
        return true;
      }
      originalRef.current = operationText;
      activePathRef.current = result.path;
      skipPathLoadRef.current = result.path;
      setActivePath(result.path);
      setStatus(textRef.current === operationText ? "已保存（UTF-8）" : "已保存（UTF-8），有新编辑");
      onSaved(result.path);
      return true;
    } catch (error) {
      // 冲突时刻意不改变 text/originalRef：用户的编辑内容仍留在编辑器里。
      if (pathRevisionRef.current === operationRevision) {
        setStatus(`保存失败：${errorMessage(error)}`);
      }
      return false;
    } finally {
      savingRef.current = false;
      setSaving(false);
      onSavingChange?.(false);
    }
  }, [loadError, loading, onSaved, onSavingChange, text]);

  // Cmd/Ctrl-S 与工具栏共用同一条带 expectedOriginal 的保存路径。
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
        event.preventDefault();
        void saveText();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [saveText]);

  /**
   * 另存为：写**当前缓冲区**的内容。
   *
   * 🔴 不能走 App 侧的 `copyFile`：那复制的是磁盘上的旧版本，
   *    用户没保存的编辑会被整段丢掉；新建未落盘的文档更是连源文件都没有。
   * 目标已存在时先把它的当前内容读回来当 expectedOriginal，
   * 这样「另存为覆盖」仍然受外部改动保护，而不是无条件写穿。
   *
   * 用 textRef 而不是 text，是为了让这个回调身份稳定，
   * 否则每敲一个字都会重建一次 handle 并通知父级。
   */
  const saveAsCopy = useCallback(async (): Promise<string | null> => {
    const content = textRef.current;
    try {
      const selected = await saveDialog({
        title: "另存为",
        defaultPath: activePathRef.current ?? "未命名.md",
        filters: [{ name: "Markdown / 文本", extensions: ["md", "markdown", "txt"] }],
      });
      if (!selected || typeof selected !== "string") return null;
      let expectedOriginal: string | null = null;
      let createNew = true;
      try {
        expectedOriginal = (await api.readTextFile(selected)).text;
        createNew = false;
      } catch {
        // 目标还不存在（或不是可读文本）：按新文件写入。
      }
      const result = await api.saveTextFile(selected, content, expectedOriginal, createNew);
      setStatus(`已另存为 ${displayName(result.path)}`);
      return result.path;
    } catch (error) {
      setStatus(`另存为失败：${errorMessage(error)}`);
      return null;
    }
  }, []);

  useEffect(() => {
    if (!onHandle) return;
    onHandle({
      saveAs: saveAsCopy,
      save: () => saveText(),
      fill: (next: string) => { textRef.current = next; setText(next); setStatus(null); },
    });
    return () => onHandle(null);
  }, [onHandle, saveAsCopy, saveText]);

  useEffect(() => {
    if (mode !== "preview" || !MARKDOWN_EXTENSIONS.has(extensionOf(activePath))) {
      setPreviewHtml("");
      setPreviewError(null);
      setPreviewLoading(false);
      return;
    }
    let dead = false;
    setPreviewError(null);
    setPreviewLoading(true);
    void renderMarkdown(activePath ?? "未命名.md", text)
      .then((result) => {
        if (!dead) {
          setPreviewHtml(result.html);
          setPreviewError(null);
        }
      })
      .catch((error) => {
        // 错误文本必须作为 React 文本节点渲染，不能拼进
        // dangerouslySetInnerHTML，否则底层异常内容可能携带 HTML。
        if (!dead) setPreviewError(errorMessage(error));
      })
      .finally(() => {
        if (!dead) setPreviewLoading(false);
      });
    return () => { dead = true; };
  }, [activePath, mode, text]);

  const isMarkdown = MARKDOWN_EXTENSIONS.has(extensionOf(activePath));

  /* 预览滚动更新顶部进度条，并把位置交给进度模块（模块内部有节流）。
   * 编辑器里的 textarea 是源码位置，和渲染后的阅读位置不是同一坐标系；
   * 因此不能用编辑态的滚动比例覆盖「继续阅读」要恢复的阅读进度。
   */
  const progressRecordRef = useRef(reading.record);
  progressRecordRef.current = reading.record;
  const progressFlushRef = useRef(reading.flush);
  progressFlushRef.current = reading.flush;

  useEffect(() => {
    if (mode !== "preview") {
      setProgress(0);
      return;
    }
    const container = previewRef.current;
    if (!container) {
      setProgress(0);
      return;
    }
    const sync = () => {
      const ratio = scrollRatio(container);
      setProgress(ratio);
      const path = activePathRef.current;
      if (!path) return;
      progressRecordRef.current({
        path,
        title: displayName(path),
        kind: kindOfExtension(extensionOf(path)),
        progress: ratio,
      });
    };
    sync();
    container.addEventListener("scroll", sync, { passive: true });
    return () => {
      container.removeEventListener("scroll", sync);
      // 离开文档/离开该模式前把最后一档落盘，否则最后一段读不到
      const path = activePathRef.current;
      if (path) progressFlushRef.current(path);
    };
  }, [mode, activePath]);

  /* 打开文档时跳回上次的位置。预览 HTML 是异步生成的，所以要等它渲染完、
   * 内容高度稳定之后再定位 —— 否则跳过去的高度还是 0，位置会算错。
   *
   * 🔴 只有从「继续阅读」进来才回跳（resume）。普通打开一律从顶部开始：
   *    用户主动挑这个文件，多半是想从头看，默默跳走反而困惑。
   *    PDF 走的是 App.tsx 的 openPath({ resume })，两条语义必须一致。
   */
  const restoredForRef = useRef<string | null>(null);
  useEffect(() => {
    const container = previewRef.current;
    if (!container || mode !== "preview" || previewLoading || !activePath || !reading.ready) return;
    if (!resume) return;
    if (restoredForRef.current === activePath) return;
    const record = reading.records.find((item) => item.path === activePath);
    if (!record || record.progress <= 0.02) {
      restoredForRef.current = activePath;
      return;
    }
    restoredForRef.current = activePath;
    // 等一帧，确保 dangerouslySetInnerHTML 的内容已经撑开高度
    const frame = requestAnimationFrame(() => {
      const span = container.scrollHeight - container.clientHeight;
      if (span <= 0) return;
      container.scrollTop = record.progress * span;
      setProgress(record.progress);
    });
    return () => cancelAnimationFrame(frame);
  }, [mode, previewLoading, previewHtml, activePath, reading.ready, reading.records, resume]);

  /* 预览里的图片点开成灯箱。data URI 已在 markdown 渲染阶段内联好了，
   * 所以这里直接取 src，不重新读盘。 */
  const onPreviewClick = useCallback((event: React.MouseEvent) => {
    const target = (event.target as HTMLElement | null)?.closest?.("img");
    if (!target) return;
    const src = target.getAttribute("src");
    if (!src || src.startsWith("data-blocked-src")) return;
    event.preventDefault();
    setLightbox({ src, alt: target.getAttribute("alt") ?? "" });
  }, []);

  /* 预览里的链接由全局守卫（src/lib/externalLinks.ts）交给系统浏览器；
   * 这里只负责把守卫的状态提示显示出来。 */
  useEffect(() => {
    const onStatus = (event: Event) => setStatus(String((event as CustomEvent).detail ?? ""));
    window.addEventListener(LINK_STATUS_EVENT, onStatus);
    return () => window.removeEventListener(LINK_STATUS_EVENT, onStatus);
  }, []);

  return (
    <section className="text-editor" aria-label="文本编辑器">
      <div className="editor-toolbar">
        <div className="editor-file-name" title={activePath ?? "未命名.md"}>
          {displayName(activePath)}{dirty ? " ·" : ""}
        </div>
        <div className="editor-mode-tabs" role="tablist" aria-label="编辑模式">
          <button
            className={`editor-tab${mode === "edit" ? " active" : ""}`}
            role="tab"
            aria-selected={mode === "edit"}
            onClick={() => setMode("edit")}
          >编辑</button>
          <button
            className={`editor-tab${mode === "preview" ? " active" : ""}`}
            role="tab"
            aria-selected={mode === "preview"}
            onClick={() => setMode("preview")}
          >预览</button>
        </div>
        <span className="editor-encoding" title="编辑内容将以 UTF-8 编码保存">UTF-8</span>
        <button
          className={`editor-reader-settings-toggle${settingsOpen ? " is-on" : ""}`}
          title="阅读设置：字号与字体"
          aria-expanded={settingsOpen}
          aria-label="阅读设置"
          onClick={() => setSettingsOpen((open) => !open)}
        >Aa</button>
        <button className="editor-save" title="保存为 UTF-8" disabled={saving || loading || loadError} onClick={() => void saveText()}>
          {saving ? "保存中…" : "保存为 UTF-8"}
        </button>
      </div>

      {settingsOpen && (
        <ReaderSettingsPanel reader={reader}>
          {reading.error ? (
            <p className="editor-reader-error" role="alert">
              阅读进度没能记上（{reading.error}）。为避免覆盖磁盘上已有的记录，本文档的进度暂不写入。
            </p>
          ) : null}
        </ReaderSettingsPanel>
      )}

      {!loading && !loadError && mode === "preview" && activePath && (
        <div className="editor-progress" role="progressbar" aria-label="阅读进度" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(progress * 100)}>
          <span className="editor-progress-bar" style={{ width: `${Math.min(100, progress * 100)}%` }} />
        </div>
      )}

      {loading ? (
        <div className="editor-empty"><span className="spin" />正在读取…</div>
      ) : mode === "edit" ? (
        <textarea
          ref={textareaRef}
          className="editor-textarea"
          value={text}
          onChange={(event) => { textRef.current = event.target.value; setText(event.target.value); setStatus(null); }}
          placeholder={activePath ? "开始编辑…" : "写下今天要记录的内容…"}
          spellCheck={false}
          aria-label="文本内容"
          disabled={loadError}
        />
      ) : (
        <div
          className="editor-preview"
          aria-live="polite"
          ref={previewRef}
          onClick={onPreviewClick}
          style={settingsToCss(reader.settings)}
        >
          {previewLoading ? (
            <div className="editor-empty"><span className="spin" />正在生成预览…</div>
          ) : isMarkdown && previewError ? (
            <p className="editor-preview-error" role="alert">预览失败：{previewError}</p>
          ) : isMarkdown ? (
            <div className="editor-markdown" dangerouslySetInnerHTML={{ __html: previewHtml }} />
          ) : (
            <pre className="editor-plain-preview">{text}</pre>
          )}
        </div>
      )}

      {lightbox ? (
        <ImageLightbox src={lightbox.src} alt={lightbox.alt} onClose={() => setLightbox(null)} />
      ) : null}

      <div className="editor-footer">
        <span>{stats.characters.toLocaleString()} 字 · {stats.lines} 行 · {stats.words} 词</span>
        <span className={dirty ? "editor-dirty" : "editor-clean"}>{dirty ? "未保存" : (status ?? "已保存")}</span>
        {loadError ? (
          <>
            <button className="editor-footer-action" onClick={() => void reloadFromDisk()}>重新加载</button>
            <span className="editor-footer-hint">打开失败，已禁用编辑与保存</span>
          </>
        ) : (status?.includes("外部更改") || status?.includes("保存失败")) ? (
          <>
            <button className="editor-footer-action" onClick={() => void reloadFromDisk()}>重新加载</button>
            <span className="editor-footer-hint">编辑内容仍保留</span>
          </>
        ) : null}
      </div>
      {loadError ? (
        <div className="editor-status" role="alert">打开失败，已禁用编辑与保存；文件恢复后点「重新加载」重试。</div>
      ) : null}
      {!loadError && status && !status.startsWith("已保存") && !status.includes("外部更改") && (
        <div className="editor-status" role="alert">{status}</div>
      )}
      {!loadError && status?.includes("外部更改") ? <div className="editor-status" role="alert">{status}</div> : null}
    </section>
  );
}
