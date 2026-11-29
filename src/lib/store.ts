import { createSerialQueue } from "./jsonStore";
import { isRecord } from "./storageValidators";
import { api } from "./api";
import type { SidebarState, TagsState } from "./types";

type TagsMutation = (latest: TagsState) => TagsState | Promise<TagsState>;
type IndexSnapshot<T> = { value: T; fingerprint?: string };

export function emptySidebar(): SidebarState {
  return { folders: [], recent: [], pinned: [], sorts: {} };
}

export function emptyTags(): TagsState {
  return { version: 1, tags: [], files: {} };
}

/** Read an app-data index while preserving the distinction between missing and corrupt files. */
async function readIndexSnapshot<T extends object>(name: string, empty: T): Promise<IndexSnapshot<T>> {
  const result = await api.readAppData(name);
  if (!result.exists) return { value: empty };
  if (!result.content || !result.content.trim()) {
    throw new Error(`${name} 存在但内容为空；为避免清空你的索引，已停止写入。请检查或删除该文件后重试。`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.content);
  } catch {
    throw new Error(`${name} 不是合法的 JSON；为避免用空索引覆盖它，已停止写入。旧内容仍在快照目录里可以找回。`);
  }
  if (!isRecord(parsed)) {
    throw new Error(`${name} 结构不合法（顶层必须是对象）；为避免用空索引覆盖它，已停止写入。`);
  }
  return { value: { ...empty, ...parsed } as T, fingerprint: result.fingerprint };
}

async function readIndex<T extends object>(name: string, empty: T): Promise<T> {
  return (await readIndexSnapshot(name, empty)).value;
}

function validateSidebar(value: SidebarState): SidebarState {
  if (!Array.isArray(value.folders) || !Array.isArray(value.recent)
    || !Array.isArray(value.pinned) || !value.sorts || typeof value.sorts !== "object"
    || Array.isArray(value.sorts)) {
    throw new Error("sidebar.json 结构不合法（folders/recent/pinned 必须是数组，sorts 必须是对象）；为避免覆盖，已停止写入。");
  }
  return value;
}

const tagsQueue = createSerialQueue();
const sidebarQueue = createSerialQueue();

/** 侧栏与标签的唯一持久化边界。所有修改都重读并携带 CAS 指纹。 */
export const store = {
  readSidebarSnapshot: async (): Promise<{ value: SidebarState; fingerprint: string }> => {
    const snapshot = await readIndexSnapshot("sidebar.json", emptySidebar());
    return { value: validateSidebar(snapshot.value), fingerprint: snapshot.fingerprint ?? "" };
  },

  readSidebar: async (): Promise<SidebarState> => (await store.readSidebarSnapshot()).value,

  writeSidebar: (value: SidebarState, expectedFingerprint?: string | null) =>
    api.writeAppData("sidebar.json", JSON.stringify(value, null, 2), expectedFingerprint),

  mutateSidebar: (mutate: (latest: SidebarState) => SidebarState | Promise<SidebarState>): Promise<SidebarState> =>
    sidebarQueue(async () => {
      for (let attempt = 0; ; attempt += 1) {
        const snapshot = await store.readSidebarSnapshot();
        const next = await mutate(snapshot.value);
        try {
          await store.writeSidebar(next, snapshot.fingerprint);
          return next;
        } catch (error) {
          // Retry only when a fresh read proves that another writer changed the file.
          const current = await store.readSidebarSnapshot().catch(() => null);
          if (attempt >= 2 || !current || current.fingerprint === snapshot.fingerprint) throw error;
        }
      }
    }),

  readTags: async (): Promise<TagsState> => readIndex("tags.json", emptyTags()),

  writeTags: (value: TagsState, expectedFingerprint?: string | null) =>
    api.writeAppData("tags.json", JSON.stringify(value, null, 2), expectedFingerprint),

  mutateTags: (mutate: TagsMutation): Promise<TagsState> =>
    tagsQueue(async () => {
      const snapshot = await readIndexSnapshot("tags.json", emptyTags());
      const next = await mutate(snapshot.value);
      await store.writeTags(next, snapshot.fingerprint ?? "");
      return next;
    }),
};
