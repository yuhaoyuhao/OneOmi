/**
 * 数据导出与恢复（2.0 F10）的前端规则：类型、导出目录的时间戳、文件分类与摘要。
 *
 * 导出与恢复本身在 Rust 侧（src-tauri/src/data_backup.rs）：
 * 导出写 manifest.json（每个文件的字节数与 SHA-256），恢复前完整校验，
 * 并把当前数据另存到数据目录的 backups/pre-restore-<时间>/，恢复可以撤销。
 */

export interface DataExportResult {
  dir: string;
  files: number;
  bytes: number;
}

export interface BackupEntry {
  name: string;
  bytes: number;
  /** 数据目录里已有同名文件，恢复会覆盖它。 */
  exists: boolean;
}

export interface BackupInfo {
  dir: string;
  /** 导出时间，Unix 秒。 */
  createdAt: number;
  appVersion: string;
  dataVersion: number;
  currentDataVersion: number;
  bytes: number;
  files: BackupEntry[];
  /** 这份是恢复前自动保存的副本时：恢复会删除的文件（上次恢复新建、数据目录里现在还有的）。 */
  removes: string[];
}

export interface DataRestoreResult {
  restored: number;
  /** 删除的文件数：撤销恢复时删掉上次恢复新建的文件。 */
  removed: number;
  /** 恢复前的数据另存在这里；选它再恢复一次即可撤销。 */
  backup: string;
  /** 备份的数据版本比当前旧：版本号已退回，重启后迁移。 */
  rewoundTo: number | null;
}

export type BackupCategory = "annotations" | "cards" | "reviews" | "sessions" | "other";

export const CATEGORY_LABELS: Record<BackupCategory, string> = {
  annotations: "标注",
  cards: "卡片",
  reviews: "复习记录",
  sessions: "会话",
  other: "设置与其他",
};

const CATEGORY_ORDER: BackupCategory[] = ["annotations", "cards", "reviews", "sessions", "other"];

/** 导出目录名里的本地时间：YYYYMMDD-HHMMSS。Rust 侧按同一格式校验。 */
export function backupStamp(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

export function backupCategory(name: string): BackupCategory {
  // EPUB 标注与其他格式的标注同在 annotations.json。
  if (/^annotations(-trash)?\.json$/.test(name)) return "annotations";
  if (name === "cards.json") return "cards";
  if (name === "reviews.json") return "reviews";
  if (/^chat-(user|agent)-.+\.jsonl$/.test(name) || /^doc-chat-.+\.json$/.test(name)) return "sessions";
  return "other";
}

export interface CategorySummary {
  category: BackupCategory;
  label: string;
  files: number;
  /** 其中会覆盖数据目录里现有文件的个数。 */
  overwrites: number;
}

/** 按类别汇总，只列有文件的类别，顺序固定。 */
export function summarizeBackup(files: BackupEntry[]): CategorySummary[] {
  const counts = new Map<BackupCategory, CategorySummary>();
  for (const file of files) {
    const category = backupCategory(file.name);
    const entry = counts.get(category) ?? { category, label: CATEGORY_LABELS[category], files: 0, overwrites: 0 };
    entry.files += 1;
    if (file.exists) entry.overwrites += 1;
    counts.set(category, entry);
  }
  return CATEGORY_ORDER.flatMap((category) => counts.get(category) ?? []);
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export function formatBackupTime(seconds: number): string {
  const date = new Date(seconds * 1000);
  if (!Number.isFinite(date.getTime()) || seconds <= 0) return "时间未知";
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}
