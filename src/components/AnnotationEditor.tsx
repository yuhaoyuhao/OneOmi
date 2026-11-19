import { confirm as confirmDialog } from "@tauri-apps/plugin-dialog";
import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react";
import { deleteAnnotation, updateAnnotation, type Annotation } from "../lib/annotations";
import type { HighlightColor } from "../lib/selectionToolbar";
import { HighlightColorPicker } from "./SelectionToolbar";

/**
 * 标注编辑流程（Markdown、PDF、EPUB 共用）：新建标注或思考卡片、编辑已有标注、改色、
 * 转卡片、删除，以及「草稿尚未保存」的确认。
 *
 * 阅读器只负责两件事：选区在哪（`select`），以及怎样把选区存成带锚点的标注（`create`）。
 * 状态、保存中的互斥、错误文案、Esc 关闭和两个弹层都在这里，三种阅读器的行为因此一致。
 */

export type NewMode = "note" | "card";
export type SaveMode = NewMode | "underline";
/** 跟思考卡片有关的变化；阅读器据此刷新或打开卡片面板。 */
export type CardChange = "created" | "edited" | "made-card" | "unmade-card" | "deleted";

export interface CreateRequest<S> {
  selection: S;
  mode: SaveMode;
  note: string;
  color: HighlightColor | "underline" | "card";
  isCard: boolean;
}

export interface AnnotationEditorOptions<S, P> {
  /** 当前文档的标注；null 表示还在读取。 */
  annotations: readonly Annotation[] | null;
  /**
   * 把选区存成标注。抛错时保留草稿并显示错误。
   * 返回 `{ edit, place }` 表示选区就是已有的那条标注：不新建，改为编辑它。
   */
  create: (request: CreateRequest<S>) => Promise<void | { edit: Annotation; place: P }>;
  /** 写入成功后刷新阅读器里的标注；不传时依赖 subscribeAnnotations 的推送。 */
  refresh?: () => Promise<unknown> | void;
  /** 显示或清除错误（null）。错误显示在哪由阅读器决定。 */
  reportError: (message: string | null) => void;
  onCardChange?: (change: CardChange) => void;
  /** 弹层关闭后清掉浏览器或 iframe 里的选区。 */
  onClosed?: () => void;
}

export interface AnnotationEditor<S, P> {
  selection: S | null;
  newMode: NewMode | null;
  existing: { id: string; place: P } | null;
  /** 正在编辑的已有标注；标注被别处删除后为 null。 */
  active: Annotation | null;
  noteDraft: string;
  setNoteDraft: (value: string) => void;
  saving: boolean;
  confirmClose: boolean;
  setConfirmClose: (value: boolean) => void;
  draftDirty: boolean;
  /** 新选区：收起其他弹层。 */
  select: (selection: S | null) => void;
  /** 打开已有标注的编辑框。草稿检查由调用方决定。 */
  open: (annotation: Annotation, place: P) => void;
  startNote: (mode: NewMode) => void;
  /** 直接关闭，丢弃草稿。 */
  close: () => void;
  /** 有草稿时先确认再关闭。 */
  requestClose: () => void;
  saveNew: (mode: SaveMode, note?: string, color?: HighlightColor) => Promise<void>;
  saveExisting: () => Promise<void>;
  toggleCard: () => Promise<void>;
  recolor: (color: HighlightColor) => Promise<void>;
  remove: () => Promise<void>;
}

export function errorText(error: unknown): string {
  return String((error as { message?: string })?.message ?? error).replace(/^Error:\s*/i, "");
}

