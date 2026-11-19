export interface ChatSessionMeta {
  id: string;
  title: string;
  pinned: boolean;
  updatedAt: number;
  manualTitle: boolean;
  /**
   * 2.0 E6：agent 可以读写的目录。没有设置（undefined）时用当前文件所在目录；
   * 设置为空数组表示不授权任何目录，agent 只在任务的输出目录里写文件。
   */
  workdirs?: string[];
}

/** 一个会话最多授权的目录数。出处是 src-tauri/resources/agent-contract.json，scripts/agent-contract-test.mjs 核对。 */
export const MAX_SESSION_WORKDIRS = 5;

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
      const workdirs = Array.isArray(entry.workdirs)
        ? entry.workdirs.filter((dir): dir is string => typeof dir === "string" && dir.length > 0).slice(0, MAX_SESSION_WORKDIRS)
        : undefined;
      return [{
        id: entry.id,
        title: typeof entry.title === "string" ? entry.title : "",
        pinned: entry.pinned === true,
        updatedAt: Number.isFinite(entry.updatedAt) ? Number(entry.updatedAt) : 0,
        manualTitle: entry.manualTitle === true,
        ...(workdirs ? { workdirs } : {}),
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
  patch: Partial<Pick<ChatSessionMeta, "title" | "pinned" | "updatedAt" | "manualTitle" | "workdirs">>,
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

/**
 * 2.0 E6：会话实际授权的目录。没有设置时是当前文件所在目录（isDefault 为 true）；
 * 没有打开文件时为空。
 */
export function sessionWorkdirs(meta: Pick<ChatSessionMeta, "workdirs"> | undefined, currentFile: string | null): { dirs: string[]; isDefault: boolean } {
  if (meta?.workdirs) return { dirs: meta.workdirs, isDefault: false };
  if (!currentFile) return { dirs: [], isDefault: true };
  const index = Math.max(currentFile.lastIndexOf("/"), currentFile.lastIndexOf("\\"));
  // 「/a.md」的父目录是根目录：根目录不能授权，按没有目录处理。
  const dir = index > 0 ? currentFile.slice(0, index) : "";
  return { dirs: dir && !/^[A-Za-z]:$/.test(dir) ? [dir] : [], isDefault: true };
}

/** 加一个目录：去重，已被上层目录覆盖的不加，加入的目录覆盖的子目录去掉，最多 5 个。 */
export function addWorkdir(dirs: string[], dir: string): { dirs: string[]; error: string | null } {
  const norm = (path: string) => path.replace(/[\\/]+$/, "");
  const inside = (child: string, parent: string) => {
    const c = norm(child);
    const p = norm(parent);
    return c === p || c.startsWith(`${p}/`) || c.startsWith(`${p}\\`);
  };
  const target = norm(dir);
  if (!target) return { dirs, error: "目录路径为空" };
  if (dirs.some((existing) => inside(target, existing))) return { dirs, error: "这个目录已经在授权范围里" };
  const next = [...dirs.filter((existing) => !inside(existing, target)), target];
  if (next.length > MAX_SESSION_WORKDIRS) return { dirs, error: `最多授权 ${MAX_SESSION_WORKDIRS} 个目录` };
  return { dirs: next, error: null };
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
