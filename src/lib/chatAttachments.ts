// Agent 对话的上下文附件（2.0 E7）。
//
// 附件是随一条消息一起交给 agent 的「数据」：文件、选中的文字、标注或卡片、搜索结果。
// 来源有两种：
//   - 拖放：拖到对话输入区。自定义类型 ATTACHMENT_MIME 携带 JSON；侧栏文件沿用
//     text/oneomi-path；只有纯文本时当作当前文档里选中的文字。
//   - 按钮或快捷键：笔记、搜索面板这类遮住对话的界面，通过 queueChatAttachment 交给对话面板。
// 🔴 发送前对话面板必须列出全部附件；附件内容一律截断，不读文件正文。

import type { Annotation } from "./annotations";
import type { BodySearchResult } from "./bodySearchProtocol";

export const ATTACHMENT_MIME = "application/x-oneomi-attachment";
/** 一条消息最多附带的条数。 */
export const MAX_ATTACHMENTS = 12;
/** 每条附件里文字的上限（字符）。 */
export const MAX_ATTACHMENT_TEXT = 4_000;
const MAX_PATH = 4_096;

export type ChatAttachment =
  | { kind: "file"; path: string }
  | { kind: "selection"; path: string | null; text: string }
  | { kind: "note"; id: string; path: string; quote: string; note: string; isCard: boolean }
  | { kind: "search"; path: string; text: string; section: string | null; page: number | null };

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const clip = (value: string) => value.slice(0, MAX_ATTACHMENT_TEXT);
const cleanPath = (value: unknown): string | null => {
  if (typeof value !== "string") return null;
  const path = value.trim();
  if (!path || path.length > MAX_PATH || path.includes("\0")) return null;
  return path;
};
const cleanText = (value: unknown): string | null => {
  if (typeof value !== "string") return null;
  const text = value.replace(/\0/g, "").trim();
  return text ? clip(text) : null;
};

/** 校验并截断一条附件；不认识或缺字段时返回 null。拖放进来的数据一律先经过这里。 */
export function sanitizeAttachment(value: unknown): ChatAttachment | null {
  if (!isRecord(value)) return null;
  switch (value.kind) {
    case "file": {
      const path = cleanPath(value.path);
      return path ? { kind: "file", path } : null;
    }
    case "selection": {
      const text = cleanText(value.text);
      if (!text) return null;
      return { kind: "selection", path: value.path === null ? null : cleanPath(value.path), text };
    }
    case "note": {
      const path = cleanPath(value.path);
      const quote = typeof value.quote === "string" ? clip(value.quote) : "";
      const note = typeof value.note === "string" ? clip(value.note) : "";
      if (!path || typeof value.id !== "string" || !value.id || (!quote.trim() && !note.trim())) return null;
      return { kind: "note", id: value.id.slice(0, 200), path, quote, note, isCard: value.isCard === true };
    }
    case "search": {
      const path = cleanPath(value.path);
      const text = cleanText(value.text);
      if (!path || !text) return null;
      const section = typeof value.section === "string" && value.section.trim() ? value.section.slice(0, 300) : null;
      const page = typeof value.page === "number" && Number.isInteger(value.page) && value.page > 0 ? value.page : null;
      return { kind: "search", path, text, section, page };
    }
    default:
      return null;
  }
}

export function attachmentFromAnnotation(annotation: Pick<Annotation, "id" | "path" | "quote" | "note" | "isCard">): ChatAttachment | null {
  return sanitizeAttachment({ kind: "note", id: annotation.id, path: annotation.path, quote: annotation.quote, note: annotation.note, isCard: annotation.isCard });
}

export function attachmentFromBodyResult(result: Pick<BodySearchResult, "path" | "quote" | "text" | "section" | "page">): ChatAttachment | null {
  return sanitizeAttachment({ kind: "search", path: result.path, text: result.quote || result.text, section: result.section, page: result.page });
}

/** 同一内容只附带一次。 */
export function attachmentKey(attachment: ChatAttachment): string {
  switch (attachment.kind) {
    case "file": return `file:${attachment.path}`;
    case "selection": return `selection:${attachment.path ?? ""}:${attachment.text}`;
    case "note": return `note:${attachment.id}`;
    case "search": return `search:${attachment.path}:${attachment.page ?? ""}:${attachment.text}`;
  }
}

function baseName(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() ?? path;
}

/** 界面上的两段文字：类别，以及内容摘要。 */
export function describeAttachment(attachment: ChatAttachment): { label: string; text: string } {
  switch (attachment.kind) {
    case "file": return { label: "文件", text: baseName(attachment.path) };
    case "selection": return { label: "选中文字", text: attachment.text };
    case "note": return { label: attachment.isCard ? "卡片" : "标注", text: attachment.note.trim() || attachment.quote };
    case "search": return { label: "搜索结果", text: `${baseName(attachment.path)}${attachment.page ? ` · 第 ${attachment.page} 页` : ""} · ${attachment.text}` };
  }
}

/** 加一条附件。重复时不变；超过上限时返回原因。 */
export function addAttachment(list: readonly ChatAttachment[], attachment: ChatAttachment): { list: ChatAttachment[]; error: string | null } {
  const key = attachmentKey(attachment);
  if (list.some((item) => attachmentKey(item) === key)) return { list: [...list], error: null };
  if (list.length >= MAX_ATTACHMENTS) return { list: [...list], error: `一条消息最多附带 ${MAX_ATTACHMENTS} 项` };
  return { list: [...list, attachment], error: null };
}

/** 设为拖放来源：同时写自定义类型和纯文本，拖到别处时仍是可读的文字。 */
export function writeAttachmentDrag(dataTransfer: DataTransfer, attachment: ChatAttachment): void {
  dataTransfer.effectAllowed = "copy";
  dataTransfer.setData(ATTACHMENT_MIME, JSON.stringify(attachment));
  const { text } = describeAttachment(attachment);
  dataTransfer.setData("text/plain", attachment.kind === "file" ? attachment.path : text);
}

/** 拖放的数据里是否可能有附件。dragover 时只能看类型，看不到内容。 */
export function dragMayHaveAttachment(types: readonly string[]): boolean {
  return types.includes(ATTACHMENT_MIME) || types.includes("text/oneomi-path") || types.includes("text/plain");
}

/** 从拖放数据里取附件。只有纯文本时，当作 `currentPath` 里选中的文字。 */
export function readAttachmentDrag(dataTransfer: Pick<DataTransfer, "getData">, currentPath: string | null): ChatAttachment | null {
  const raw = dataTransfer.getData(ATTACHMENT_MIME);
  if (raw) {
    try { return sanitizeAttachment(JSON.parse(raw)); } catch { return null; }
  }
  const path = cleanPath(dataTransfer.getData("text/oneomi-path"));
  if (path) return { kind: "file", path };
  const text = cleanText(dataTransfer.getData("text/plain"));
  return text ? { kind: "selection", path: currentPath, text } : null;
}

// ── 非拖放来源：交给对话面板的队列 ──

type Listener = (attachment: ChatAttachment) => void;
const listeners = new Set<Listener>();
const pending: ChatAttachment[] = [];

/** 把一条附件交给对话面板。面板还没挂载时先排队，挂载后一次交付。 */
export function queueChatAttachment(attachment: ChatAttachment): void {
  if (listeners.size === 0) { pending.push(attachment); return; }
  listeners.forEach((listener) => listener(attachment));
}

export function subscribeChatAttachments(listener: Listener): () => void {
  listeners.add(listener);
  pending.splice(0).forEach(listener);
  return () => { listeners.delete(listener); };
}