export function useAnnotationEditor<S, P>(options: AnnotationEditorOptions<S, P>): AnnotationEditor<S, P> {
  const [selection, setSelection] = useState<S | null>(null);
  const [newMode, setNewMode] = useState<NewMode | null>(null);
  const [existing, setExisting] = useState<{ id: string; place: P } | null>(null);
  const [noteDraft, setNoteDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [confirmClose, setConfirmClose] = useState(false);
  const optionsRef = useRef(options);
  optionsRef.current = options;

  const active = existing && options.annotations ? options.annotations.find((item) => item.id === existing.id) ?? null : null;
  const draftDirty = active ? noteDraft !== active.note : newMode !== null && noteDraft.length > 0;

  const select = useCallback((next: S | null) => {
    setSelection(next);
    setExisting(null);
    setNewMode(null);
    setNoteDraft("");
    setConfirmClose(false);
  }, []);

  const open = useCallback((annotation: Annotation, place: P) => {
    setSelection(null);
    setNewMode(null);
    setExisting({ id: annotation.id, place });
    setNoteDraft(annotation.note);
    setConfirmClose(false);
    optionsRef.current.reportError(null);
  }, []);

  const startNote = useCallback((mode: NewMode) => {
    setNewMode(mode);
    setNoteDraft("");
  }, []);

  const close = useCallback(() => {
    setSelection(null);
    setNewMode(null);
    setExisting(null);
    setNoteDraft("");
    setConfirmClose(false);
    optionsRef.current.reportError(null);
    optionsRef.current.onClosed?.();
  }, []);

  const requestClose = useCallback(() => {
    if (saving) return;
    if (draftDirty) { setConfirmClose(true); return; }
    close();
  }, [close, draftDirty, saving]);

  useEffect(() => {
    if (!selection && !existing) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") { event.preventDefault(); requestClose(); }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [existing, requestClose, selection]);

  /** 保存中互斥；失败时保留弹层和草稿，显示「<失败前缀>：原因」。 */
  const write = useCallback(async (failure: string, run: () => Promise<boolean | void>) => {
    setSaving(true);
    optionsRef.current.reportError(null);
    try {
      const keepOpen = await run();
      await optionsRef.current.refresh?.();
      if (keepOpen !== true) close();
    } catch (error) {
      optionsRef.current.reportError(`${failure}：${errorText(error)}`);
    } finally {
      setSaving(false);
    }
  }, [close]);

  const saveNew = useCallback(async (mode: SaveMode, note = "", color: HighlightColor = "yellow") => {
    if (!selection || saving) return;
    const current = selection;
    let switched: { edit: Annotation; place: P } | null = null;
    await write("保存标注失败", async () => {
      const result = await optionsRef.current.create({
        selection: current,
        mode,
        note,
        color: mode === "underline" ? "underline" : mode === "card" ? "card" : color,
        isCard: mode === "card",
      });
      if (result) { switched = result; return true; }
      if (mode === "card") optionsRef.current.onCardChange?.("created");
    });
    if (switched) {
      const { edit, place } = switched as { edit: Annotation; place: P };
      open(edit, place);
    }
  }, [open, saving, selection, write]);

  const saveExisting = useCallback(async () => {
    if (!active || saving) return;
    const target = active;
    await write("保存标注失败", async () => {
      await updateAnnotation(target.id, { note: noteDraft });
      if (target.isCard) optionsRef.current.onCardChange?.("edited");
    });
  }, [active, noteDraft, saving, write]);

  const toggleCard = useCallback(async () => {
    if (!active || saving) return;
    const target = active;
    await write("转换思考卡片失败", async () => {
      await updateAnnotation(target.id, { isCard: !target.isCard, note: noteDraft });
      optionsRef.current.onCardChange?.(target.isCard ? "unmade-card" : "made-card");
    });
  }, [active, noteDraft, saving, write]);

  const recolor = useCallback(async (color: HighlightColor) => {
    if (!active || saving) return;
    const target = active;
    await write("修改颜色失败", async () => {
      await updateAnnotation(target.id, { color });
      return true;
    });
  }, [active, saving, write]);

  const remove = useCallback(async () => {
    if (!active || saving) return;
    const target = active;
    let confirmed = false;
    try {
      confirmed = await confirmDialog(
        `确定删除这条${target.isCard ? "思考卡片" : "标注"}吗？原文件内容不会被删除。`,
        { title: "删除标注", kind: "warning" },
      );
    } catch (error) {
      optionsRef.current.reportError(`删除失败：${errorText(error)}`);
      return;
    }
    if (!confirmed) return;
    await write("删除标注失败", async () => {
      await deleteAnnotation(target.id);
      if (target.isCard) optionsRef.current.onCardChange?.("deleted");
    });
  }, [active, saving, write]);

  return {
    selection, newMode, existing, active, noteDraft, setNoteDraft, saving, confirmClose, setConfirmClose, draftDirty,
    select, open, startNote, close, requestClose, saveNew, saveExisting, toggleCard, recolor, remove,
  };
}

export interface AnnotationComposerProps<S extends { quote: string }, P> {
  editor: AnnotationEditor<S, P>;
  /** 样式类名前缀：Markdown 与 EPUB 用 omi-annotation，PDF 用 omi-pdf。 */
  classPrefix?: string;
  /** 加在对话框名称里，例如 PDF 的「保存 PDF 标注」。 */
  kindLabel?: string;
  newStyle?: CSSProperties;
  existingStyle?: CSSProperties;
  /** 在弹层里显示的错误；不传时由阅读器自己显示。 */
  error?: string | null;
  /** 编辑已有标注时的「问这段」「检查我的理解」。 */
  ai?: { ask: () => void; check: () => void };
  aiButtonClassName?: string;
}

/** 新建与编辑的两个弹层。 */
export function AnnotationComposer<S extends { quote: string }, P>({
  editor, classPrefix = "omi-annotation", kindLabel = "", newStyle, existingStyle, error, ai, aiButtonClassName,
}: AnnotationComposerProps<S, P>) {
  const p = classPrefix;
  const { selection, newMode, existing, active, noteDraft, saving, confirmClose, draftDirty } = editor;
  const confirm = confirmClose && (
    <div className={`${p}-confirm`}>草稿尚未保存，确定放弃吗？<div>
      <button type="button" onClick={() => editor.setConfirmClose(false)}>继续编辑</button>
      <button type="button" className="danger" onClick={editor.close}>放弃草稿</button>
    </div></div>
  );
  const heading = (title: string) => (
    <div className={`${p}-composer-heading`}>
      <strong className={`${p}-composer-title`}>{title}</strong>
      <button type="button" className={`${p}-close`} disabled={saving} onClick={editor.requestClose} aria-label="关闭">×</button>
    </div>
  );
  const errorBox = error ? <div className={`${p}-error`} role="alert">{error}</div> : null;
  const stop = (event: { stopPropagation: () => void }) => event.stopPropagation();

  return (
    <>
      {selection && newMode && (
        <div className={`${p}-composer`} style={newStyle} role="dialog" aria-label={newMode === "card" ? "保存思考卡片" : `保存${kindLabel}标注`} onMouseDown={stop}>
          {heading(newMode === "card" ? "思考卡片" : "添加标注")}
          <div className={`${p}-quote`}>“{selection.quote}”</div>
          <textarea
            autoFocus
            rows={3}
            value={noteDraft}
            onChange={(event) => editor.setNoteDraft(event.target.value)}
            disabled={saving}
            placeholder={newMode === "card" ? "写下你的想法…" : "补充一点说明（可选）"}
            aria-label={newMode === "card" ? "卡片里的想法" : "标注说明"}
          />
          {errorBox}
          <div className={`${p}-actions`}>
            <button type="button" disabled={saving} onClick={editor.close}>取消</button>
            <button type="button" className="primary" disabled={saving} onClick={() => void editor.saveNew(newMode, noteDraft)}>{saving ? "保存中…" : "保存"}</button>
          </div>
          {confirm}
        </div>
      )}

      {existing && active && (
        <div className={`${p}-composer ${p}-existing`} style={existingStyle} role="dialog" aria-label={`编辑${kindLabel}标注`} onMouseDown={stop}>
          {heading(active.isCard ? "思考卡片" : "标注")}
          <div className={`${p}-quote`}>“{active.quote}”</div>
          {!active.isCard && <HighlightColorPicker current={active.color} disabled={saving} onPick={(color) => void editor.recolor(color)} />}
          <textarea
            rows={3}
            value={noteDraft}
            onChange={(event) => editor.setNoteDraft(event.target.value)}
            disabled={saving}
            placeholder="记录一点想法…"
            aria-label={active.isCard ? "卡片里的想法" : "标注说明"}
          />
          {errorBox}
          <div className={`${p}-actions`}>
            <button type="button" className="danger" disabled={saving} onClick={() => void editor.remove()}>删除</button>
            <button type="button" disabled={saving} onClick={() => void editor.toggleCard()}>{active.isCard ? "取消卡片" : "转为思考卡片"}</button>
            <button type="button" className="primary" disabled={saving} onClick={() => void editor.saveExisting()}>{saving ? "保存中…" : "保存"}</button>
          </div>
          {ai && <div className={`${p}-ai-actions`}>
            <button type="button" className={aiButtonClassName} disabled={saving || draftDirty} onClick={ai.ask}>问这段 · 带出处</button>
            <button type="button" className={aiButtonClassName} disabled={saving || draftDirty} onClick={ai.check}>检查我的理解</button>
            {draftDirty && <small>先保存想法，再交给 AI 检查。</small>}
          </div>}
          {confirm}
        </div>
      )}
    </>
  );
}
