import { invoke } from "@tauri-apps/api/core";

export interface DeletedSession {
  id: string;
  stamp: string;
  files: string[];
}

/** The session recycle bin is deliberately separate from the normal API map.
 * The host can register these two commands without changing the existing
 * delete/list/read conversation contracts. */
export const sessionTrash = {
  list: () => invoke<{ sessions: DeletedSession[] }>("list_deleted_sessions"),
  restore: (id: string, stamp: string) =>
    invoke<{ id: string; stamp: string; restored: number }>("restore_deleted_session", { id, stamp }),
};
