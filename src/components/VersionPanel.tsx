/** 版本面板 —— 对应原版的 version_folder 那套能力。
 *
 * 🔴 为什么值得做：OneOmi 会被 agent 通过文件通道写。
 *    agent 改坏了、用户后悔了，都得能退回去 ——
 *    没有版本就只剩「重装 + 重新下载」。
 *
 * 关键设计：**恢复之前先把当前内容存成新快照**。
 * 恢复本身是一次修改，不留退路的话点错一次就两头空。
 */

import { useCallback, useEffect, useState } from "react";
import { api } from "../lib/api";

interface Props {
  /** 数据文件名，如 tags.json / sidebar.json */
  name: string;
  onClose: () => void;
  onChanged?: () => void;
}

interface SnapshotRow {
  id: string;
  at: number;
  fingerprint: string;
  size: number;
}

/**
 * 🔴 后端只保证正常路径会返回 `{ versions: [...] }`，但这个面板是
 *    "点了设置就能点开"的那种入口，任何一次形状不符都不能让它变成白屏：
 *    这里把缺字段、非数组、坏条目统统就地收敛成空列表。
 */
function normalizeVersions(raw: unknown): SnapshotRow[] {
  if (!Array.isArray(raw)) return [];
  const rows: SnapshotRow[] = [];
  for (const [index, item] of raw.entries()) {
    if (!item || typeof item !== "object") continue;
    const entry = item as Record<string, unknown>;
    const at = Number(entry.at);
    const size = Number(entry.size);
    rows.push({
      // id 同时当 React key 用，缺失时按位置兜一个稳定值，避免整列表崩掉。
      id: typeof entry.id === "string" && entry.id ? entry.id : `row-${index}`,
      at: Number.isFinite(at) ? at : 0,
      fingerprint: typeof entry.fingerprint === "string" ? entry.fingerprint : "—",
      size: Number.isFinite(size) ? size : 0,
    });
  }
  return rows;
}

