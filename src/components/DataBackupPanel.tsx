import { useRef, useState } from "react";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { api } from "../lib/api";
import { useFocusTrap } from "../lib/useFocusTrap";
import {
  backupStamp,
  formatBackupTime,
  formatBytes,
  summarizeBackup,
  type BackupInfo,
  type DataExportResult,
  type DataRestoreResult,
} from "../lib/dataBackup";
import "./data-backup.css";

interface Props {
  onClose: () => void;
  /** 恢复之后内存里的数据都过期了，必须重新载入。测试里替换掉。 */
  onReload?: () => void;
}

type Busy = null | "export" | "inspect" | "restore";

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function pickDirectory(title: string): Promise<string | null> {
  const picked = await openDialog({ directory: true, multiple: false, title });
  return typeof picked === "string" ? picked : null;
}

/** 数据导出与恢复（2.0 F10）。从「设置 → 工作台」打开。 */
export function DataBackupPanel({ onClose, onReload = () => window.location.reload() }: Props) {
  const panelRef = useRef<HTMLElement>(null);
  const [busy, setBusy] = useState<Busy>(null);
  const [exported, setExported] = useState<DataExportResult | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);
  const [info, setInfo] = useState<BackupInfo | null>(null);
  const [restoreError, setRestoreError] = useState<string | null>(null);
  const [restored, setRestored] = useState<DataRestoreResult | null>(null);
  // 恢复之后关闭面板也必须重新载入：留在旧状态里继续操作，会把过期数据写回去。
  const close = restored ? onReload : onClose;
  useFocusTrap(panelRef, true, busy === "restore" ? undefined : close);

  const exportData = async () => {
    setExportError(null);
    setExported(null);
    try {
      const dir = await pickDirectory("选择导出到哪个目录");
      if (!dir) return;
      setBusy("export");
      setExported(await api.dataExport(dir, backupStamp(new Date())));
    } catch (error) {
      setExportError(errorText(error));
    } finally {
      setBusy(null);
    }
  };

  const chooseBackup = async () => {
    setRestoreError(null);
    setInfo(null);
    try {
      const dir = await pickDirectory("选择一个 OneOmi 导出的文件夹");
      if (!dir) return;
      setBusy("inspect");
      setInfo(await api.dataBackupInspect(dir));
    } catch (error) {
      setRestoreError(errorText(error));
    } finally {
      setBusy(null);
    }
  };

  const restore = async () => {
    if (!info) return;
    setRestoreError(null);
    setBusy("restore");
    try {
      setRestored(await api.dataRestore(info.dir));
      setInfo(null);
    } catch (error) {
      setRestoreError(errorText(error));
    } finally {
      setBusy(null);
    }
  };

  const summary = info ? summarizeBackup(info.files) : [];
  const overwrites = info ? info.files.filter((file) => file.exists).length : 0;

  return (
    <div className="data-backup-mask" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget && busy !== "restore") close(); }}>
      <section ref={panelRef} className="data-backup" role="dialog" aria-modal="true" aria-labelledby="data-backup-title" tabIndex={-1}>
        <header className="data-backup-head">
          <div>
            <p>DATA</p>
            <h1 id="data-backup-title">导出与恢复数据</h1>
            <span>标注、卡片、复习记录和会话都只存在这台电脑上。导出一份放到别处，换电脑或数据出错时可以恢复。</span>
          </div>
          <button type="button" className="data-backup-close" onClick={close} disabled={busy === "restore"} aria-label={restored ? "关闭并重新载入" : "关闭导出与恢复"}>×</button>
        </header>

        <section className="data-backup-section" aria-labelledby="data-backup-export">
          <h2 id="data-backup-export">导出</h2>
          <p className="data-backup-note">在你选的目录里新建一个「OneOmi-备份-时间」文件夹。知识库索引、翻译与 OCR 缓存不导出，它们可以重新生成。</p>
          <div className="data-backup-actions">
            <button type="button" className="data-backup-primary" onClick={() => void exportData()} disabled={busy !== null}>
              {busy === "export" ? "正在导出…" : "选择目录并导出…"}
            </button>
          </div>
          {exported && (
            <p className="data-backup-done" role="status">
              已导出 {exported.files} 个文件（{formatBytes(exported.bytes)}）到 <code>{exported.dir}</code>
            </p>
          )}
          {exportError && <p className="data-backup-error" role="alert">导出失败：{exportError}</p>}
        </section>

        <section className="data-backup-section" aria-labelledby="data-backup-restore">
          <h2 id="data-backup-restore">恢复</h2>
          <p className="data-backup-note">选择一个导出的文件夹。恢复前会先校验每个文件，并把当前数据另存一份；恢复后应用重新载入。</p>
          {!restored && (
            <div className="data-backup-actions">
              <button type="button" className="data-backup-secondary" onClick={() => void chooseBackup()} disabled={busy !== null}>
                {busy === "inspect" ? "正在校验…" : "选择备份目录…"}
              </button>
            </div>
          )}
          {info && (
            <div className="data-backup-review" data-testid="data-backup-review">
              <p className="data-backup-meta">
                导出于 {formatBackupTime(info.createdAt)} · OneOmi {info.appVersion || "版本未知"} · {formatBytes(info.bytes)}
              </p>
              <ul className="data-backup-summary">
                {summary.map((item) => (
                  <li key={item.category}>
                    <span>{item.label}</span>
                    <span>{item.files} 个文件{item.overwrites ? `，覆盖现有 ${item.overwrites} 个` : ""}</span>
                  </li>
                ))}
              </ul>
              {info.dataVersion < info.currentDataVersion && (
                <p className="data-backup-note">这份备份来自较旧的数据版本（{info.dataVersion}）。恢复后请退出并重新打开 OneOmi，完成数据迁移。</p>
              )}
              <p className="data-backup-warn">
                恢复会覆盖 {overwrites} 个现有文件
                {info.removes.length > 0
                  ? `，并删除上次恢复新建的 ${info.removes.length} 个文件（${info.removes.join("、")}）；备份里没有的其他文件保持不变。`
                  : "；备份里没有的文件保持不变。"}
              </p>
              <div className="data-backup-actions">
                <button type="button" className="data-backup-danger" onClick={() => void restore()} disabled={busy !== null}>
                  {busy === "restore" ? "正在恢复…" : "恢复这份备份"}
                </button>
                <button type="button" className="data-backup-secondary" onClick={() => setInfo(null)} disabled={busy !== null}>取消</button>
              </div>
            </div>
          )}
          {restored && (
            <div className="data-backup-done" role="status">
              <p>已恢复 {restored.restored} 个文件{restored.removed > 0 ? `，删除上次恢复新建的 ${restored.removed} 个文件` : ""}。恢复前的数据另存在 <code>{restored.backup}</code>，选它再恢复一次即可撤销。</p>
              {restored.rewoundTo !== null && <p>请退出并重新打开 OneOmi，完成数据迁移。</p>}
              <div className="data-backup-actions">
                <button type="button" className="data-backup-primary" onClick={onReload}>重新载入</button>
              </div>
            </div>
          )}
          {restoreError && <p className="data-backup-error" role="alert">{restoreError}</p>}
        </section>
      </section>
    </div>
  );
}
