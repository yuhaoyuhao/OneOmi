/**
 * 自动更新（2.0 I5）的前端类型与文案。检查、下载、验签都在 Rust 侧（src-tauri/src/updater.rs）。
 * 只有用户点「检查更新」时才联网；请求只取一份清单，不带任何能识别用户的信息。
 */

export const UPDATE_PROGRESS_EVENT = "oneomi://update-progress";

export interface UpdateInfo {
  version: string;
  notes: string | null;
  pubDate: string | null;
  size: number;
}

export interface UpdateCheck {
  /** 构建时没有配置更新源与公钥：更新功能关闭。 */
  configured: boolean;
  current: string;
  /** darwin-aarch64、windows-x86_64 这样的平台名。 */
  platform: string;
  update: UpdateInfo | null;
}

export interface DownloadedUpdate {
  version: string;
  path: string;
  size: number;
}

export interface UpdateProgress {
  downloaded: number;
  total: number;
}

export function progressPercent(progress: UpdateProgress | null): number {
  if (!progress || progress.total <= 0) return 0;
  return Math.max(0, Math.min(100, Math.round((progress.downloaded / progress.total) * 100)));
}

/** 交给系统安装之后，用户还要做什么。 */
export function installHint(platform: string): string {
  if (platform.startsWith("darwin")) return "已打开安装包。把 OneOmi 拖到「应用程序」替换旧版，然后退出并重新打开 OneOmi。";
  if (platform.startsWith("windows")) return "安装程序已启动。按提示完成安装，然后重新打开 OneOmi。";
  return "已交给系统安装。完成后重新打开 OneOmi。";
}
