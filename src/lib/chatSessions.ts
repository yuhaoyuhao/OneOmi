export interface ChatSessionMeta {
  id: string;
  title: string;
  pinned: boolean;
  updatedAt: number;
  manualTitle: boolean;
}

const STORAGE_KEY = "oneomi.chat-session-meta.v1";

function storage(): Storage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

function readAll(): ChatSessionMeta[] {
  try {
    const raw = storage()?.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((item): ChatSessionMeta[] => {
      if (!item || typeof item !== "object") return [];
      const entry = item as Partial<ChatSessionMeta>;
      if (typeof entry.id !== "string" || !entry.id) return [];
      return [{
        id: entry.id,
        title: typeof entry.title === "string" ? entry.title : "",
        pinned: entry.pinned === true,
        updatedAt: Number.isFinite(entry.updatedAt) ? Number(entry.updatedAt) : 0,
        manualTitle: entry.manualTitle === true,
      }];
    });
  } catch {
    return [];
  }
}

function writeAll(items: ChatSessionMeta[]) {
  try {
    storage()?.setItem(STORAGE_KEY, JSON.stringify(items));
  } catch {
    // Session labels are a convenience; agent chat continues without them.
  }
}

export function readChatSessionMeta(): ChatSessionMeta[] {
  return readAll().sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt - a.updatedAt);
}

export function titleFromMessage(text: string): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (!clean) return "新会话";
  // 按码点截断，避免把 emoji 的代理对切成半个字符。
  const chars = Array.from(clean);
  return chars.length > 28 ? `${chars.slice(0, 28).join("")}…` : clean;
}

export function mergeChatSessionMeta(ids: string[]): ChatSessionMeta[] {
  const current = new Map(readAll().map((item) => [item.id, item]));
  return ids.map((id) => current.get(id) ?? {
    id,
    title: `会话 ${id.replace(/^session-/, "").slice(0, 8)}`,
    pinned: false,
    updatedAt: 0,
    manualTitle: false,
  }).sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt - a.updatedAt);
}

export function updateChatSessionMeta(
  id: string,
  patch: Partial<Pick<ChatSessionMeta, "title" | "pinned" | "updatedAt" | "manualTitle">>,
): ChatSessionMeta[] {
  const items = readAll();
  const at = items.findIndex((item) => item.id === id);
  const previous: ChatSessionMeta = items[at] ?? {
    id,
    title: "",
    pinned: false,
    updatedAt: 0,
    manualTitle: false,
  };
  const next: ChatSessionMeta = { ...previous, ...patch, id };
  if (at < 0) items.push(next);
  else items[at] = next;
  writeAll(items);
  return readChatSessionMeta();
}

export function removeChatSessionMeta(id: string): ChatSessionMeta[] {
  writeAll(readAll().filter((item) => item.id !== id));
  return readChatSessionMeta();
}

export function readChatDraft(id: string): string {
  try {
    return storage()?.getItem(`oneomi.chat-draft.${id}`) ?? "";
  } catch {
    return "";
  }
}

export function writeChatDraft(id: string, value: string): void {
  try {
    const store = storage();
    if (!store) return;
    if (value.trim()) store.setItem(`oneomi.chat-draft.${id}`, value);
    else store.removeItem(`oneomi.chat-draft.${id}`);
  } catch {
    // Draft backup is best effort.
  }
}

export function autoTitleSession(id: string, firstUserText: string): ChatSessionMeta[] {
  const existing = readAll().find((item) => item.id === id);
  if (existing?.manualTitle && existing.title.trim()) return readChatSessionMeta();
  const title = titleFromMessage(firstUserText);
  // 轮询会反复带着同一条首条消息调用这里。标题没变时不要刷新 updatedAt，
  // 否则「最近更新时间」会变成「最近读取时间」，会话排序和写盘都跟着抖。
  if (existing && existing.title === title) return readChatSessionMeta();
  return updateChatSessionMeta(id, {
    title,
    updatedAt: Date.now(),
  });
}
