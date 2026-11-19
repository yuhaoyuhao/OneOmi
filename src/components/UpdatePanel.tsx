import { useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { api } from "../lib/api";
import { useFocusTrap } from "../lib/useFocusTrap";
import { formatBytes } from "../lib/dataBackup";
import {
  UPDATE_PROGRESS_EVENT,
  installHint,
  progressPercent,
  type DownloadedUpdate,
  type UpdateCheck,
  type UpdateProgress,
} from "../lib/updates";
import "./data-backup.css";

interface Props {
  onClose: () => void;
}

type Phase = "checking" | "checked" | "downloading" | "downloaded" | "installing" | "installed";

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 检查更新（2.0 I5）。打开面板就是用户要求检查，所以打开时检查一次；此外不在后台联网。 */
export function UpdatePanel({ onClose }: Props) {
  const panelRef = useRef<HTMLElement>(null);
  const [phase, setPhase] = useState<Phase>("checking");
  const [check, setCheck] = useState<UpdateCheck | null>(null);
  const [progress, setProgress] = useState<UpdateProgress | null>(null);
  const [downloaded, setDownloaded] = useState<DownloadedUpdate | null>(null);
  const [error, setError] = useState<string | null>(null);
  const busy = phase === "checking" || phase === "downloading" || phase === "installing";
  useFocusTrap(panelRef, true, onClose);

  const runCheck = async () => {
    setPhase("checking");
    setError(null);
    try {
      setCheck(await api.updateCheck());
    } catch (reason) {
      setError(errorText(reason));
    }
    setPhase("checked");
  };

  useEffect(() => {
    void runCheck();
  }, []);

  useEffect(() => {
    if (phase !== "downloading") return;
    let stop: (() => void) | null = null;
    let alive = true;
    void listen<UpdateProgress>(UPDATE_PROGRESS_EVENT, (event) => setProgress(event.payload)).then((unlisten) => {
      if (alive) stop = unlisten;
      else unlisten();
    }).catch(() => {});
    return () => { alive = false; stop?.(); };
  }, [phase]);

  const download = async () => {
    if (!check?.update) return;
    setError(null);
    setProgress(null);
    setPhase("downloading");
    try {
      setDownloaded(await api.updateDownload(check.update.version));
      setPhase("downloaded");
    } catch (reason) {
      setError(errorText(reason));
      setPhase("checked");
    }
  };

  const install = async () => {
    if (!downloaded) return;
    setError(null);
    setPhase("installing");
    try {
      await api.updateInstall(downloaded.version);
      setPhase("installed");
    } catch (reason) {
      setError(errorText(reason));
      setPhase("downloaded");
    }
  };

  const update = check?.update ?? null;
  const percent = progressPercent(progress);

  return (
    <div className="data-backup-mask" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <section ref={panelRef} className="data-backup" role="dialog" aria-modal="true" aria-labelledby="update-title" tabIndex={-1}>
        <header className="data-backup-head">
          <div>
            <p>UPDATE</p>
            <h1 id="update-title">检查更新</h1>
            <span>只向更新源请求一份版本清单，不发送任何能识别你的信息。安装包下载后先校验签名，再交给系统安装。</span>
          </div>
          <button type="button" className="data-backup-close" onClick={onClose} aria-label="关闭检查更新">×</button>
        </header>

        <section className="data-backup-section" aria-live="polite">
          {phase === "checking" && <p className="data-backup-note" role="status">正在检查更新…</p>}
          {check && !check.configured && (
            <p className="data-backup-note">这个版本没有配置更新源。请从发布页下载新版本安装；当前版本 {check.current}。</p>
          )}
          {check?.configured && !update && phase !== "checking" && !error && (
            <p className="data-backup-done" role="status">已是最新版本（{check.current}）。</p>
          )}
          {check?.configured && update && (
            <div className="data-backup-review" data-testid="update-available">
              <p className="data-backup-meta">当前 {check.current} → 新版本 {update.version}{update.pubDate ? ` · ${update.pubDate}` : ""} · {formatBytes(update.size)}</p>
              {update.notes && <p className="data-backup-note update-notes">{update.notes}</p>}
              {phase === "downloading" && (
                <div className="update-progress" role="progressbar" aria-label="下载进度" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}>
                  <span style={{ width: `${percent}%` }} />
                </div>
              )}
              {phase === "downloaded" && downloaded && <p className="data-backup-done" role="status">已下载并通过签名校验：<code>{downloaded.path}</code></p>}
              {phase === "installed" && <p className="data-backup-done" role="status">{installHint(check.platform)}</p>}
              <div className="data-backup-actions">
                {(phase === "checked" || phase === "downloading") && (
                  <button type="button" className="data-backup-primary" onClick={() => void download()} disabled={busy}>
                    {phase === "downloading" ? `正在下载… ${percent}%` : "下载并校验"}
                  </button>
                )}
                {(phase === "downloaded" || phase === "installing") && (
                  <button type="button" className="data-backup-primary" onClick={() => void install()} disabled={busy}>
                    {phase === "installing" ? "正在打开安装包…" : "安装"}
                  </button>
                )}
              </div>
            </div>
          )}
          {error && <p className="data-backup-error" role="alert">{error}</p>}
          {check?.configured && phase === "checked" && (
            <div className="data-backup-actions">
              <button type="button" className="data-backup-secondary" onClick={() => void runCheck()}>重新检查</button>
            </div>
          )}
        </section>
      </section>
    </div>
  );
}
