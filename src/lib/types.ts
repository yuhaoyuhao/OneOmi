/** OneOmi 共享类型 —— 与 Rust 侧的 serde 输出严格对应。 */

import type { ChatAttachment } from "./chatAttachments";

export type ViewerKind =
  | "folder" | "pdf" | "docx" | "pptx" | "xlsx" | "markdown" | "html"
  | "csv" | "data" | "image" | "heic" | "psd" | "video"
  | "model3d" | "cad" | "archive" | "epub" | "xmind"
  | "code" | "binary" | "svg" | "raw" | "unsupported";

export interface FileProbe {
  path: string;
  name: string;
  ext: string;
  mime: string;
  size: number;
  mtime: number;
  kind: ViewerKind;
}

export interface DirEntry {
  path: string;
  name: string;
  isDir?: boolean;
  size: number;
  mtime: number;
}

export interface SidebarFolder {
  id: string;
  name: string;
  /** linked 的文件夹内容来自磁盘目录，塞不进东西 */
  linked?: boolean;
  linkedPath?: string;
  files?: string[];
  pinned?: boolean;
  sort?: string;
}

export interface SidebarState {
  folders: SidebarFolder[];
  recent: string[];
  pinned: string[];
  sorts: Record<string, string>;
}

export interface TagsFile {
  name: string;
  size: number;
  mtime: number;
  tags: string[];
}

export interface TagsState {
  version: number;
  tags: string[];
  files: Record<string, TagsFile>;
}

export interface ChatMessage {
  role: "user" | "agent";
  at: string;
  text: string;
  opened?: string;
  /** agent 用 `oneomi say --file` 注明的产物文件（绝对路径）。 */
  files?: string[];
  context?: {
    path?: string;
    page?: number;
    selection?: string;
    shot?: string;
    styles?: Record<string, string | number>;
    /** 用户随消息附带的文件、选区、笔记和搜索结果（2.0 E7）。 */
    attachments?: ChatAttachment[];
  };
}

export interface ControlRequest {
  id: string;
  at: string;
  op: "snapshot" | "open" | "click" | "fill" | "press" | "scroll" | "viewer" | "goto" | "convert";
  path?: string;
  target?: string;
  value?: string;
  key?: string;
  amount?: number;
  png?: boolean;
  viewer?: { action: "fit" | "orbit" | "pan" | "zoom"; x?: number; y?: number; factor?: number };
}

/** 控制通道回给 agent 的快照 —— agent 据此决定下一步。 */
export interface ControlSnapshot {
  id: string;
  ok: boolean;
  error?: string;
  /** 当前打开的文件 */
  context: {
    path: string | null;
    kind: ViewerKind | null;
    page?: number | null;
    pageCount?: number | null;
    loading?: boolean;
    error?: string | null;
    selection?: string | null;
  };
  /** 可操作控件编号 */
  controls?: Array<{ id: string; role: string; label?: string; value?: string; enabled?: boolean }>;
  /** 3D/CAD 的模型视角 */
  viewer?: Record<string, number | string> | null;
  /** 用户正看着的样式（精确值） */
  styles?: Record<string, string | number> | null;
  image?: string | null;
  menus?: Array<{ id: string; label: string; enabled?: boolean }>;
  agentOnline?: boolean;
  at: string;
}

/** OCCT 探测出的 CAD 几何信息。 */
export interface CadInfo {
  faces: number;
  vertices: number;
  triangles: number;
  surfaceArea: number;
  bbox: {
    min: [number, number, number];
    max: [number, number, number];
    size: [number, number, number];
  };
  /** 从体量反推的单位猜测：m / cm / mm / unknown */
  unit: string;
}
