/** 与 Rust 后端的唯一通道 —— 所有 invoke 都从这里走。 */

import { invoke } from "@tauri-apps/api/core";
import type { AgentName } from "./agentNames";
import type { AgentTask, TaskApplyResult, TaskChanges, TaskControl, TaskDecision, TaskFileSide } from "./agentTasks";
import type { BackupInfo, DataExportResult, DataRestoreResult } from "./dataBackup";
import type { DownloadedUpdate, UpdateCheck } from "./updates";
import type { OfficePreview } from "./officeTypes";
import type { EpubChapterResponse, EpubOpenResponse, EpubSearchResponse } from "./epubTypes";
import type {
  ChatMessage, ControlRequest, ControlSnapshot, DirEntry, FileProbe,
} from "./types";
import type { ReadingAiResponse, ReadingAiStatus, ReadingAiTask } from "./readingAiTypes";
import type { DataMigrationStatus, ModelSettings, ModelSettingsView, ModelTestResult } from "./modelSettings";
import type { PdfOcrResult } from "./pdfTypes";
import type { LibraryAnswer, LibraryAskTask, LibraryQaPacket, QuestionRetrievalRequest } from "./libraryQa";
import type { DocChatTask, DocumentQuestionRequest } from "./docChat";
import type { StudioPacket, StudioPrepareRequest, StudioResult } from "./studio";
import type { DocumentOutline, OutlineRequest } from "./mindmap";
import type { CachedTranslations, LookupResponse, LookupTask, TranslateResponse, TranslateTask, TranslationSegment, TranslationTarget } from "./translationTypes";
import type {
  Document,
  DocumentSummary,
  ExtractionUpsert,
  Evidence,
  CheckResponse,
  CheckTask,
  CheckAssemblyPreview,
  Library,
  LibraryPreview,
  RetrievalPacket,
  RetrievalRequest,
  SourceKind,
} from "./knowledgeTypes";

export interface AgentSetupStatus {
  agentName: AgentName;
  nodeAvailable: boolean;
  nodeVersion: string | null;
  nodeSupported: boolean;
  cliAvailable: boolean;
  cliPath: string | null;
  command: string | null;
  online: boolean;
  info: unknown;
  codexCliAvailable: boolean;
  /** 当前 agentName 对应的 CLI 是否在 PATH 上（codexCliAvailable 只服务阅读 AI）。 */
  agentCliAvailable: boolean;
}

/** App 管理的 watch 进程状态（2.0 E1）。终端里运行的 watch 不在 hosted 里，只体现在 online。 */
export interface AgentHostStatus {
  hosted: { agent: AgentName; pid: number; startedAt: string } | null;
  lastExit: { agent: AgentName; code: number | null; at: string; requested: boolean } | null;
  log: Array<{ at: string; stream: "out" | "err" | "app"; text: string }>;
  online: boolean;
  info: unknown;
}

export interface DeletedSession {
  id: string;
  stamp: string;
  files: string[];
}