export function VersionPanel({ name, onClose, onChanged }: Props) {
  const [versions, setVersions] = useState<SnapshotRow[]>([]);
  const [usage, setUsage] = useState<{ files: number; bytes: number; filesTracked: number } | null>(null);
  const [preview, setPreview] = useState<{ id: string; content: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    const [listed, counted] = await Promise.all([
      api.listVersions(name).catch((e) => ({ error: String(e?.message ?? e) })),
      api.versionsUsage().catch(() => null),
    ]);
    // 读失败要显式说出来：静默显示「还没有历史版本」等于骗用户说没得可退。
    if ("error" in listed) {
      setLoadError(String(listed.error));
      setVersions([]);
    } else {
      setLoadError(null);
      setVersions(normalizeVersions((listed as { versions?: unknown }).versions));
    }
    if (counted) setUsage(counted);
    setLoading(false);
  }, [name]);

  useEffect(() => { void load(); }, [load]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const doSnapshot = async () => {
    setBusy(true);
    const r = await api.snapshotNow(name).catch((e) => ({ error: String(e?.message ?? e) }));
    setBusy(false);
    if ((r as any).error) { setMsg({ ok: false, text: (r as any).error }); return; }
    setMsg((r as any).skipped
      ? { ok: false, text: `没存：${(r as any).reason}` }
      : { ok: true, text: "已存为一个新版本" });
    void load();
  };

  const doRestore = async (id: string) => {
    if (!confirm(`用这个版本覆盖当前内容？\n\n覆盖前的当前内容会自动存为新版本。`)) return;
    setBusy(true);
    const r = await api.restoreVersion(name, id).catch((e) => ({ error: String(e?.message ?? e) }));
    setBusy(false);
    if ((r as any).error) { setMsg({ ok: false, text: (r as any).error }); return; }
    setMsg({ ok: true, text: (r as any).note ?? "已恢复" });
    setPreview(null);
    void load();
    onChanged?.();
  };

  const doDelete = async (id: string) => {
    if (!confirm(`删掉这个历史版本？\n\n只删这份副本，当前内容不受影响。`)) return;
    await api.deleteVersion(name, id).catch(() => {});
    void load();
  };

  const doPrune = async () => {
    setBusy(true);
    const r = await api.pruneVersions(name, 20).catch(() => null);
    setBusy(false);
    setMsg({ ok: true, text: `清理了 ${r?.pruned ?? 0} 份（每份文件只留最近 20 个）` });
    void load();
  };

  return (
    <div className="modal-mask" role="presentation" onClick={onClose}>
      <div className="modal" role="dialog" aria-modal="true" aria-labelledby="version-panel-title" onClick={(e) => e.stopPropagation()} style={{ minWidth: 620 }}>
        <h3 id="version-panel-title">
          版本历史 · {name}
          <span style={{ float: "right", fontWeight: 400, fontSize: 11, color: "var(--text-faint)" }}>
            {usage ? `${usage.files} 份 · ${fmtBytes(usage.bytes)}` : ""}
          </span>
        </h3>

        <div className="modal-body" style={{ maxHeight: 420 }}>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <button className="tb-btn" disabled={busy} onClick={() => void doSnapshot()}>
              存一份当前状态
            </button>
            <button className="tb-btn" disabled={busy || versions.length === 0} onClick={() => void doPrune()}>
              清理旧的
            </button>
            <button className="tb-btn" disabled={busy} onClick={() => void load()}>
              刷新
            </button>
          </div>

          {msg && (
            <div style={{
              fontSize: 11.5,
              color: msg.ok ? "var(--accent)" : "var(--danger)",
              padding: "6px 9px", borderRadius: 5,
              background: msg.ok ? "var(--accent-soft)" : "rgba(214,69,69,.1)",
            }}>{msg.text}</div>
          )}

          {loadError ? (
            <div className="editor-reader-error" role="alert">
              读取版本列表失败：{loadError}
              <div style={{ marginTop: 6 }}>
                文件本身没有被改动。可以点上面的「刷新」重试。
              </div>
            </div>
          ) : loading ? (
            <div style={{ fontSize: 12, color: "var(--text-faint)", padding: "14px 0" }}>
              <span className="spin" /> 正在读取历史版本…
            </div>
          ) : versions.length === 0 ? (
            <div style={{ fontSize: 12, color: "var(--text-faint)", padding: "14px 0" }}>
              还没有历史版本。每次内容被改动前的旧值都会自动存一份。
            </div>
          ) : (
            <table className="grid" style={{ width: "100%" }}>
              <thead>
                <tr><th>时间</th><th>指纹</th><th style={{ width: 62 }}>大小</th><th style={{ width: 150 }} /></tr>
              </thead>
              <tbody>
                {versions.map((v) => (
                  <tr key={v.id}>
                    <td>{v.at ? new Date(v.at).toLocaleString("zh-CN") : "时间未知"}</td>
                    <td style={{ fontFamily: "var(--mono)", fontSize: 11 }}>{v.fingerprint}</td>
                    <td className="num">{fmtBytes(v.size)}</td>
                    <td style={{ textAlign: "right", whiteSpace: "nowrap" }}>
                      <button className="tool-btn" onClick={() => {
                        api.readVersion(name, v.id)
                          .then((r) => setPreview({ id: v.id, content: r.content }))
                          .catch((e) => setMsg({ ok: false, text: String(e?.message ?? e) }));
                      }}>看</button>
                      <button className="tool-btn" onClick={() => void doRestore(v.id)}>恢复</button>
                      <button className="tool-btn" onClick={() => void doDelete(v.id)}>删</button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}

          {preview && (
            <div>
              <div style={{ fontSize: 11, color: "var(--text-faint)", marginBottom: 4 }}>
                版本 {preview.id} 的内容：
              </div>
              <pre className="code-view" style={{
                background: "var(--bg-sunken)", borderRadius: 6, padding: 10,
                maxHeight: 200, overflow: "auto", margin: 0, fontSize: 11,
              }}>{preview.content.slice(0, 4000)}{preview.content.length > 4000 ? "\n…（截断）" : ""}</pre>
            </div>
          )}
        </div>

        <div className="modal-foot">
          <button className="tb-btn" onClick={onClose}>关闭<kbd style={{ marginLeft: 6 }}>Esc</kbd></button>
        </div>
      </div>
    </div>
  );
}

function fmtBytes(b: number): string {
  if (!b) return "0 B";
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
  return `${(b / 1024 / 1024).toFixed(1)} MB`;
}