export const api = {
  probeFile: (path: string) => invoke<FileProbe>("probe_file", { path }),
  listDir: (path: string) => invoke<{ path: string; entries: DirEntry[] }>("list_dir", { path }),
  listDirDeep: (path: string, maxDepth?: number, maxFiles?: number) =>
    invoke<{ root: string; files: DirEntry[]; dirs: string[]; truncated: boolean }>(
      "list_dir_deep", { path, maxDepth, maxFiles },
    ),

  readTextFile: (path: string) =>
    invoke<{ path: string; size: number; lines: number; text: string }>("read_text_file", { path }),
  saveTextFile: (
    path: string,
    content: string,
    expectedOriginal: string | null,
    createNew = false,
  ) => invoke<{
    path: string;
    bytes: number;
    fingerprint: string;
    snapshot: string | null;
  }>("save_text_file", { path, content, expectedOriginal, createNew }),
  readBinaryFile: (path: string) =>
    invoke<{ path: string; size: number; base64: string }>("read_binary_file", { path }),
  openFileReader: (path: string) => invoke<{ id: string; size: number; fingerprint: string }>("open_file_reader", { path }),
  readFileChunk: (id: string, offset: number, length: number) => invoke<ArrayBuffer>("read_file_chunk", { id, offset, length }),
  hashFileReader: (id: string) => invoke<string>("hash_file_reader", { id }),
  closeFileReader: (id: string) => invoke<void>("close_file_reader", { id }),
  prepareMediaStream: (path: string) => invoke<string>("prepare_media_stream", { path }),
  prepareOffice: (path: string, requestId: string) => invoke<OfficePreview>("office_prepare", { path, requestId }),
  cancelOffice: (requestId: string) => invoke<void>("office_cancel", { requestId }),
  epubOpen: (path: string) => invoke<EpubOpenResponse>("epub_open", { path }),
  epubChapter: (path: string, href: string) => invoke<EpubChapterResponse>("epub_chapter", { path, href }),
  epubSearch: (path: string, query: string) => invoke<EpubSearchResponse>("epub_search", { path, query }),
  tablePage: (path: string, startRow: number, rowCount = 200, startCol = 0, colCount = 40, delimiter?: string) =>
    invoke<unknown>("table_page", { path, startRow, rowCount, startCol, colCount, delimiter }),
  textPage: (path: string, offset: number, maxBytes = 256 * 1024) => invoke<unknown>("text_page", { path, offset, maxBytes }),
  tableSearch: (path: string, query: string, delimiter?: string) => invoke<unknown>("table_search", { path, query, delimiter }),
  readImage: (path: string) =>
    invoke<{ path: string; dataUri: string; width: number; height: number }>("read_image", { path }),
  readHeicPreview: (path: string, quality?: number) =>
    invoke<{ path: string; dataUri: string; width: number; height: number }>(
      "read_heic_preview", { path, quality },
    ),

  readAppData: (name: string) =>
    invoke<{ name: string; content: string | null; fingerprint?: string; exists: boolean }>(
      "read_app_data", { name },
    ),
  writeAppData: (name: string, content: string, expectedFingerprint?: string | null) =>
    invoke<{ name: string; bytes: number; fingerprint: string; snapshot: string | null }>(
      "write_app_data", { name, content, expectedFingerprint },
    ),

  // ── CAD：走 OCCT 三角化，输出 glTF 交给 three.js ──
  probeCad: (path: string, quality?: string) =>
    invoke<any>("probe_cad", { path, quality }),
  convertCad: (path: string, quality?: string) =>
    invoke<{ gltf: string; bin: string; cached: boolean; info: any }>("convert_cad", { path, quality }),
  cadSupported: (path: string) =>
    invoke<{ supported: boolean }>("cad_supported", { path }),
  cadQualityPresets: () => invoke<Array<{ id: string; label: string; note: string }>>("cad_quality_presets"),

  writeOutput: (path: string, base64Data: string) =>
    invoke<{ path: string; bytes: number }>("write_output", { path, base64Data }),
  extractViewText: (path: string) => invoke<any>("extract_view_text", { path }),

  readPsdPreview: (path: string) =>
    invoke<{ path: string; dataUri: string; width: number; height: number; note: string }>(
      "read_psd_preview", { path },
    ),

  captureWindow: (out: string | null) =>
    invoke<{ image: string; width: number; height: number; bytes: number }>("capture_window", { out }),

  // ── HTML 内联 ──
  readHtmlInlined: (path: string) =>
    invoke<{ html: string; inlined: number; skipped: number; bytes: number }>(
      "read_html_inlined", { path },
    ),

  // ── RAW ──
  readRawPreview: (path: string) =>
    invoke<{ dataUri: string; width: number; height: number; bytes: number }>(
      "read_raw_preview", { path },
    ),

  // ── 菜单 / 窗口 ──
  updateMenu: (hasDoc: boolean, name?: string) =>
    invoke<any>("update_menu", { hasDoc, name }),
  setTheme: (dark: boolean | null) => invoke<void>("set_theme", { dark }),

  // ── 版本快照 ──
  listVersions: (name: string) => invoke<{ versions: unknown[] }>("list_versions", { name }),
  readVersion: (name: string, id: string) =>
    invoke<{ content: string }>("read_version", { name, id }),
  deleteVersion: (name: string, id: string) =>
    invoke<{ deleted: string; name: string }>("delete_version", { name, id }),
  snapshotNow: (name: string) => invoke<{ id: string; fingerprint: string; bytes: number } | { id: string; skipped: true; reason: string }>("snapshot_now", { name }),
  restoreVersion: (name: string, id: string) =>
    invoke<{ restored: string; bytes: number; backup: string | null; note: string }>("restore_version", { name, id }),
  pruneVersions: (name?: string, keep?: number) =>
    invoke<{ pruned: number; prunedGlobal: number; keep: number }>(
      "prune_versions", { name, keep },
    ),
  versionsUsage: () =>
    invoke<{ files: number; bytes: number; filesTracked: number }>("versions_usage"),

  copyFile: (src: string, dst: string) =>
    invoke<{ path: string; bytes: number }>("copy_file", { src, dst }),

  // open_external 只接受**已存在的本地路径**（Rust 侧会先 stat），
  // 预览里的 http(s) 链接必须走 open_url 交给系统浏览器。
  openExternal: (path: string) => invoke<void>("open_external", { path }),
  /** 用系统默认浏览器打开 URL（Rust 只放行 http/https，返回空值）。 */
  openUrl: (url: string) => invoke<void>("open_url", { url }),
  revealInFinder: (path: string) => invoke<void>("reveal_in_finder", { path }),

  listSessions: () => invoke<{ sessions: string[] }>("list_sessions"),
  readConversation: (id: string) => invoke<{ messages: ChatMessage[] }>("read_conversation", { id }),
  deleteSession: (id: string) => invoke<{ id: string; moved: string[] }>("delete_session", { id }),
  listDeletedSessions: () => invoke<{ sessions: DeletedSession[] }>("list_deleted_sessions"),
  restoreDeletedSession: (id: string, stamp: string) =>
    invoke<{ id: string; stamp: string; restored: number }>("restore_deleted_session", { id, stamp }),
  userSay: (id: string | null, text: string, context?: any) =>
    invoke<{ id: string; message: ChatMessage }>("user_say", { id, text, context }),
  agentStatus: () => invoke<{ online: boolean; info: any }>("agent_status"),
  /** Materialize the bundled tour under ~/.oneomi; never overwrites user edits. */
  prepareOnboardingSample: () =>
    invoke<{ path: string; name: string; reused: boolean }>("prepare_onboarding_sample"),
  /** Read-only environment diagnosis; it never starts an agent or calls a model. */
  agentSetupStatus: (agentName: AgentName = "codex") =>
    invoke<AgentSetupStatus>("agent_setup_status", { agentName }),
  /** 2.0 E1：由 App 启动并管理 watch。 */
  /** 只受提示词约束的 agent 由后端检查 acknowledgedPromptOnly；值来自用户在接入向导里的确认。 */
  agentHostStart: (agentName: AgentName, acknowledgedPromptOnly: boolean) =>
    invoke<AgentHostStatus>("agent_host_start", { agentName, acknowledgedPromptOnly }),
  agentHostStop: () => invoke<AgentHostStatus>("agent_host_stop"),
  agentHostStatus: () => invoke<AgentHostStatus>("agent_host_status"),
  // ── 2.0 E2/E3：agent 任务的进度、控制与改动审阅 ──
  agentTasks: (session: string | null) => invoke<{ tasks: AgentTask[] }>("agent_tasks", { session }),
  agentTaskControl: (id: string, action: TaskControl) => invoke<{ ok: boolean }>("agent_task_control", { id, action }),
  agentTaskChanges: (id: string) => invoke<TaskChanges>("agent_task_changes", { id }),
  agentTaskFile: (id: string, root: number, rel: string) =>
    invoke<{ original: TaskFileSide; staged: TaskFileSide }>("agent_task_file", { id, root, rel }),
  /** authorized 是会话授权的目录：原目录不在其中的改动一律不写回。 */
  agentTaskApply: (id: string, decisions: TaskDecision[], authorized: string[]) =>
    invoke<TaskApplyResult>("agent_task_apply", { id, decisions, authorized }),
  agentTaskDiscard: (id: string) => invoke<{ closed: boolean }>("agent_task_discard", { id }),
  dataExport: (dir: string, stamp: string) => invoke<DataExportResult>("data_export", { dir, stamp }),
  dataBackupInspect: (dir: string) => invoke<BackupInfo>("data_backup_inspect", { dir }),
  dataRestore: (dir: string) => invoke<DataRestoreResult>("data_restore", { dir }),
  updateCheck: () => invoke<UpdateCheck>("update_check"),
  updateDownload: (version: string) => invoke<DownloadedUpdate>("update_download", { version }),
  updateInstall: (version: string) => invoke<string>("update_install", { version }),
  takeControlRequest: () =>
    invoke<{ request: { request: ControlRequest; resultPath: string } | null }>("take_control_request"),
  replyControl: (result: ControlSnapshot) => invoke<void>("reply_control", { result }),
  takeAppRequest: () => invoke<{ request: any | null }>("take_app_request"),
  replyApp: (result: any) => invoke<void>("reply_app", { result }),
  writeDebugLog: (message: string) => invoke<void>("write_debug_log", { message }),

  // ── 阅读 AI：请求/取消沿用 Rust agent 通道 ──
  readingAiStatus: () => invoke<ReadingAiStatus>("reading_ai_status"),
  runReadingAi: (task: ReadingAiTask) =>
    invoke<ReadingAiResponse>("run_reading_ai", { task }),
  cancelReadingAi: (requestId: string) =>
    invoke<void>("cancel_reading_ai", { requestId }),

  // ── 模型接入：配置写本地文件，key 只进系统钥匙串 ──
  modelSettingsGet: () => invoke<ModelSettingsView>("model_settings_get"),
  modelSettingsSave: (settings: ModelSettings) =>
    invoke<ModelSettingsView>("model_settings_save", { settings }),
  /** 空字符串表示删除这个配置的 key。 */
  modelKeySet: (profileId: string, key: string) =>
    invoke<ModelSettingsView>("model_key_set", { profileId, key }),
  /** 用户确认配置文件里的新服务地址可信后，把已保存的 key 换绑到这个地址。 */
  modelKeyConfirmHost: (profileId: string) =>
    invoke<ModelSettingsView>("model_key_confirm_host", { profileId }),
  /** 用户主动点击才会调用；会向该配置的服务端发一次最小请求。 */
  modelTest: (profileId: string) => invoke<ModelTestResult>("model_test", { profileId }),
  dataMigrationStatus: () => invoke<DataMigrationStatus>("data_migration_status"),

  // ── 扫描 PDF：本机 macOS Vision OCR（不上传页面） ──
  recognizePdfPage: (imageBase64: string) =>
    invoke<PdfOcrResult>("recognize_pdf_page", { imageBase64 }),

  // ── 本地知识库：目录、提取快照与证据检索 ──
  knowledgePreviewLibrary: (root: string, exclusions: string[] = []) =>
    invoke<LibraryPreview>("knowledge_preview_library", { root, exclusions }),
  knowledgeAddLibrary: (root: string, name: string, exclusions: string[] = []) =>
    invoke<Library>("knowledge_add_library", { root, name, exclusions }),
  knowledgeLibraries: () => invoke<Library[]>("knowledge_libraries"),
  knowledgeDocuments: (libraryId?: string) =>
    invoke<DocumentSummary[]>("knowledge_documents", { libraryId }),
  knowledgeSetLibrary: (id: string, paused: boolean, exclusions?: string[]) =>
    invoke<Library>("knowledge_set_library", { id, paused, exclusions }),
  knowledgeRemoveLibrary: (id: string) => invoke<void>("knowledge_remove_library", { id }),
  knowledgeSyncLibrary: (id: string) => invoke<Library>("knowledge_sync_library", { id }),
  knowledgeEnsureDocument: (path: string) =>
    invoke<DocumentSummary>("knowledge_ensure_document", { path }),
  knowledgeReadDocument: (id: string) => invoke<Document>("knowledge_read_document", { id }),
  knowledgePendingDocuments: () => invoke<DocumentSummary[]>("knowledge_pending_documents"),
  knowledgeUpsertDocument: (input: ExtractionUpsert) =>
    invoke<DocumentSummary>("knowledge_upsert_document", { input }),
  knowledgeFailDocument: (id: string, hash: string, error: string) =>
    invoke<DocumentSummary>("knowledge_fail_document", { id, hash, error }),
  knowledgeSetDocumentSourceKind: (documentId: string, sourceKind: SourceKind) =>
    invoke<DocumentSummary>("knowledge_set_document_source_kind", { documentId, sourceKind }),
  knowledgeScope: (sourcePath: string | null, libraryIds: string[]) =>
    invoke<string>("knowledge_scope", { sourcePath, libraryIds }),
  knowledgeRetrieve: (input: RetrievalRequest) =>
    invoke<RetrievalPacket>("knowledge_retrieve", { input }),
  knowledgeSearchText: (input: { query: string; libraryIds: string[]; maxResults: number }) =>
    invoke<{ query: string; status: "ready" | "noIndex" | "stale"; results: Evidence[]; indexedDocuments: number;
      staleDocuments: Array<{ path: string; expectedHash: string; actualHash: string | null }> }>("knowledge_search_text", { input }),
  knowledgeCheck: (task: CheckTask) =>
    invoke<CheckResponse>("knowledge_check", { task }),
  previewKnowledgeCheck: (task: CheckTask) =>
    invoke<CheckAssemblyPreview>("preview_knowledge_check", { task }),

  // ── 全库问答：先本机检索，用户确认证据后才发送 ──
  /** 只检查配置与 key，不发请求；不可用时界面退化为只列证据。 */
  libraryQaStatus: () => invoke<ReadingAiStatus>("library_qa_status"),
  /** 只在本机检索，不联网。 */
  libraryQaRetrieve: (requestId: string, input: QuestionRetrievalRequest) =>
    invoke<LibraryQaPacket>("library_qa_retrieve", { requestId, input }),
  /** 只发送用户勾选的证据；取消沿用 cancelReadingAi。 */
  libraryQaAsk: (task: LibraryAskTask) =>
    invoke<LibraryAnswer>("library_qa_ask", { task }),

  // ── 单文档对话：检索范围只有当前文档；状态沿用 readingAiStatus ──
  /** 只在本机检索当前文档，不联网。调用前必须先等文档提取完成。 */
  docChatRetrieve: (requestId: string, input: DocumentQuestionRequest) =>
    invoke<LibraryQaPacket>("doc_chat_retrieve", { requestId, input }),
  /** 发送确认过的片段或选区；取消沿用 cancelReadingAi。 */
  docChatAsk: (task: DocChatTask) =>
    invoke<LibraryAnswer>("doc_chat_ask", { task }),

  // ── 工作室：先本机准备材料并展示范围与用量，用户确认后才发送 ──
  /** 只在本机抽样，不联网。文档范围调用前必须先等每篇提取完成。 */
  studioPrepare: (requestId: string, input: StudioPrepareRequest) =>
    invoke<StudioPacket>("studio_prepare", { requestId, input }),
  /** 只发送第一步缓存的材料；取消沿用 cancelReadingAi。 */
  studioGenerate: (requestId: string) =>
    invoke<StudioResult>("studio_generate", { task: { requestId } }),

  /** 文档导图：章节骨架与每条摘录所在的章节。只读本机索引；调用前必须先等这篇文档提取完成。 */
  knowledgeOutline: (input: OutlineRequest) =>
    invoke<DocumentOutline>("knowledge_outline", { input }),

  // ── 翻译：先查本机缓存，用户确认后才把没有缓存的段落发给「翻译」模型 ──
  translationStatus: () => invoke<ReadingAiStatus>("translation_status"),
  /** 只读本机缓存，不联网。 */
  translationCached: (target: TranslationTarget, segments: TranslationSegment[]) =>
    invoke<CachedTranslations>("translation_cached", { target, segments }),
  /** 取消沿用 cancelReadingAi。 */
  translateSegments: (task: TranslateTask) =>
    invoke<TranslateResponse>("translate_segments", { task }),
  /** 划词翻译与查词；取消沿用 cancelReadingAi。 */
  lookupText: (task: LookupTask) => invoke<LookupResponse>("lookup_text", { task }),
  translationCacheClear: () => invoke<number>("translation_cache_clear"),
};
