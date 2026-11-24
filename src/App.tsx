/** OneOmi 主应用。 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { confirm, open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { isTauri } from "@tauri-apps/api/core";
import { api, formatSize, store } from "./lib/api";
import { basename, dirname, isAbsolute, stripVerbatimPrefix } from "./lib/paths";
import { shortcutLabel } from "./lib/platform";
import { migrationNotice } from "./lib/modelSettings";
import type { DirEntry, FileProbe, SidebarFolder, SidebarState, TagsState, ViewerKind } from "./lib/types";
import { Sidebar, FolderGrid, attachFolder } from "./components/Sidebar";
import { flushReadingProgress, isPdfPath, restoreWorkspaceReading, useReadingProgress } from "./lib/readingProgress";
import { createWorkspaceSessionStore, type WorkspaceTab } from "./lib/workspaceSession";
import { ChatPanel } from "./components/ChatPanel";
import { VersionPanel } from "./components/VersionPanel";
import TextEditor from "./components/TextEditor";
import type { TextEditorHandle } from "./components/TextEditor";
import { ThoughtCards } from "./components/ThoughtCards";
import { AppNav, viewDirection, type AppView } from "./components/AppNav";
import { ReviewSession } from "./components/ReviewSession";
import { MindmapView } from "./components/MindmapView";
import { HomeDashboard } from "./components/HomeDashboard";
import { useReviewSummary } from "./lib/useReviewSummary";
import { ReaderNotes } from "./components/ReaderNotes";
import { ReadingAssistant } from "./components/ReadingAssistant";
import { KnowledgeCheckPanel } from "./components/KnowledgeCheckPanel";
import { LibraryQaPanel } from "./components/LibraryQaPanel";
import { StudioPanel } from "./components/StudioPanel";
import { DocChatPanel } from "./components/DocChatPanel";
import { isDocChatLaunch } from "./lib/docChat";
import { KnowledgeManager } from "./components/KnowledgeManager";
import { Onboarding } from "./components/Onboarding";
import { PageNavigation } from "./components/PageNavigation";
import { SPLIT_KINDS, SplitPane, splitSyncAvailable, type SplitFile } from "./components/SplitPane";
import { linkScrolling } from "./lib/splitScroll";
import { CommandPalette } from "./components/CommandPalette";
import { AgentSetupWizard } from "./components/AgentSetupWizard";
import { ModelSettingsPanel } from "./components/ModelSettingsPanel";
import { DataBackupPanel } from "./components/DataBackupPanel";
import { UpdatePanel } from "./components/UpdatePanel";
import { loadPracticeSignals } from "./lib/practiceSignals";
import { ReadingPresetsPanel } from "./components/ReadingPresetsPanel";
import { ShortcutsDialog } from "./components/ShortcutsDialog";
import { AiActionsMenu } from "./components/AiActionsMenu";
import { sourceFromAnnotation } from "./lib/readingAi";
import type { ReadingAiLaunch, ReadingSource, ReadingSourceOpenOptions } from "./lib/readingAiTypes";
import type { Annotation } from "./lib/annotations";
import { Home, Icon, PathBreadcrumb, ResizeHandle, Settings, workspaceStyle } from "./components/Workspace";
import type { Theme } from "./components/Workspace";
import { ReaderSettingsPanel } from "./components/ReaderSettingsPanel";
import { fontById, profileFor, useReaderPreferences, useReaderSettings } from "./lib/readerSettings";
import { setBilingualPreferences } from "./lib/bilingual";
import { MODE_LABELS } from "./lib/translationTypes";
import { BilingualPanel } from "./components/BilingualPanel";
import { immersiveLabel, useReadingPosition } from "./lib/readingPosition";

/** 沉浸模式下，鼠标离窗口上下边缘不超过这个距离时显示位置浮条。 */
const IMMERSIVE_EDGE_PX = 56;
import { useAgentChannel } from "./lib/agentChannel";
import type { UiControl } from "./lib/agentChannel";
import { PdfViewer } from "./viewers/PdfViewer";
import { OfficeViewer } from "./viewers/OfficeViewer";
import { EpubViewer } from "./viewers/EpubViewer";
import { PagedTableViewer } from "./viewers/PagedTableViewer";
import { LargeTextViewer } from "./viewers/LargeTextViewer";
import { DocViewer } from "./viewers/DocViewer";
import { ImageViewer, HeicViewer, MediaViewer } from "./viewers/ImageViewer";
import { RawViewer } from "./viewers/RawViewer";
import { CodeViewer } from "./viewers/CodeViewer";
import { ModelViewer } from "./viewers/ModelViewer";
import { CadViewer } from "./viewers/CadViewer";
import { installAgentHost } from "./lib/agentHost";
import { autoConnectAgent } from "./lib/agentConnection";
import { LeaveGuard } from "./lib/leaveGuard";
import type { LeaveDecision } from "./lib/leaveGuard";
import { knowledgeStart, knowledgeStop } from "./lib/knowledgeService";
import { queueChatAttachment, type ChatAttachment } from "./lib/chatAttachments";
import { DocumentOutline, PaneEmpty, RightPane } from "./components/WorkspacePanes";
import { DocInfoPanel } from "./components/DocInfoPanel";
import { useEmbeddedPdfMeta } from "./lib/pdfEmbeddedMeta";
import { RIGHT_WIDTH, clampWidth, isLeftPaneTab, isRightPaneTab, rightPaneFromLayout, type LeftPaneTab, type RightPaneTab } from "./lib/workspaceLayout";
import {
  ArchiveViewer, XmindViewer, PsdViewer, BinaryViewer, UnsupportedByPath,
} from "./viewers/MiscViewers";

const EMPTY_SIDEBAR: SidebarState = { folders: [], recent: [], pinned: [], sorts: {} };
const EMPTY_TAGS: TagsState = { version: 1, tags: [], files: {} };

function readPreference(key: string, fallback: string): string {
  try { return localStorage.getItem(`oneomi.${key}`) ?? fallback; } catch { return fallback; }
}

function writePreference(key: string, value: string) {
  try { localStorage.setItem(`oneomi.${key}`, value); } catch { /* 受限存储不影响阅读。 */ }
}

function readTheme(): Theme {
  const value = readPreference("theme", "system");
  return value === "light" || value === "dark" ? value : "system";
}

export default function App() {
  const [sidebar, setSidebar] = useState<SidebarState>(EMPTY_SIDEBAR);
  const [tags, setTags] = useState<TagsState>(EMPTY_TAGS);

  const [probe, setProbe] = useState<FileProbe | null>(null);
  const [page, setPage] = useState(1);
  const [pageCount, setPageCount] = useState(0);
  const [contextCommitTick, setContextCommitTick] = useState(0);
  const contextCommitResolversRef = useRef<Array<() => void>>([]);
  useLayoutEffect(() => {
    const resolvers = contextCommitResolversRef.current.splice(0);
    resolvers.forEach((resolve) => resolve());
  }, [contextCommitTick]);
  const waitForContextCommit = useCallback(() => new Promise<void>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      resolve();
    };
    contextCommitResolversRef.current.push(finish);
    // Keep a broken/closing WebView from leaving the control channel waiting
    // forever if React cannot commit another render.
    timer = setTimeout(finish, 100);
    setContextCommitTick((value) => value + 1);
  }), []);
  const currentPageRef = useRef(page);
  const currentPageCountRef = useRef(pageCount);
  currentPageRef.current = page;
  currentPageCountRef.current = pageCount;
  const [loading, setLoading] = useState(false);
  const [loadingStage, setLoadingStage] = useState("正在打开…");
  const [viewerErr, setViewerErr] = useState<string | null>(null);
  const [failedPath, setFailedPath] = useState<string | null>(null);

  const [dir, setDir] = useState<{ path: string; entries: DirEntry[]; folderId?: string } | null>(null);
  const [showSidebar, setShowSidebar] = useState(true);
  const [sidebarWidth, setSidebarWidth] = useState(() => Math.max(180, Math.min(380, Number(readPreference("sidebarWidth", "230")) || 230)));
  // 三栏布局（2.0 H5）：左栏在资料与目录之间切换，右栏在笔记、对话、工作室之间切换。
  const [leftTab, setLeftTab] = useState<LeftPaneTab>(() => { const value = readPreference("leftPaneTab", "files"); return isLeftPaneTab(value) ? value : "files"; });
  const [rightOpen, setRightOpen] = useState(false);
  const [rightTab, setRightTab] = useState<RightPaneTab>(() => { const value = readPreference("rightPaneTab", "notes"); return isRightPaneTab(value) ? value : "notes"; });
  // 右栏宽度沿用原阅读 AI 面板的偏好键，升级后宽度不变。
  const [rightWidth, setRightWidth] = useState(() => clampWidth(Number(readPreference("readingAiWidth", "440")) || RIGHT_WIDTH.fallback, RIGHT_WIDTH));
  /** 「对话」标签里有文档对话时，在它与 Agent 对话之间切换。 */
  const [chatTarget, setChatTarget] = useState<"agent" | "doc">("agent");
  const showChat = rightOpen && rightTab === "chat";
  const showReaderNotes = rightOpen && rightTab === "notes";
  // 文档笔记第一次显示后才挂载，之后切标签、收起右栏都不卸载：未保存的想法留在原处。
  const [notesActivated, setNotesActivated] = useState(false);
  useEffect(() => { if (showReaderNotes) setNotesActivated(true); }, [showReaderNotes]);
  const showRight = useCallback((tab: RightPaneTab) => { setRightTab(tab); setRightOpen(true); }, []);
  const rightStateRef = useRef({ open: rightOpen, tab: rightTab });
  rightStateRef.current = { open: rightOpen, tab: rightTab };
  const viewerStageRef = useRef<HTMLDivElement>(null);
  const [theme, setTheme] = useState<Theme>(readTheme);
  const [showSettings, setShowSettings] = useState(false);
  const [showCards, setShowCards] = useState(false);
  const [showReview, setShowReview] = useState(false);
  /** 文档导图（2.0 B3）打开的文档。 */
  const [mindmapPath, setMindmapPath] = useState<string | null>(null);
  const reviewSummary = useReviewSummary();
  const [notesQuery, setNotesQuery] = useState("");
  const [notesFileFilter, setNotesFileFilter] = useState("all");
  const [showKnowledge, setShowKnowledge] = useState(false);
  const [showCommandPalette, setShowCommandPalette] = useState(false);
  const [showAgentSetup, setShowAgentSetup] = useState(false);
  const [showModelSettings, setShowModelSettings] = useState(false);
  const [showDataBackup, setShowDataBackup] = useState(false);
  const [showUpdate, setShowUpdate] = useState(false);
  const [showPresets, setShowPresets] = useState(false);
  const [showShortcuts, setShowShortcuts] = useState(false);
  const [aiMenuOpen, setAiMenuOpen] = useState(false);
  const [focusMode, setFocusMode] = useState(false);
  const [chatRequest, setChatRequest] = useState<{ id: string; nonce: number } | null>(null);
  const [readingAi, setReadingAi] = useState<{ key: number; launch: ReadingAiLaunch } | null>(null);
  // 全库问答与阅读 AI 共用右栏「工作室」，二者互斥；值是面板的 key。
  const [libraryQaKey, setLibraryQaKey] = useState<number | null>(null);
  // 工作室（2.0 C1–C4）的摘要、测验与闪卡也在右栏「工作室」，与上面两者互斥。
  const [studio, setStudio] = useState<{ key: number; artifactId?: string } | null>(null);
  /**
   * 右栏「工作室」里是否开着一个面板（阅读 AI、全库问答、工作室三者之一）。
   * 🔴 三个面板都把忙碌状态报给 guard 的 readingAi；以前这里只看阅读 AI，
   *    全库问答或生成摘要运行中点「问这段」，面板被直接卸载、请求被取消，没有任何提示。
   */
  const readingAiOpenRef = useRef(false);
  readingAiOpenRef.current = readingAi !== null || libraryQaKey !== null || studio !== null;
  const docChatOpen = readingAi !== null && isDocChatLaunch(readingAi.launch);
  const studioBusy = (readingAi !== null && !docChatOpen) || libraryQaKey !== null || studio !== null;
  const [focusSource, setFocusSource] = useState<ReadingSource>();
  const [focusExpectedHash, setFocusExpectedHash] = useState<string>();
  const showCardsRef = useRef(false);
  showCardsRef.current = showCards || showReview;
  /**
   * 标题栏四个标签对应的整页。知识库、我的笔记、复习盖住文件页显示；
   * 文件页不卸载，切回来时滚动位置、选区和草稿都还在。
   */
  const view: AppView = showKnowledge ? "knowledge" : showCards ? "notes" : showReview ? "review" : "files";
  const [viewShown, setViewShown] = useState<{ view: AppView; dir: "forward" | "back" }>({ view, dir: "forward" });
  if (viewShown.view !== view) setViewShown({ view, dir: viewDirection(viewShown.view, view) });
  const viewRef = useRef(view);
  viewRef.current = view;
  /** 笔记页登记的离开检查：保存中不让走，有草稿先确认。没开笔记页时为 null。 */
  const notesLeaveRef = useRef<(() => Promise<boolean>) | null>(null);
  const leaveNotes = useCallback(async () => (notesLeaveRef.current ? notesLeaveRef.current() : true), []);
  /** 从别的页面回到文件页时，文件页淡入一次。 */
  const [filesEnter, setFilesEnter] = useState(false);
  const previousViewRef = useRef(view);
  useEffect(() => {
    const previous = previousViewRef.current;
    previousViewRef.current = view;
    if (view !== "files" || previous === "files") return;
    setFilesEnter(true);
    const timer = window.setTimeout(() => setFilesEnter(false), 320);
    return () => window.clearTimeout(timer);
  }, [view]);
  const closedTabsRef = useRef<FileProbe[]>([]);
  const [focusAnnotationId, setFocusAnnotationId] = useState<string>();
  const [editor, setEditor] = useState<{ path: string | null; key: number } | null>(null);
  const [editorDirty, setEditorDirty] = useState(false);
  const guardRef = useRef<LeaveGuard>();
  if (!guardRef.current) guardRef.current = new LeaveGuard();
  const guard = guardRef.current;
  const [dropActive, setDropActive] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [tabs, setTabs] = useState<FileProbe[]>([]);
  /** 本次打开是否来自「继续阅读」。只有它为 true 时 viewer 才回跳位置。 */
  const [resumePath, setResumePath] = useState<string | null>(null);
  const openQueue = useRef<Promise<unknown>>(Promise.resolve());
  // loadPath 在 openQueue 里排队执行，读的是当时的 records；用 ref 拿最新值，
  // 免得为了几条进度记录把 loadPath 重新绑成随滚动变化的回调
  const readingProgress = useReadingProgress();
  const progressRef = useRef(readingProgress.records);
  progressRef.current = readingProgress.records;
  const navigationRevision = useRef(0);
  const openPathsRef = useRef<(paths: string[]) => Promise<void>>(async () => {});
  const newDocRef = useRef<() => void>(() => {});
  const editorHandleRef = useRef<TextEditorHandle | null>(null);
  const [agentOnline, setAgentOnline] = useState(false);
  /** 心跳里的 agent 名（watch 用 --agent 的值），用来显示它的权限约束方式（2.0 E5）。 */
  const [agentName, setAgentName] = useState<string | null>(null);
  const [tagFor, setTagFor] = useState<string | null>(null);
  const [verFor, setVerFor] = useState<string | null>(null);
  /** 阅读偏好由 App 持有：工具栏上的「Aa」外观入口与正文渲染共用同一份状态。
   *  排版按文档类型分别记忆（2.0 H3）。 */
  const readerProfile = profileFor(probe?.kind, probe?.path);
  const reader = useReaderSettings(readerProfile);
  const [readerPanelOpen, setReaderPanelOpen] = useState(false);
  /** 2.0 D1、D2：双语对照面板。和外观面板互斥，同一处只浮一个。 */
  const [bilingualPanelOpen, setBilingualPanelOpen] = useState(false);
  /** 2.0 G1：分屏对照。右边是只读的副视图；换左边的文件时保留，方便来回对照。 */
  const [split, setSplit] = useState<SplitFile | null>(null);
  const [splitSync, setSplitSync] = useState(false);
  const splitBodyRef = useRef<HTMLDivElement>(null);
  const readerPreferences = useReaderPreferences();
  useEffect(() => { setBilingualPreferences(readerPreferences.preferences.bilingual); }, [readerPreferences.preferences.bilingual]);
  const [fullscreen, setFullscreen] = useState(false);
  const [fullscreenHint, setFullscreenHint] = useState(false);
  const immersivePosition = useReadingPosition(fullscreen ? probe?.path ?? null : null);
  const workspaceStoreRef = useRef<ReturnType<typeof createWorkspaceSessionStore>>();
  if (!workspaceStoreRef.current) workspaceStoreRef.current = createWorkspaceSessionStore(api, 500, error => setNotice(`保存工作现场失败：${error}`));
  const workspaceStore = workspaceStoreRef.current;
  const [workspaceReady, setWorkspaceReady] = useState(false);
  const workspaceTabState = useRef(new Map<string, WorkspaceTab>());
  const workspaceRestore = useRef<Promise<Awaited<ReturnType<typeof workspaceStore.load>>> | null>(null);
  const workspaceRestored = useRef(false);
  const persistWorkspaceRef = useRef<() => Promise<void>>(async () => {});
  const closingRef = useRef(false);

  const viewer3dRef = useRef<any>(null);
  // 菜单事件监听在 mount 时注册一次，用 ref 转发避免闭包拿到旧 state
  const pickFileRef = useRef<(() => void) | null>(null);
  const closeDocRef = useRef<(() => void) | null>(null);
  const convertRef = useRef<(() => void) | null>(null);
  const zoomFitRef = useRef<(() => void) | null>(null);
  const zoomByRef = useRef<((z: number) => void) | null>(null);
  const shotRef = useRef<(() => void) | null>(null);
  const rotateRef = useRef<(() => void) | null>(null);
  const quitRef = useRef<() => void>(() => {});
  const pageSetterRef = useRef<(p: number) => Promise<boolean>>(async () => false);
  const zoomRegRef = useRef<Map<string, (z: number) => void>>(new Map());
  const zoomReg = zoomRegRef;

  const { onDirtyChange, onSavingChange, onAnnotationDraftChange, onAnnotationSavingChange, onCardDraftChange, onCardBusyChange, onReadingDraftChange, onReadingBusyChange, onReaderNoteDraftChange, onReaderNoteBusyChange, onSplitAnnotationDraftChange, onSplitAnnotationSavingChange } = useMemo(() => ({
    onDirtyChange: (dirty: boolean) => { guard.report("editor", { dirty }); setEditorDirty(dirty); },
    onSavingChange: (busy: boolean) => guard.report("editor", { busy }),
    onAnnotationDraftChange: (dirty: boolean) => guard.report("annotations", { dirty }),
    onAnnotationSavingChange: (busy: boolean) => guard.report("annotations", { busy }),
    onCardDraftChange: (dirty: boolean) => guard.report("cards", { dirty }),
    onCardBusyChange: (busy: boolean) => guard.report("cards", { busy }),
    onReadingDraftChange: (dirty: boolean) => guard.report("readingAi", { dirty }),
    onReadingBusyChange: (busy: boolean) => guard.report("readingAi", { busy }),
    onReaderNoteDraftChange: (dirty: boolean) => guard.report("readerNotes", { dirty }),
    onReaderNoteBusyChange: (busy: boolean) => guard.report("readerNotes", { busy }),
    onSplitAnnotationDraftChange: (dirty: boolean) => guard.report("splitAnnotations", { dirty }),
    onSplitAnnotationSavingChange: (busy: boolean) => guard.report("splitAnnotations", { busy }),
  }), [guard]);
  /** 把 guard 的决定显示出来：notice 或确认框。 */
  const resolveLeave = useCallback(async (decision: LeaveDecision): Promise<boolean> => {
    if (decision.kind === "allow") return true;
    if (decision.kind === "blocked") { setNotice(decision.notice); return false; }
    return confirm(decision.message, {
      title: decision.title,
      ...(decision.dialogKind ? { kind: decision.dialogKind } : {}),
      okLabel: decision.okLabel,
      cancelLabel: decision.cancelLabel,
    });
  }, []);
  const canNavigate = useCallback(
    (includeCards = false) => resolveLeave(guard.evaluate(includeCards ? "app" : "file")),
    [guard, resolveLeave],
  );
  const quitApplication = useCallback(async () => {
    if (!await canNavigate(true)) return;
    try { await persistWorkspaceRef.current(); }
    catch (error) { setNotice(`保存工作现场失败：${String(error)}。请重试后退出。`); return; }
    guard.discardDrafts();
    closingRef.current = true;
    try { await getCurrentWindow().close(); }
    catch (error) { closingRef.current = false; setNotice(`关闭窗口失败：${String(error)}`); }
  }, [canNavigate, guard]);

  const requestPage = useCallback(async (requested: number): Promise<boolean> => {
    if (!Number.isFinite(requested)) return false;
    const next = Math.max(1, Math.min(Math.floor(requested), currentPageCountRef.current || Math.floor(requested)));
    if (next === currentPageRef.current) return true;
    if (!await canNavigate()) return false;
    setFocusSource(undefined);
    setFocusExpectedHash(undefined);
    setFocusAnnotationId(undefined);
    setPage(next);
    return true;
  }, [canNavigate]);
  pageSetterRef.current = requestPage;

  /**
   * 连续滚动导致的页码同步。
   * 🔴 不能走 requestPage：那条路带「离开当前内容？」确认，而滚动并没有
   *    离开当前内容 —— PdfViewer 在连续模式下也明确不清草稿。
   *    走错通道的后果是：用户往下滚一页，被问一次"要离开吗"。
   */
  const syncVisiblePage = useCallback((next: number) => {
    if (!Number.isFinite(next)) return;
    const clamped = Math.max(1, Math.min(Math.floor(next), currentPageCountRef.current || Math.floor(next)));
    if (clamped === currentPageRef.current) return;
    currentPageRef.current = clamped;
    setPage(clamped);
  }, []);

  /**
   * 回到文件页：右栏只在文件页显示，打开右栏面板的入口都必须先回到这里。
   * 🔴 整页视图由三个布尔值推出（见 `view`），以前各入口各清各的：
   *    `openLibraryQa` 不清 showReview，在复习页点「全库问答」时面板开在被隐藏的右栏里。
   */
  const showFilesPage = useCallback(() => {
    setShowCards(false);
    setShowKnowledge(false);
    setShowReview(false);
  }, []);

  const dismissReadingAi = useCallback(async () => {
    if (!readingAiOpenRef.current) return true;
    if (!await resolveLeave(guard.evaluateReadingAiDismiss())) return false;
    guard.report("readingAi", { dirty: false });
    return true;
  }, [guard, resolveLeave]);

  const launchReadingAi = useCallback((launch: ReadingAiLaunch) => {
    void (async () => {
      if (!await leaveNotes()) return;
      if (!await dismissReadingAi()) return;
      showFilesPage();
      setAiMenuOpen(false);
      setLibraryQaKey(null);
      if (!isDocChatLaunch(launch)) setStudio(null);
      setReadingAi({ key: Date.now(), launch });
      if (isDocChatLaunch(launch)) {
        setChatTarget("doc");
        showRight("chat");
      } else {
        showRight("studio");
      }
    })();
  }, [leaveNotes, dismissReadingAi, showRight, showFilesPage]);

  const openLibraryQa = useCallback(() => {
    void (async () => {
      if (!await leaveNotes()) return;
      if (!await dismissReadingAi()) return;
      showFilesPage();
      setAiMenuOpen(false);
      setReadingAi(null);
      setStudio(null);
      setLibraryQaKey(Date.now());
      showRight("studio");
    })();
  }, [leaveNotes, dismissReadingAi, showRight, showFilesPage]);

  /** 工作室：生成摘要、测验与闪卡；给了产物 id 时直接打开那份产物。 */
  const openStudio = useCallback((artifactId?: string) => {
    void (async () => {
      if (!await leaveNotes()) return;
      if (!await dismissReadingAi()) return;
      showFilesPage();
      setAiMenuOpen(false);
      setReadingAi(null);
      setLibraryQaKey(null);
      setStudio({ key: Date.now(), ...(artifactId ? { artifactId } : {}) });
      showRight("studio");
    })();
  }, [leaveNotes, dismissReadingAi, showRight, showFilesPage]);

  const openKnowledge = useCallback(() => {
    void (async () => {
      if (!await leaveNotes()) return;
      if (!await dismissReadingAi()) return;
      setShowCards(false);
      setShowReview(false);
      setAiMenuOpen(false);
      setReadingAi(null);
      setLibraryQaKey(null);
      setShowKnowledge(true);
    })();
  }, [dismissReadingAi, leaveNotes]);

  const openCards = useCallback((query = "", fileFilter = "all") => {
    void (async () => {
      if (!await dismissReadingAi()) return;
      setReadingAi(null);
      setLibraryQaKey(null);
      setAiMenuOpen(false);
      setShowKnowledge(false);
      setShowReview(false);
      setNotesQuery(query);
      setNotesFileFilter(fileFilter);
      setShowCards(true);
    })();
  }, [dismissReadingAi]);

  const openReview = useCallback(() => {
    void (async () => {
      if (!await leaveNotes()) return;
      setShowCards(false);
      setShowKnowledge(false);
      setShowCommandPalette(false);
      setShowReview(true);
    })();
  }, [leaveNotes]);

  /** 回到文件页：只收起整页，不关文档。 */
  const showFiles = useCallback(async () => {
    if (!await leaveNotes()) return false;
    setShowCards(false);
    setShowKnowledge(false);
    setShowReview(false);
    return true;
  }, [leaveNotes]);

  const openChat = useCallback((sessionId?: string, attachment?: ChatAttachment) => {
    // Agent 对话在右栏「对话」标签里，与工作室的阅读 AI 并存，切过去不关掉它们。
    setAiMenuOpen(false);
    setShowCards(false);
    setShowKnowledge(false);
    if (sessionId) setChatRequest({ id: sessionId, nonce: Date.now() });
    if (attachment) queueChatAttachment(attachment);
    setChatTarget("agent");
    showRight("chat");
  }, [showRight]);
  /** 笔记、卡片、搜索结果交给 Agent 对话作为附件（2.0 E7）。 */
  const attachToChat = useCallback((attachment: ChatAttachment | null) => {
    if (attachment) openChat(undefined, attachment);
  }, [openChat]);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    writePreference("theme", theme);
    if (isTauri()) void api.setTheme(theme === "system" ? null : theme === "dark").catch(e => setNotice(String(e)));
  }, [theme]);
  useEffect(() => {
    knowledgeStart();
    return () => knowledgeStop();
  }, []);
  useEffect(() => { writePreference("sidebarWidth", String(sidebarWidth)); }, [sidebarWidth]);
  useEffect(() => { writePreference("readingAiWidth", String(rightWidth)); }, [rightWidth]);
  useEffect(() => { writePreference("leftPaneTab", leftTab); }, [leftTab]);
  useEffect(() => { writePreference("rightPaneTab", rightTab); }, [rightTab]);

  // 原生菜单在 Rust setup 阶段安装；这里仅更新文档相关的启用状态和标题。
  useEffect(() => {
    if (!isTauri()) return;
    void api.updateMenu(!!probe || !!editor, probe?.name ?? (editor ? "未命名.md" : undefined)).catch(e => setNotice(String(e)));
  }, [probe, editor]);

  useEffect(() => {
    if (!isTauri()) return;
    let dead = false;
    const disposers: (() => void)[] = [];
    const register = (dispose: () => void) => { if (dead) dispose(); else disposers.push(dispose); };
    void getCurrentWindow().onDragDropEvent(event => {
      setDropActive(event.payload.type === "enter" || event.payload.type === "over");
      if (event.payload.type === "drop") void openPathsRef.current(event.payload.paths);
    }).then(register).catch(e => setNotice(String(e)));
    void getCurrentWindow().onCloseRequested(async event => {
      if (closingRef.current) return;
      event.preventDefault();
      await quitApplication();
    }).then(register).catch(e => setNotice(String(e)));
    return () => { dead = true; disposers.forEach(dispose => dispose()); };
  }, [guard, quitApplication]);

  /* ── 全屏 ── */

  // 全屏是"只剩内容"的模式：进去之前先收起阅读设置浮层，
  // 否则会留下一个看不见也点不到的展开状态，退出全屏后又冒出来。
  // 进入全屏时同时收起右栏；之后再点「问这段」之类的入口，右栏照常展开。
  const fullscreenRef = useRef(false);
  fullscreenRef.current = fullscreen;
  const toggleFullscreen = useCallback(() => {
    setReaderPanelOpen(false);
    setBilingualPanelOpen(false);
    if (!fullscreenRef.current) setRightOpen(false);
    setFullscreen(value => !value);
  }, []);

  const focusModeRef = useRef(false);
  focusModeRef.current = focusMode;
  const toggleFocusMode = useCallback(() => {
    // 不在 setState 的 updater 里做副作用：StrictMode 会重复调用 updater，
    // 让「收起面板」这类动作执行两次，也容易踩到渲染期 setState 的限制。
    const next = !focusModeRef.current;
    focusModeRef.current = next;
    setFocusMode(next);
    if (next) {
      setRightOpen(false);
      setAiMenuOpen(false);
      setShowSidebar(false);
    } else {
      setShowSidebar(true);
    }
  }, []);

  // 🔴 ESC 的归属必须先分清：全屏时页面上的弹窗（标签、版本历史、灯箱、
  //    全文检查面板）各自都已经监听 ESC，一次按键应该先关掉最上层的那个，
  //    而不是顺手把全屏也一起退了。只有场上没有可见弹层时才退出全屏。
  //    用 getClientRects 判可见而不是"在不在 DOM 里"——全屏下 ChatPanel
  //    这些组件还在 DOM 中，只是被隐藏了，不该被当成"有弹层"。
  useEffect(() => {
    if (!fullscreen) return;
    const key = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing) return;
      const hasOpenLayer = Array.from(
        document.querySelectorAll<HTMLElement>(".modal-mask, [role='dialog']"),
      ).some(el => el.getClientRects().length > 0);
      if (hasOpenLayer) return;
      setFullscreen(false);
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [fullscreen]);

  // 2.0 H6 沉浸模式：界面全部收起。鼠标移到窗口上下边缘时显示位置浮条（页码、进度、退出），
  // 离开边缘 0.6 秒后收起。刚进入时先显示 2.5 秒，告诉用户怎么退出。
  useEffect(() => {
    if (!fullscreen) { setFullscreenHint(false); return; }
    let timer: ReturnType<typeof setTimeout> | null = null;
    let deadline = 0;
    // 只会提前、不会推迟收起时间：鼠标在正文上一直动，浮条也会按时收起。
    const hideLater = (delay: number) => {
      const at = Date.now() + delay;
      if (timer && deadline <= at) return;
      if (timer) clearTimeout(timer);
      deadline = at;
      timer = setTimeout(() => { timer = null; setFullscreenHint(false); }, delay);
    };
    const move = (event: MouseEvent) => {
      const nearEdge = event.clientY <= IMMERSIVE_EDGE_PX || event.clientY >= window.innerHeight - IMMERSIVE_EDGE_PX;
      if (nearEdge) {
        if (timer) clearTimeout(timer);
        timer = null;
        setFullscreenHint(true);
      } else {
        hideLater(600);
      }
    };
    window.addEventListener("mousemove", move);
    setFullscreenHint(true);
    hideLater(2500);
    return () => {
      window.removeEventListener("mousemove", move);
      if (timer) clearTimeout(timer);
    };
  }, [fullscreen]);

  /** 阅读设置面板：点外面或按 Esc 收起，和标题栏那个设置弹层是同一套手感。 */
  useEffect(() => {
    if (!readerPanelOpen && !bilingualPanelOpen) return;
    const key = (event: KeyboardEvent) => { if (event.key === "Escape") { setReaderPanelOpen(false); setBilingualPanelOpen(false); } };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [bilingualPanelOpen, readerPanelOpen]);

  // 换文件就收起阅读设置：面板里的字号属于「当前这篇」，留着会误导。
  useEffect(() => { setReaderPanelOpen(false); setBilingualPanelOpen(false); }, [probe?.path, dir?.path]);

  /** 应用一份新的侧栏状态：分组改名后，正在打开的分组网格标题要跟着变。 */
  const applySidebar = useCallback((next: SidebarState) => {
    setSidebar(next);
    setDir(current => {
      if (!current?.folderId) return current;
      const folder = next.folders.find(item => item.id === current.folderId);
      return folder ? { ...current, path: folder.name } : null;
    });
  }, []);

  /* ── 加载持久化状态 ── */
  const reloadStore = useCallback(async () => {
    const [s, t] = await Promise.all([store.readSidebar(), store.readTags()]);
    applySidebar(s);
    setTags(t);
  }, [applySidebar]);

  useEffect(() => { if (isTauri()) void reloadStore().catch(e => setNotice(`读取工作台失败：${String(e)}`)); }, [reloadStore]);

  /* `oneomi folder` / `oneomi pin`（用户或 agent 在终端里跑）直接改 sidebar.json。
     以前界面只在启动时读一次，CLI 改完要重启才看得到。窗口可见时每 5 秒、
     以及切回窗口时比一次文件指纹，变了才重读。 */
  const sidebarFingerprintRef = useRef<string | null>(null);
  useEffect(() => {
    if (!isTauri()) return;
    let dead = false;
    const check = async () => {
      if (document.visibilityState === "hidden") return;
      try {
        const snapshot = await store.readSidebarSnapshot();
        if (dead) return;
        const previous = sidebarFingerprintRef.current;
        sidebarFingerprintRef.current = snapshot.fingerprint;
        if (previous !== null && previous !== snapshot.fingerprint) applySidebar(snapshot.value);
      } catch { /* 读不出来时由正常的读写路径报错，这里不重复提示 */ }
    };
    void check();
    const timer = setInterval(() => void check(), 5_000);
    const onVisible = () => void check();
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", onVisible);
    return () => {
      dead = true;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onVisible);
    };
  }, [applySidebar]);

  /* 启动迁移失败或数据来自更新版本时，必须让用户看到。 */
  useEffect(() => {
    if (!isTauri()) return;
    void api.dataMigrationStatus().then(status => {
      const text = migrationNotice(status);
      if (text) setNotice(text);
    }).catch(e => setNotice(`读取数据迁移状态失败：${String(e)}`));
  }, []);

  /* ── 原生菜单事件 ── */
  useEffect(() => {
    if (!isTauri()) return;
    let un: (() => void) | null = null;
    let dead = false;
    (async () => {
      const dispose = await listen<{ action: string }>("menu://action", (e) => {
        const a = e.payload.action;
        if (a !== "app.quit" && showCardsRef.current) return;
        switch (a) {
          case "file.open": void pickFileRef.current?.(); break;
          case "file.close": void closeDocRef.current?.(); break;
          case "file.reveal": if (probe) void api.revealInFinder(probe.path).catch(() => {}); break;
          case "file.saveas": void convertRef.current?.(); break;
          case "nav.prev": pageSetterRef.current(currentPageRef.current - 1); break;
          case "nav.next": pageSetterRef.current(currentPageRef.current + 1); break;
          case "view.fit": zoomFitRef.current?.(); break;
          case "view.zoomin": zoomByRef.current?.(1.25); break;
          case "view.zoomout": zoomByRef.current?.(1 / 1.25); break;
          case "agent.toggle":
            if (rightStateRef.current.open && rightStateRef.current.tab === "chat") setRightOpen(false);
            else { setChatTarget("agent"); setRightTab("chat"); setRightOpen(true); }
            break;
          case "agent.shot": void shotRef.current?.(); break;
          case "view.rotate": rotateRef.current?.(); break;
          case "file.recent": setShowSidebar(true); void closeDocRef.current?.(); break;
          case "agent.say": setChatTarget("agent"); setRightTab("chat"); setRightOpen(true); break;
          case "app.quit": quitRef.current(); break;
          case "file.new": newDocRef.current(); break;
          default: break;
        }
      });
      if (!dead) un = dispose; else dispose();
    })().catch(e => setNotice(String(e)));
    return () => { dead = true; un?.(); };
  }, [probe, pageCount]);

  quitRef.current = () => { void quitApplication(); };

  /* ── agent 心跳 ── */
  useEffect(() => {
    if (!isTauri()) return;
    let dead = false;
    const tick = async () => {
      // 窗口不可见时不轮询；切回来时 visibilitychange 立刻补一次。
      if (document.visibilityState === "hidden") return;
      const r = await api.agentStatus().catch(() => null);
      if (!dead && r) {
        setAgentOnline(r.online);
        const name = r.online && typeof r.info?.name === "string" ? r.info.name : null;
        setAgentName((previous) => previous === name ? previous : name);
      }
    };
    tick();
    const h = setInterval(tick, 2000);
    const onVisible = () => { if (document.visibilityState !== "hidden") void tick(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => { dead = true; clearInterval(h); document.removeEventListener("visibilitychange", onVisible); };
  }, []);

  /* ── 应用内连接（2.0 E1）：用户勾选过「启动时自动连接」才启动 watch ── */
  useEffect(() => {
    if (!isTauri()) return;
    void autoConnectAgent(api);
  }, []);

  /* ── 2.0 F3：当前文档；打开 PDF 时自动读取它内嵌的标题、作者和年份 ── */
  const currentDocPath = editor?.path ?? probe?.path ?? null;
  useEmbeddedPdfMeta(currentDocPath, Boolean(currentDocPath && isPdfPath(currentDocPath)));

  /* ── 打开文件 ── */

  /**
   * 🔴 侧栏写盘的唯一入口：App 的「记最近 / 挂载文件夹」和 Sidebar 的
   *    「置顶 / 改名 / 拖入」共用 `store.mutateSidebar` 这一条串行队列，
   *    且**每次都在队列里重读**、带指纹写入。
   *    两条路径各排各的队时，一次 listDirDeep（最多 4000 个文件）的几秒里，
   *    用户在侧栏做的任何修改都会被先读后写的老快照整个盖掉。
   */
  const commitSidebarAsync = useCallback(async (
    mutate: (latest: SidebarState) => SidebarState | Promise<SidebarState>,
  ): Promise<SidebarState> => {
    const next = await store.mutateSidebar(async (latest) => ({ ...EMPTY_SIDEBAR, ...latest, ...await mutate(latest) }));
    applySidebar(next);
    return next;
  }, [applySidebar]);
  /** 供 Sidebar 组件调用；失败在这里提示，不打断交互。 */
  const commitSidebar = useCallback((mutate: (latest: SidebarState) => SidebarState | Promise<SidebarState>) => {
    void commitSidebarAsync(mutate).catch((reason: unknown) => setNotice(`侧栏写入失败：${String(reason)}`));
  }, [commitSidebarAsync]);

  /**
   * 🔴 离开当前文档的统一清理。
   *    只在 loadPath 里清 3D 引用的话，goHome / newDocument / selectFolderNode
   *    之后 snapshot 还会对着已经 dispose 的场景要帧；因为 preserveDrawingBuffer，
   *    拿到的是上一份陈旧画面而不是空白，agent 会照着它给出错误结论。
   */
  const leaveDocument = useCallback(() => {
    viewer3dRef.current = null;
    zoomRegRef.current.clear();
  }, []);

  const loadPath = useCallback(async (path: string, options?: { resume?: boolean }) => {
    if (!await canNavigate()) return false;
    setFocusAnnotationId(undefined);
    setFocusSource(undefined);
    setFocusExpectedHash(undefined);
    navigationRevision.current++;
    setEditor(null);
    onDirtyChange(false);
    setViewerErr(null);
    setLoadingStage("正在检查文件…");
    setLoading(true);
    setProbe(null);
    setDir(null);
    setPage(1);
    setPageCount(0);
    leaveDocument();

    try {
      // 目录与文件都先让后端探一次：kind==="folder" 即目录。
      // 这么做而不是引 fs 插件，是为了让前端拿不到任意文件读写能力。
      const p = await api.probeFile(path);
      const isDir = p.kind === "folder";

      if (isDir) {
        setLoadingStage("正在扫描文件夹…");
        const r = await api.listDir(path);
        setDir({ path: r.path, entries: r.entries });
        setProbe(null);
        setFailedPath(null);
        // 挂载文件夹 → 记进 sidebar（跨平台的唯一来源）。
        // 深扫描可能耗时数秒，写盘交给串行队列，不占住本次打开。
        commitSidebar((latest) => attachFolder(latest, path));
        return true;
      }

      const savedTab = workspaceTabState.current.get(p.path);
      if (options?.resume && savedTab?.reading) {
        await restoreWorkspaceReading(savedTab.reading).catch(error => setNotice(`恢复阅读位置失败：${String(error)}`));
      }

      setLoadingStage(`正在准备 ${p.name} 的预览…`);
      setProbe(p);
      setFailedPath(null);
      setTabs(old => old.some(tab => tab.path === p.path) ? old : [...old, p]);

      // 记进最近
      commitSidebar((latest) => ({
        ...latest,
        recent: [p.path, ...latest.recent.filter((x) => x !== p.path)].slice(0, 200),
      }));

      // 记进 tags（没标签的空条目，方便之后整理）
      try {
        const t = await store.mutateTags((currentTags) => ({
          ...currentTags,
          files: {
            ...currentTags.files,
            [p.path]: {
              name: p.name, size: p.size, mtime: p.mtime,
              tags: currentTags.files[p.path]?.tags ?? [],
            },
          },
        }));
        setTags(t);
      } catch (error) {
        // A CAS conflict means another process changed tags.json. Keep the
        // document open and report the conflict instead of overwriting it.
        setNotice(`标签保存失败：${String(error)}`);
      }

      // 🔴 从「继续阅读」进来才回跳；普通打开一律从头看 —— 用户主动挑这个
      //    文件，多半是想从头读，默默跳走反而困惑。Markdown 与 PDF 共用这个
      //    开关，两条路径的语义必须一致。
      setResumePath(options?.resume ? p.path : null);
      if (options?.resume && isPdfPath(p.path)) {
        const saved = progressRef.current.find((item) => item.path === p.path);
        const resumePage = savedTab?.page ?? saved?.page;
        if (resumePage && resumePage > 1) setPage(resumePage);
      } else if (options?.resume && savedTab?.page) {
        setPage(savedTab.page);
      }
      return true;
    } catch (e: any) {
      setViewerErr(String(e?.message ?? e));
      setFailedPath(path);
      return false;
    } finally {
      setLoading(false);
    }
  }, [canNavigate, commitSidebar, leaveDocument, onDirtyChange]);

  const openPath = useCallback((path: string, options?: { resume?: boolean }): Promise<boolean> => {
    const next = openQueue.current.then(() => loadPath(path, options));
    openQueue.current = next.catch(() => {});
    return next;
  }, [loadPath]);

  const openPaths = useCallback(async (paths: string[]) => {
    for (const path of paths) if (!await openPath(path)) break;
  }, [openPath]);
  openPathsRef.current = openPaths;

  useEffect(() => {
    if (!isTauri() || !readingProgress.ready || workspaceRestored.current) return;
    let dead = false;
    workspaceRestore.current ??= workspaceStore.load();
    void workspaceRestore.current.then(async result => {
      if (dead || workspaceRestored.current) return;
      if (result.error) { setNotice(`读取工作现场失败：${result.error}`); workspaceRestored.current = true; setWorkspaceReady(true); return; }
      const saved = result.session;
      const restored = await Promise.all(saved.tabs.map(async tab => {
        try { const file = await api.probeFile(tab.path); return file.kind === "folder" ? null : { tab, file }; }
        catch { return null; }
      }));
      if (dead || workspaceRestored.current) return;
      workspaceRestored.current = true;
      // A user opening a file while the snapshot loads takes precedence over automatic restoration.
      if (navigationRevision.current === 0) {
        const available = restored.filter((item): item is NonNullable<typeof item> => item !== null);
        workspaceTabState.current = new Map(available.map(({ tab }) => [tab.path, tab]));
        if (saved.savedAt > 0) {
          setShowSidebar(saved.layout.sidebarVisible); setSidebarWidth(saved.layout.sidebarWidth);
          setRightWidth(saved.layout.readingAiWidth);
          const right = rightPaneFromLayout(saved.layout);
          setRightOpen(right.open); setRightTab(right.tab);
          if (saved.layout.leftPaneTab) setLeftTab(saved.layout.leftPaneTab);
          setReaderPanelOpen(saved.layout.readerPanelOpen);
          setFocusMode(saved.layout.focusMode);
        }
        const active = saved.activePath === null ? undefined : available.find(item => item.tab.path === saved.activePath) ?? available[0];
        if (active?.tab.reading) await restoreWorkspaceReading(active.tab.reading).catch(error => setNotice(`恢复阅读位置失败：${String(error)}`));
        if (dead) return;
        // Restore metadata together; only the active viewer reads the original document.
        if (navigationRevision.current === 0) {
          setTabs(available.map(item => item.file));
          if (active) { setProbe(active.file); setResumePath(active.file.path); setPage(active.tab.page ?? active.tab.reading?.page ?? 1); }
        }
        const missing = saved.tabs.length - available.length;
        if (missing) setNotice(`已恢复工作现场，${missing} 个文件无法访问，已跳过。`);
      }
      setWorkspaceReady(true);
    }).catch(error => { if (!dead) { setNotice(`恢复工作现场失败：${String(error)}`); setWorkspaceReady(true); } });
    return () => { dead = true; };
  }, [readingProgress.ready, workspaceStore]);

  const saveWorkspace = useCallback(async () => {
    if (!workspaceReady || !workspaceStore.writable || loading) return;
    const savedTabs = tabs.map(tab => {
      const previous = workspaceTabState.current.get(tab.path);
      const reading = progressRef.current.find(item => item.path === tab.path) ?? previous?.reading;
      const active = probe?.path === tab.path;
      const next: WorkspaceTab = { path: tab.path, title: tab.name, reading,
        page: active ? page : previous?.page, pageCount: active ? pageCount || previous?.pageCount : previous?.pageCount };
      workspaceTabState.current.set(tab.path, next);
      return next;
    });
    await workspaceStore.save({ tabs: savedTabs, activePath: editor?.path ?? probe?.path ?? null,
      layout: { sidebarVisible: showSidebar, sidebarWidth, readingAiWidth: rightWidth, focusMode, showReaderNotes, readerPanelOpen,
        rightPaneOpen: rightOpen, rightPaneTab: rightTab, leftPaneTab: leftTab } });
  }, [workspaceReady, workspaceStore, loading, tabs, probe, editor?.path, page, pageCount, showSidebar, sidebarWidth, rightWidth, focusMode, showReaderNotes, readerPanelOpen, rightOpen, rightTab, leftTab]);
  persistWorkspaceRef.current = async () => {
    progressRef.current = await flushReadingProgress();
    await saveWorkspace(); await workspaceStore.flush();
  };
  useEffect(() => {
    void saveWorkspace().catch(error => setNotice(`保存工作现场失败：${String(error)}`));
  }, [saveWorkspace, readingProgress.records]);
  useEffect(() => () => { void workspaceStore.flush().catch(() => {}); }, [workspaceStore]);

  const openAnnotationSource = async (annotation: Annotation): Promise<boolean> => {
    const opened = await openPath(annotation.path);
    if (opened) {
      setFocusAnnotationId(annotation.id);
      setFocusExpectedHash(undefined);
      if (annotation.pdf) {
        setPage(annotation.pdf.page);
        setFocusSource(sourceFromAnnotation(annotation));
      } else if (annotation.epub) {
        // EPUB 阅读器按这个新对象定位；同一条标注再点一次也会重新定位。
        setFocusSource(sourceFromAnnotation(annotation));
      }
      setShowCards(false);
    }
    return opened;
  };

  const openReadingSource = async (source: ReadingSource, options: ReadingSourceOpenOptions = {}): Promise<boolean> => {
    let versionMatches = true;
    if (options.focusExpectedHash) {
      try {
        const current = await api.knowledgeEnsureDocument(source.path);
        versionMatches = current.hash === options.focusExpectedHash;
      } catch (error) {
        setNotice(`无法核对出处版本：${String(error)}。已打开文件，但不会强行定位。`);
        versionMatches = false;
      }
    }
    const opened = await openPath(source.path);
    if (opened) {
      if (versionMatches) {
        setFocusSource({ ...source });
        setFocusExpectedHash(options.focusExpectedHash);
        if (source.pdf) setPage(source.pdf.page);
      } else {
        setFocusSource(undefined);
        setFocusExpectedHash(undefined);
        setNotice("当前文件版本已变化；已打开文件，但拒绝按旧证据定位。历史摘录仍保留。 ");
      }
      setShowCards(false);
    }
    return opened;
  };

  const goHome = useCallback(async () => {
    await openQueue.current;
    if (!await canNavigate()) return;
    navigationRevision.current++;
    setEditor(null); onDirtyChange(false); setProbe(null); setDir(null); setViewerErr(null); setFocusSource(undefined); setFocusExpectedHash(undefined); setFocusAnnotationId(undefined); setPage(1); setPageCount(0);
    leaveDocument();
  }, [canNavigate, leaveDocument, onDirtyChange]);

  /**
   * 标题栏标签与 ⌘1–⌘4。「文件」在别的页面上只是切回文件页（文档还在）；
   * 已经在文件页时才是回到首页。
   */
  const selectView = useCallback((next: AppView) => {
    const current = viewRef.current;
    if (next === "knowledge") { if (current !== "knowledge") openKnowledge(); }
    else if (next === "notes") { if (current !== "notes") openCards(); }
    else if (next === "review") { if (current !== "review") openReview(); }
    else if (current !== "files") void showFiles();
    else void goHome();
  }, [goHome, openCards, openKnowledge, openReview, showFiles]);

  const newDocument = useCallback(async () => {
    await openQueue.current;
    if (!await canNavigate()) return;
    navigationRevision.current++;
    setProbe(null); setDir(null); setViewerErr(null); setFocusSource(undefined); setFocusExpectedHash(undefined); setFocusAnnotationId(undefined); onDirtyChange(false);
    setEditor({ path: null, key: Date.now() });
    leaveDocument();
  }, [canNavigate, leaveDocument, onDirtyChange]);
  newDocRef.current = () => { void newDocument(); };

  const closeTab = async (closedPath: string) => {
    const remaining = tabs.filter(tab => tab.path !== closedPath);
    if (probe?.path === closedPath || editor?.path === closedPath) {
      if (!await canNavigate()) return;
      onDirtyChange(false);
      if (remaining.length) await openPath(remaining[remaining.length - 1].path);
      else await goHome();
    }
    const closed = tabs.find(tab => tab.path === closedPath);
    if (closed) closedTabsRef.current = [...closedTabsRef.current.filter(tab => tab.path !== closedPath), closed].slice(-12);
    // await 期间可能又开了新标签；必须基于最新 tabs 移除，不能用旧快照整体覆盖。
    setTabs(current => current.filter(tab => tab.path !== closedPath));
  };

  const closeOtherTabs = async (keepPath: string) => {
    const keep = tabs.find(tab => tab.path === keepPath);
    if (!keep) return;
    if (probe?.path !== keepPath && editor?.path !== keepPath && !await openPath(keepPath)) return;
    setTabs([keep]);
  };

  const closeTabsToRight = async (path: string) => {
    const index = tabs.findIndex(tab => tab.path === path);
    if (index < 0) return;
    setTabs(tabs.slice(0, index + 1));
  };

  const reopenClosedTab = async () => {
    const closed = closedTabsRef.current.pop();
    if (closed) await openPath(closed.path);
    else setNotice("没有可重新打开的标签。");
  };

  /* ── agent 通道的宿主端：只注册一次，回调经 ref 转发，不随渲染重建 ── */
  const agentHostRef = useRef({
    open: (_path: string): Promise<boolean> => Promise.resolve(false),
    goto: (_page: number): Promise<void> => Promise.resolve(),
    authorize: (_paths: string[], _access: "read" | "read-write"): Promise<boolean> => Promise.resolve(false),
  });
  const agentDocumentDirRef = useRef<string | null>(null);
  agentDocumentDirRef.current = parentDirectory(probe?.path ?? null);
  agentHostRef.current = {
    open: async path => {
      const ok = await openPath(path);
      await waitForContextCommit();
      return ok;
    },
    goto: async p => {
      const ok = await pageSetterRef.current?.(p);
      if (!ok) throw new Error("跳页未完成或已取消");
      await waitForContextCommit();
    },
    authorize: async (paths, access) => {
      const root = agentDocumentDirRef.current;
      if (root && paths.every(path => isPathInside(root, path))) return true;
      const action = access === "read" ? "读取" : "读写";
      return confirm(
        `Agent 请求${action}以下位置：\n\n${paths.join("\n")}\n\n`
        + "这些路径不在当前文档所在目录。仅在你确认这是本次任务需要时允许。",
        { title: "Agent 文件访问", kind: "warning", okLabel: "允许本次", cancelLabel: "拒绝" },
      );
    },
  };
  useEffect(() => installAgentHost({
    open: path => agentHostRef.current.open(path),
    goto: page => agentHostRef.current.goto(page),
    authorize: (paths, access) => agentHostRef.current.authorize(paths, access),
  }), []);

  /**
   * 🔴 agent 的 click/fill 只有在**真的有控件登记**时才可用：
   *    这份清单为空时 snapshot.controls 恒为 []，agent 看到的界面里
   *    「一个能按的东西都没有」，click/fill 只会一直失败。
   *    这里给出三个确实存在、用户也能按的入口：编辑器正文、保存、翻页。
   *    onAct 走 ref 转发，清单对象每次渲染新建也不会打断控件。
   */
  const agentControls: UiControl[] = [
    {
      id: "editor.body",
      role: "textarea",
      label: "编辑器正文",
      enabled: !!editor,
      onAct: (value?: string) => editorHandleRef.current?.fill(value ?? ""),
    },
    {
      id: "editor.save",
      role: "button",
      label: "保存当前文档",
      // 保存按钮必须在 dirty 时可用：dirty 正是 agent fill 后需要保存的状态。
      // TextEditor.save 自己仍会拦 loading/saving/loadError。
      enabled: !!editor,
      onAct: () => editorHandleRef.current?.save(),
    },
    {
      id: "page.prev",
      role: "button",
      label: "上一页",
      enabled: page > 1,
      onAct: () => requestPage(page - 1),
    },
    {
      id: "page.next",
      role: "button",
      label: "下一页",
      enabled: pageCount > 0 && page < pageCount,
      onAct: () => requestPage(page + 1),
    },
    {
      id: "page.jump",
      role: "input",
      label: "跳转到指定页码",
      value: String(page),
      enabled: pageCount > 0,
      onAct: (value?: string) => requestPage(Number(value)),
    },
  ];

  const uiCtx = {
    path: editor?.path ?? probe?.path ?? dir?.path ?? null,
    kind: (probe?.kind ?? (dir ? "folder" : null)) as ViewerKind | null,
    page, pageCount, loading,
    selection: window.getSelection()?.toString().trim() || null,
    viewer3d: viewer3dRef.current,
    controls: agentControls,
    waitForContextCommit,
    menus: [
      { id: "open", label: "打开…", enabled: true },
      { id: "folder", label: "整理到分组", enabled: true },
      { id: "reveal", label: "在访达中显示", enabled: !!probe },
      { id: "external", label: "用默认程序打开", enabled: !!probe },
    ],
    setContext: () => {},
  };
  const busy = useAgentChannel(uiCtx as any, agentOnline);

  /* ── 选择文件 ── */
  /** 另存为：调系统保存面板拿路径，再把当前内容写过去。
   *
   * 🔴 走原生面板而不是自己画一个输入框：系统面板记得上次目录、
   *    支持 iCloud 位置、也有"覆盖确认"—— 自己画这些都要重做一遍，
   *    而且用户按 Cmd+Shift+S 的肌肉记忆会直接对不上。
   *
   * 🔴 编辑态必须走编辑器自己的保存流程：缓冲区里可能有没保存的编辑，
   *    复制磁盘文件会把它们整段丢掉；新建未落盘的文档更是连源路径都没有，
   *    此时静默 return 等于「按了没反应」。
   */
  const saveAs = useCallback(async (src: string | null) => {
    const editor = editorHandleRef.current;
    if (editor) {
      const saved = await editor.saveAs().catch((reason: unknown) => {
        setNotice(`另存为失败：${String(reason)}`);
        return null;
      });
      if (saved) await api.revealInFinder(saved).catch(() => {});
      return;
    }
    if (!src) {
      setNotice("当前没有可另存的文档。");
      return;
    }
    const { save } = await import("@tauri-apps/plugin-dialog");
    const ext = src.split(".").pop() ?? "";
    const target = await save({
      title: "另存为",
      defaultPath: src,
      filters: [{ name: ext.toUpperCase() || "文件", extensions: [ext] }],
    });
    if (!target || typeof target !== "string") return;
    try {
      const r = await api.copyFile(src, target);
      await api.revealInFinder(r.path).catch(() => {});
    } catch (e: any) {
      setViewerErr(`另存为失败：${String(e?.message ?? e)}`);
    }
  }, []);

  const pickFile = useCallback(async () => {
    const picked = await openDialog({
      multiple: true,
      title: "选择要打开的文件",
    });
    if (!picked) return;
    await openPaths(Array.isArray(picked) ? picked : [picked]);
  }, [openPaths]);

  /**
   * 关闭分屏前问一声：副视图里可以新建标注，卸载时草稿会丢。
   * 🔴 以前副视图不上报草稿，关闭或换文件时标注直接丢掉。
   */
  const closeSplit = useCallback(async () => {
    if (!await resolveLeave(guard.evaluateSplitDismiss())) return false;
    guard.report("splitAnnotations", { dirty: false });
    setSplit(null);
    return true;
  }, [guard, resolveLeave]);

  /** 2.0 G1：在右边打开一篇文档（或同一篇的另一处）。 */
  const openSplit = useCallback(async (target: string) => {
    try {
      const file = await api.probeFile(target);
      if (!SPLIT_KINDS.includes(file.kind)) {
        setNotice(`「${file.name}」不能在分屏里打开。分屏支持 Markdown、HTML、纯文本、代码、PDF 与 EPUB。`);
        return;
      }
      if (!await resolveLeave(guard.evaluateSplitDismiss())) return;
      setSplit({ path: file.path, name: file.name, kind: file.kind, page: 1, pageCount: 0 });
      if (!splitSyncAvailable(file.kind)) setSplitSync(false);
    } catch (error) {
      setNotice(`分屏打开失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }, [guard, resolveLeave]);
  const pickSplitFile = useCallback(async () => {
    const picked = await openDialog({ multiple: false, title: "选择要在右边打开的文件" });
    if (typeof picked === "string") await openSplit(picked);
  }, [openSplit]);
  const updateSplit = useCallback((target: string, patch: Partial<Pick<SplitFile, "page" | "pageCount">>) => {
    setSplit((current) => (current && current.path === target ? { ...current, ...patch } : current));
  }, []);
  const requestSplitPage = useCallback(async (file: SplitFile, next: number) => {
    if (file.page === next) return true;
    if (!await resolveLeave(guard.evaluateSplitDismiss())) return false;
    updateSplit(file.path, { page: next });
    return true;
  }, [guard, resolveLeave, updateSplit]);

  // 同步滚动：两边的滚动区域按增量联动。换文件、换页后重新找滚动区域。
  useEffect(() => {
    if (!probe || editor || !split || !splitSync || !splitSyncAvailable(split.kind)) return;
    const left = viewerStageRef.current;
    const right = splitBodyRef.current;
    if (!left || !right) return;
    return linkScrolling(left, right);
  }, [probe?.path, editor, split, splitSync]);

  pickFileRef.current = () => void pickFile();
  closeDocRef.current = () => { void goHome(); };
  convertRef.current = () => { void saveAs(probe?.path ?? null); };
  shotRef.current = async () => {
    if (!probe) { setNotice("请先打开文件，再截取当前画面。"); return; }
    try {
      const out = await saveDialog({
        title: "保存当前画面",
        defaultPath: `${probe.name.replace(/\.[^.]+$/, "")}-截图.png`,
        filters: [{ name: "PNG 图片", extensions: ["png"] }],
      });
      if (!out) return;
      await api.captureWindow(out);
      setNotice(`截图已保存：${out}`);
    } catch (error) {
      const detail = String(error).replace(/^截图失败[：:]\s*/, "");
      const permissionHint = /could not create image|permission|denied|权限/i.test(detail)
        ? "请检查「系统设置 → 隐私与安全性 → 屏幕录制」权限。"
        : "";
      setNotice(`截图失败：${detail}${permissionHint ? `。${permissionHint}` : ""}`);
    }
  };
  zoomFitRef.current = () => zoomReg.current.forEach((fn) => fn(1));
  zoomByRef.current = (z) => zoomReg.current.forEach((fn) => fn(z));

  const openFolder = useCallback(async () => {
    const picked = await openDialog({ directory: true, title: "选择文件夹" });
    if (typeof picked === "string") await openPath(picked);
  }, [openPath]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.isComposing) return;
      const mod = event.metaKey || event.ctrlKey;
      if (!mod) return;
      const key = event.key.toLowerCase();
      if (key === "k") {
        event.preventDefault();
        // 笔记和图片灯箱层级高于命令面板，开着时先让用户关掉，避免焦点跑进看不见的输入框。
        if (showCardsRef.current || document.querySelector(".omi-lightbox")) return;
        setShowCommandPalette((value) => !value);
        return;
      }
      // ⌘1–⌘4 切换四个页面。知识库、笔记、复习是整页，在它们上面也要能切；
      // 真正的弹层（灯箱、接入向导、快捷键表、命令面板）开着时不切。
      const pageKey: Record<string, AppView> = { "1": "files", "2": "notes", "3": "knowledge", "4": "review" };
      if (pageKey[key] && !event.shiftKey && !event.altKey) {
        if (document.querySelector(".omi-lightbox, .agent-setup-mask, .shortcuts-mask, .command-mask")) return;
        event.preventDefault();
        selectView(pageKey[key]);
        return;
      }
      // 整页或模态层还开着时，文档级快捷键不能在背后生效：
      // 否则在知识库/接入向导/快捷键表上按 ⌘N、⌘W 会悄悄改掉身后的文档。
      const blockingModalOpen = showCardsRef.current || Array.from(document.querySelectorAll<HTMLElement>(
        ".omi-thought-backdrop, .omi-review-backdrop, .omi-knowledge-backdrop, .omi-lightbox, .agent-setup-mask, .shortcuts-mask, .command-mask",
      )).some((element) => element.getClientRects().length > 0);
      if (blockingModalOpen) return;
      if (key === "/") { event.preventDefault(); setShowShortcuts(true); return; }
      if (key === ",") { event.preventDefault(); setShowSettings(true); return; }
      if (key === "n") { event.preventDefault(); newDocRef.current(); return; }
      if (key === "b" && event.shiftKey) { event.preventDefault(); setRightOpen((value) => !value); return; }
      if (key === "b") { event.preventDefault(); setShowSidebar((value) => !value); return; }
      if (key === "f" && !event.shiftKey) {
        if (probe && (["pdf", "docx", "pptx", "xlsx", "epub", "markdown"] as ViewerKind[]).includes(probe.kind)) {
          event.preventDefault();
          window.dispatchEvent(new CustomEvent("oneomi:reader-command", { detail: "search" }));
        }
        return;
      }
      if (key === "f" && event.shiftKey) { event.preventDefault(); toggleFocusMode(); return; }
      if (key === "a" && event.shiftKey) { event.preventDefault(); setAiMenuOpen((value) => !value); return; }
      if (key === "t" && event.shiftKey) { event.preventDefault(); void reopenClosedTab(); return; }
      if (key === "o" && event.shiftKey) { event.preventDefault(); void openFolder(); return; }
      if (key === "w") {
        event.preventDefault();
        if (probe?.path) void closeTab(probe.path);
        else if (editor?.path) void closeTab(editor.path);
        else if (editor) { void canNavigate().then((ok) => { if (ok) { setEditor(null); onDirtyChange(false); } }); }
        else if (dir) void goHome();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [canNavigate, closeTab, dir, editor, onDirtyChange, openFolder, probe?.kind, probe?.path, reopenClosedTab, selectView, toggleFocusMode]);

  useEffect(() => {
    if (!focusMode || fullscreen) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing) return;
      const hasOpenLayer = Array.from(document.querySelectorAll<HTMLElement>(".modal-mask, [role='dialog'], .command-mask, .agent-setup-mask, .shortcuts-mask"))
        .some((element) => element.getClientRects().length > 0);
      if (hasOpenLayer) return;
      setFocusMode(false);
      setShowSidebar(true);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [focusMode, fullscreen]);

  const selectFolderNode = useCallback(async (f: SidebarFolder) => {
    const work = openQueue.current.then(async () => {
      if (!await canNavigate()) return;
      const revision = ++navigationRevision.current;
      setEditor(null); onDirtyChange(false); setProbe(null); setViewerErr(null); setLoading(true);
      leaveDocument();
      try {
        if (f.linked && f.linkedPath) {
          const r = await api.listDir(f.linkedPath);
          if (revision === navigationRevision.current) setDir({ path: r.path, entries: r.entries });
        } else {
          const results = await Promise.allSettled((f.files ?? []).map(path => api.probeFile(path)));
          const entries = results.flatMap((result, i): DirEntry[] => result.status === "fulfilled"
            ? [{ ...result.value, isDir: result.value.kind === "folder" }]
            : [{ path: f.files?.[i] ?? "", name: basename(f.files?.[i] ?? ""), size: 0, mtime: 0 }]);
          if (revision === navigationRevision.current) setDir({ path: f.name, entries, folderId: f.id });
        }
      } catch (e) {
        if (revision === navigationRevision.current) setViewerErr(String(e));
      } finally {
        if (revision === navigationRevision.current) setLoading(false);
      }
    });
    openQueue.current = work.catch(() => {});
    await work.catch(() => {});
  }, [canNavigate, leaveDocument, onDirtyChange]);

  /* ── 标签弹窗 ── */
  const applyTag = async (path: string, tag: string) => {
    try {
    const t = await store.mutateTags((latestTags) => {
      const e = latestTags.files[path] ?? { name: basename(path), size: 0, mtime: 0, tags: [] };
      return {
        ...latestTags,
        tags: latestTags.tags.includes(tag) ? latestTags.tags : [...latestTags.tags, tag],
        files: {
          ...latestTags.files,
          [path]: { ...e, tags: e.tags.includes(tag) ? e.tags : [...e.tags, tag] },
        },
      };
    });
    setTags(t);
    setTagFor(null);
    } catch (e) { setNotice(`标签保存失败：${String(e)}`); }
  };

  const handleSaved = useCallback(async (savedPath: string) => {
    const revision = navigationRevision.current;
    setEditor(current => current ? { ...current, path: savedPath } : current);
    try {
      const metadata = await api.probeFile(savedPath);
      if (revision === navigationRevision.current) setProbe(metadata);
      setTabs(current => current.some(tab => tab.path === savedPath)
        ? current.map(tab => tab.path === savedPath ? metadata : tab) : [...current, metadata]);
      await commitSidebarAsync((latest) => ({
        ...latest,
        recent: [savedPath, ...latest.recent.filter(path => path !== savedPath)].slice(0, 200),
      }));
    } catch (error) { setNotice(`文档已保存，但更新文件列表失败：${String(error)}`); }
  }, [commitSidebarAsync]);

  const startEditing = async () => {
    if (!probe || !await canNavigate()) return;
    navigationRevision.current++;
    setEditor({ path: probe.path, key: Date.now() });
  };

  const closeSettings = useCallback(() => setShowSettings(false), []);

  /* ── viewer 分派 ── */
  const kind = probe?.kind;
  const path = probe?.path ?? "";
  const pathExtension = path.split(".").pop()?.toLowerCase() ?? "";
  const supportsWholeKnowledgeCheck = Boolean(probe && (probe.kind === "pdf" || probe.kind === "markdown" || pathExtension === "txt" || pathExtension === "text"));
  const studioDocumentPaths = tabs
    .filter((tab) => { const extension = tab.path.split(".").pop()?.toLowerCase() ?? ""; return tab.kind === "pdf" || tab.kind === "markdown" || extension === "txt" || extension === "text"; })
    .map((tab) => tab.path);
  /** 文档导图只对能读出章节结构的文档开放，与「检查整篇理解」同一判定。 */
  const openMindmap = supportsWholeKnowledgeCheck && !editor ? () => setMindmapPath(path) : undefined;
  /** 纯文本类文件才有字号/字体可言：PDF 是位图、图片与三维模型同理。
   *  入口和「编辑」用同一份判定，避免出现能编辑却调不了字号的分裂。 */
  const supportsReaderSettings = Boolean(probe && (["markdown", "code", "data", "csv", "html", "epub", "pdf"] as ViewerKind[]).includes(probe.kind));
  // 纯文本按一整块显示，没有段落结构，不提供对照。
  const supportsBilingual = Boolean(probe && !editor && (["markdown", "html", "epub", "pdf"] as ViewerKind[]).includes(probe.kind)
    && !(probe.kind === "markdown" && (pathExtension === "txt" || pathExtension === "text")));
  const bilingualMode = readerPreferences.preferences.bilingual.mode;
  /** 沉浸模式浮条上的位置：Markdown 与 EPUB 由阅读器上报，PDF 与 Office 用页码。 */
  const immersive = immersiveLabel({
    page: kind === "markdown" || kind === "html" || kind === "data" ? undefined : page,
    pageCount: kind === "markdown" || kind === "html" || kind === "data" ? undefined : pageCount,
    position: immersivePosition,
    pageUnit: kind === "epub" ? "章" : "页",
  });
  const wholeDocumentSource = (): ReadingSource => ({
    path,
    quote: "",
    start: 0,
    end: 0,
    prefix: "",
    suffix: "",
    heading: probe?.name ?? "整篇文档",
  });
  /** 文档对话：没有选区，先在本机检索全文。 */
  const openDocChat = () => launchReadingAi({ source: wholeDocumentSource(), mode: "ask" });

  const renderViewer = () => {
    if (editor) return <TextEditor key={editor.key} path={editor.path} resume={resumePath === editor.path} onSaved={path => { void handleSaved(path); }} onDirtyChange={onDirtyChange} onSavingChange={onSavingChange} onHandle={handle => { editorHandleRef.current = handle; }} />;
    if (viewerErr) {
      const failedName = (failedPath ? basename(failedPath) : "") || "这个文件";
      return (
        <div className="center-msg task-error" role="alert">
          <Icon name="file" size={32} />
          <h2>没能打开 {failedName}</h2>
          <p className="hint">{viewerErr}</p>
          <p className="task-error-hint">文件本身没有被修改。可以先重试，或用系统程序确认文件是否可读。</p>
          <div className="task-error-actions">
            {failedPath && <button className="tb-btn primary" onClick={() => void openPath(failedPath)}>重试</button>}
            {failedPath && <button className="tb-btn" onClick={() => api.openExternal(failedPath).catch(() => {})}>用默认程序打开</button>}
            {failedPath && <button className="tb-btn" onClick={() => api.revealInFinder(failedPath).catch(() => {})}>在访达中显示</button>}
            <button className="tb-btn" onClick={() => void pickFile()}>选择其他文件</button>
          </div>
        </div>
      );
    }
    if (loading) return (
      <div className="center-msg task-loading" role="status" aria-live="polite">
        <span className="spin" />
        <strong>{loadingStage}</strong>
        <p className="hint">大文件、Office 转换和扫描件可能需要更久。原文件不会被修改。</p>
      </div>
    );
    if (!probe && !dir) {
      return <Home recent={sidebar.recent} onOpen={p => void openPath(p)} onResume={p => void openPath(p, { resume: true })} onPick={() => void pickFile()} onFolder={() => void openFolder()} onNew={() => void newDocument()} dashboard={<HomeDashboard review={reviewSummary} onReview={openReview} onOpenAnnotation={(annotation) => void openAnnotationSource(annotation)} onOpenNotes={() => openCards()} onOpenKnowledge={openKnowledge} onOpenArtifact={openStudio} />}><Onboarding onOpenSample={openPath} onOpenAgentSetup={() => setShowAgentSetup(true)} /></Home>;
    }
    if (dir) {
      return <FolderGrid dir={dir.path} entries={dir.entries} current={path} onOpen={(p) => void openPath(p)} />;
    }

    switch (kind) {
      case "pdf":
        return (
          <PdfViewer
            path={path} page={page}
            onPageCount={setPageCount}
            onPageChange={requestPage}
            onVisiblePageChange={syncVisiblePage}
            focusAnnotationId={focusAnnotationId}
            focusSource={focusSource}
            onReadingAi={launchReadingAi}
            onOpenCards={openCards}
            onDraftChange={onAnnotationDraftChange}
            onSavingChange={onAnnotationSavingChange}
            registerZoom={(fn) => zoomRegRef.current.set(path, fn)}
          />
        );
      case "docx": case "pptx": case "xlsx":
        return <OfficeViewer path={path} page={page} onPageCount={setPageCount} onPageChange={requestPage}
          onVisiblePageChange={syncVisiblePage} focusAnnotationId={focusAnnotationId} focusSource={focusSource}
          onReadingAi={launchReadingAi} onOpenCards={openCards} onDraftChange={onAnnotationDraftChange}
          onSavingChange={onAnnotationSavingChange} registerZoom={(fn) => zoomRegRef.current.set(path, fn)} />;
      case "epub":
        return <EpubViewer path={path} page={page} onPageCount={setPageCount} onPageChange={requestPage}
          reader={reader} fontStack={fontById(reader.settings.mdFontFamily).stack}
          focusAnnotationId={focusSource?.path === path && focusSource.annotationId ? focusSource.annotationId : focusAnnotationId}
          focusToken={focusSource}
          onAnnotationDraftChange={onAnnotationDraftChange} onAnnotationSavingChange={onAnnotationSavingChange} />;
      case "csv":
        return <PagedTableViewer path={path} />;
      case "markdown": case "html": case "data":
        if (probe && probe.size > 64 * 1024 * 1024 && kind !== "html") return <LargeTextViewer path={path} />;
        return <DocViewer path={path} reader={reader} resume={resumePath === path} focusAnnotationId={focusAnnotationId} focusSource={focusSource} focusExpectedHash={focusExpectedHash} onReadingAi={launchReadingAi} onOpenCards={openCards} onAnnotationDraftChange={onAnnotationDraftChange} onAnnotationSavingChange={onAnnotationSavingChange} />;
      case "image": case "svg":
        return <ImageViewer path={path} onZoomRegister={(fn) => zoomRegRef.current.set(path, fn)} />;
      case "heic":
        return <HeicViewer path={path} />;
      case "psd":
        return <PsdViewer path={path} />;
      case "video":
        return <MediaViewer path={path} />;
      case "raw":
        return <RawViewer path={path} />;
      case "model3d":
        return (
          <ModelViewer path={path} onReady={(s) => {
            viewer3dRef.current = s;
            uiCtx.viewer3d = s;
          }} />
        );
      case "cad":
        return (
          <CadViewer path={path} onReady={(s) => {
            viewer3dRef.current = s;
            uiCtx.viewer3d = s;
          }} />
        );
      case "archive":
        return <ArchiveViewer path={path} />;
      case "unsupported":
        return <UnsupportedByPath path={path} />;
      case "xmind":
        return <XmindViewer path={path} />;
      case "code":
        if (probe && probe.size > 64 * 1024 * 1024) return <LargeTextViewer path={path} />;
        if (pathExtension === "txt" || pathExtension === "text") return <DocViewer path={path} reader={reader} focusAnnotationId={focusAnnotationId} focusSource={focusSource} focusExpectedHash={focusExpectedHash} onReadingAi={launchReadingAi} onOpenCards={openCards} onAnnotationDraftChange={onAnnotationDraftChange} onAnnotationSavingChange={onAnnotationSavingChange} />;
        return <CodeViewer path={path} />;
      case "folder":
        return <div className="center-msg"><h2>文件夹</h2></div>;
      default:
        return <BinaryViewer path={path} />;
    }
  };

  /** 分屏右侧独立翻页、编辑标注。 */
  const renderSplitViewer = (file: SplitFile) => {
    const setPageCount = (count: number) => updateSplit(file.path, { pageCount: count });
    const setPage = (next: number) => updateSplit(file.path, { page: next });
    const requestPage = (next: number) => requestSplitPage(file, next);
    const extension = file.path.split(".").pop()?.toLowerCase() ?? "";
    switch (file.kind) {
      case "pdf":
        return <PdfViewer key={file.path} path={file.path} page={file.page} onPageCount={setPageCount} onPageChange={requestPage} onVisiblePageChange={setPage}
          onDraftChange={onSplitAnnotationDraftChange} onSavingChange={onSplitAnnotationSavingChange} />;
      case "epub":
        return <EpubViewer key={file.path} path={file.path} page={file.page} onPageCount={setPageCount} onPageChange={requestPage}
          reader={reader} fontStack={fontById(reader.settings.mdFontFamily).stack}
          onAnnotationDraftChange={onSplitAnnotationDraftChange} onAnnotationSavingChange={onSplitAnnotationSavingChange} />;
      case "code":
        if (extension !== "txt" && extension !== "text") return <CodeViewer key={file.path} path={file.path} />;
        return <DocViewer key={file.path} path={file.path} onAnnotationDraftChange={onSplitAnnotationDraftChange} onAnnotationSavingChange={onSplitAnnotationSavingChange} />;
      default:
        return <DocViewer key={file.path} path={file.path} onAnnotationDraftChange={onSplitAnnotationDraftChange} onAnnotationSavingChange={onSplitAnnotationSavingChange} />;
    }
  };

  return (
    <div className={`app${fullscreen ? " is-fullscreen" : ""}${focusMode ? " is-focus-mode" : ""}`} style={workspaceStyle(sidebarWidth)}>
      <div className="titlebar" data-tauri-drag-region>
        <button className="brand-button" onClick={() => void (async () => { if (await showFiles()) await goHome(); })()} title="回到文件工作台"><img className="brand-icon" src="/oneomi-icon.png" alt="" />One<span>Omi</span></button>
        <button className="icon-button" aria-label="新建文件" title={`新建文件 (${shortcutLabel("⌘N")})`} onClick={() => void newDocument()}><Icon name="plus" /></button>
        <button className="icon-button" aria-label={showSidebar ? "收起侧栏" : "展开侧栏"} title={`显示 / 隐藏左栏 (${shortcutLabel("⌘B")})`} aria-pressed={showSidebar} onClick={() => setShowSidebar(s => !s)}><Icon name="sidebar" /></button>
        <AppNav view={view} reviewCount={reviewSummary.due + reviewSummary.fresh} onSelect={selectView} />
        <span className="titlebar-file" title={editor?.path ?? probe?.path ?? dir?.path ?? ""}><Icon name={dir ? "folder" : "file"} size={15} />{probe ? probe.name : editor ? "未命名.md" : dir ? basename(dir.path) || dir.path : "Open Anything"}</span>
        <span className="tb-spacer" data-tauri-drag-region />
        {editor && <span className="save-indicator"><span className={`dot${editorDirty ? " busy" : ""}`} />{editorDirty ? "未保存" : "无改动"}</span>}
        <button type="button" className="titlebar-search" aria-label="全局搜索" title={`全局搜索 (${shortcutLabel("⌘K")})`} onClick={() => setShowCommandPalette(true)}><span aria-hidden="true">⌕</span><span>搜索</span><kbd>{shortcutLabel("⌘K")}</kbd></button>
        <button className="tool-btn" onClick={() => void pickFile()}>打开</button>
        <button className="icon-button right-pane-toggle" aria-label={rightOpen ? "隐藏右栏" : "显示右栏"} title={`显示 / 隐藏右栏 (${shortcutLabel("⌘⇧B")})`} aria-pressed={rightOpen} onClick={() => setRightOpen(value => !value)}><Icon name="sidebar" /></button>
        <button className="icon-button" aria-label="设置" aria-expanded={showSettings} onClick={() => setShowSettings(value => !value)}><Icon name="settings" size={17} /></button>
      </div>

      {showSettings && (
        <Settings
          theme={theme}
          onTheme={setTheme}
          onClose={closeSettings}
          onVersions={() => { setVerFor("sidebar.json"); setShowSettings(false); }}
          onDataBackup={() => { setShowSettings(false); setShowDataBackup(true); }}
          onCheckUpdate={() => { setShowSettings(false); setShowUpdate(true); }}
          onAgentSetup={() => { setShowSettings(false); setShowAgentSetup(true); }}
          onModelSettings={() => { setShowSettings(false); setShowModelSettings(true); }}
          onShortcuts={() => { setShowSettings(false); setShowShortcuts(true); }}
          onKnowledge={() => { setShowSettings(false); openKnowledge(); }}
          onNotes={() => { setShowSettings(false); openCards(); }}
          onFocusMode={() => { setShowSettings(false); toggleFocusMode(); }}
          focusMode={focusMode}
        />
      )}
      {mindmapPath && <MindmapView path={mindmapPath} onClose={() => setMindmapPath(null)} onOpenSource={async (annotation) => {
        const opened = await openAnnotationSource(annotation);
        if (opened) setMindmapPath(null);
        return opened;
      }} />}
      {notice && <div className={`app-notice${/失败|错误|无法|不可用|超时/.test(notice) ? " is-error" : ""}`} role="status"><span>{notice}</span><button className="tool-btn" aria-label="关闭提示" onClick={() => setNotice(null)}>×</button></div>}

      <div className={`body${rightOpen ? " has-right-pane" : ""}${view !== "files" ? " has-page" : ""}${filesEnter ? " is-entering" : ""}`}>
        {/* 知识库、我的笔记、复习：盖住文件页的整页。文件页只隐藏不卸载。 */}
        {view !== "files" && (
          <div className="app-page" key={view} data-view={view} data-dir={viewShown.dir}>
            {view === "knowledge" && <KnowledgeManager onClose={() => setShowKnowledge(false)} />}
            {view === "notes" && <ThoughtCards initialQuery={notesQuery} initialTab={notesFileFilter === "all" && !notesQuery ? "cards" : "all"} initialFileFilter={notesFileFilter} leaveRef={notesLeaveRef} onClose={() => setShowCards(false)} onOpenSource={openAnnotationSource} onOpenReadingSource={openReadingSource} onDraftChange={onCardDraftChange} onBusyChange={onCardBusyChange} onReadingAi={launchReadingAi} onAttachToChat={attachToChat} onStartReview={openReview} onOpenCardSource={async (source) => {
              const opened = await openReadingSource(source);
              if (opened) setShowCards(false);
              return opened;
            }} />}
            {view === "review" && <ReviewSession onClose={() => setShowReview(false)} onOpenSource={async (source) => {
              const opened = await openReadingSource(source);
              if (opened) setShowReview(false);
              return opened;
            }} />}
          </div>
        )}
        {showSidebar && <><Sidebar
          sidebar={sidebar}
          tags={tags}
          current={probe?.path ?? dir?.path ?? null}
          onSelectFile={(p) => void openPath(p)}
          onResumeFile={(p) => void openPath(p, { resume: true })}
          onSelectFolder={(f) => void selectFolderNode(f)}
          onChanged={() => void reloadStore()}
          onTagFile={setTagFor}
          onHome={() => void goHome()}
          onSearchGlobal={() => setShowCommandPalette(true)}
          onPickFile={() => void pickFile()}
          commitSidebar={commitSidebar}
          outlineSelected={leftTab === "outline"}
          onOutlineSelected={(selected) => setLeftTab(selected ? "outline" : "files")}
          infoSelected={leftTab === "info"}
          onInfoSelected={(selected) => setLeftTab(selected ? "info" : "files")}
          info={<DocInfoPanel
            path={currentDocPath}
            active={leftTab === "info" && showSidebar}
            progress={currentDocPath ? readingProgress.records.find((record) => record.path === currentDocPath) ?? null : null}
            getRoot={() => viewerStageRef.current}
            onOpenSource={openReadingSource}
            onOpenFile={(target) => { void openPath(target); }}
            onOpenKnowledge={openKnowledge}
          />}
          outline={<DocumentOutline
            docKey={editor ? `editor:${editor.key}` : probe?.path ?? null}
            kind={editor ? "markdown" : probe?.kind ?? null}
            active={leftTab === "outline"}
            getRoot={() => viewerStageRef.current}
            onOpenViewerOutline={() => { window.dispatchEvent(new CustomEvent("oneomi:reader-command", { detail: "outline" })); }}
          />}
        /><ResizeHandle width={sidebarWidth} onChange={setSidebarWidth} /></>}

        <main className="main">
          {probe?.name === "oneomi-tour.md" && <Onboarding key={`onboarding-${probe.path}`} practice onOpenSample={openPath}
            samplePath={probe.path} loadSignals={loadPracticeSignals}
            onAsk={supportsWholeKnowledgeCheck && !editor ? openDocChat : undefined} onReview={openReview} />}
          {(probe || editor) && tabs.length > 0 && <div className="document-tabs" role="tablist" aria-label="打开的文件">
            {tabs.map(tab => (
              <div key={tab.path} className={`document-tab${probe?.path === tab.path ? " selected" : ""}`}>
                <button role="tab" aria-selected={probe?.path === tab.path} title={tab.path} onClick={() => void openPath(tab.path, { resume: true })} onAuxClick={(event) => { if (event.button === 1) void closeTab(tab.path); }}><Icon name="file" size={13} /><span>{tab.name}</span></button>
                <button className="tab-close" aria-label={`关闭 ${tab.name}`} onClick={() => void closeTab(tab.path)}>×</button>
                {probe?.path === tab.path && tabs.length > 1 && (
                  <details className="tab-actions">
                    <summary aria-label="标签操作" title="标签操作">⋯</summary>
                    <div className="tab-actions-menu">
                      <button type="button" onClick={() => void closeOtherTabs(tab.path)}>关闭其他标签</button>
                      <button type="button" onClick={() => void closeTabsToRight(tab.path)}>关闭右侧标签</button>
                      <button type="button" onClick={() => void reopenClosedTab()}>重新打开关闭的标签</button>
                    </div>
                  </details>
                )}
              </div>
            ))}
          </div>}
          {(probe || dir) && !editor && <div className="toolbar">
            {probe && <PathBreadcrumb path={path} />}
            {dir && <PathBreadcrumb path={dir.path} folder />}
            {!probe && !dir && <span className="crumb" />}

            {probe && pageCount > 0 && (
              <PageNavigation page={page} count={pageCount} onChange={requestPage} />
            )}

            {probe && (
              <span className="file-meta">{formatSize(probe.size)}</span>
            )}

            <span style={{ flex: 1 }} />

            {probe && (
              <>
                <button type="button" className={`tool-btn${showReaderNotes ? " on" : ""}`} aria-pressed={showReaderNotes} onClick={() => showRight("notes")}>文档笔记</button>
                {/* PDF 与 EPUB 各自有常驻的查找/目录条；外层再放一份只会让同一次操作
                    出现两个入口。Office 分页预览仍由外层转发。 */}
                {(["docx", "pptx", "xlsx"] as ViewerKind[]).includes(probe.kind) && (
                  <button type="button" className="tool-btn" title={`在当前文档中查找 (${shortcutLabel("⌘F")})`} onClick={() => { window.dispatchEvent(new CustomEvent("oneomi:reader-command", { detail: "search" })); }}>查找</button>
                )}
                {(["docx", "pptx", "xlsx"] as ViewerKind[]).includes(probe.kind) && (
                  <button type="button" className="tool-btn" title="打开目录或大纲" onClick={() => { window.dispatchEvent(new CustomEvent("oneomi:reader-command", { detail: "outline" })); }}>目录</button>
                )}
                {supportsReaderSettings && <button type="button" className={`tool-btn${readerPanelOpen ? " on" : ""}`}
                  title="外观：阅读主题、字体、字号、行距与栏宽" aria-label="外观" aria-expanded={readerPanelOpen}
                  onClick={() => { setBilingualPanelOpen(false); setReaderPanelOpen(open => !open); }}>Aa</button>}
                {SPLIT_KINDS.includes(probe.kind) && <button type="button" className={`tool-btn${split ? " on" : ""}`} aria-pressed={Boolean(split)}
                  title={split ? "关闭分屏" : "分屏对照：右边打开同一篇的另一处，可在右上角换成别的文档"}
                  onClick={() => { if (split) void closeSplit(); else void openSplit(probe.path); }}>分屏</button>}
                {supportsBilingual && <button type="button" className={`tool-btn${bilingualPanelOpen || bilingualMode !== "original" ? " on" : ""}`}
                  title={`双语对照：${MODE_LABELS[bilingualMode]}`} aria-label="双语对照" aria-expanded={bilingualPanelOpen}
                  onClick={() => { setReaderPanelOpen(false); setBilingualPanelOpen(open => !open); }}>译</button>}
                {probe.size <= 64 * 1024 * 1024 && (["markdown", "code", "data", "csv", "html"] satisfies ViewerKind[]).some(kind => kind === probe.kind) && <button className="tool-btn" onClick={() => void startEditing()}>编辑</button>}
                {(["image", "svg", "docx", "pptx", "xlsx"] as ViewerKind[]).includes(probe.kind) && <span className="toolbar-zoom" role="group" aria-label="缩放"><button className="tool-btn" title="缩小" onClick={() => zoomByRef.current?.(0.8)}>−</button><button className="tool-btn" onClick={() => zoomFitRef.current?.()}>适应</button><button className="tool-btn" title="放大" onClick={() => zoomByRef.current?.(1.25)}>＋</button></span>}
                <details className="toolbar-more">
                  <summary className="tool-btn">更多</summary>
                  <div className="toolbar-more-menu">
                    <button type="button" onClick={() => api.revealInFinder(path).catch(() => {})}>在访达中显示</button>
                    <button type="button" onClick={() => api.openExternal(path).catch(() => {})}>用默认程序打开</button>
                    {supportsWholeKnowledgeCheck && <button type="button" onClick={openDocChat}>和这篇文档对话</button>}
                    {supportsWholeKnowledgeCheck && <button type="button" onClick={() => launchReadingAi({ source: wholeDocumentSource(), mode: "check", scope: "document" })}>检查我对整篇的理解</button>}
                    <button type="button" onClick={() => { toggleFocusMode(); }}>{focusMode ? "退出专注阅读" : "进入专注阅读"}</button>
                    <button type="button" onClick={openKnowledge}>打开本地知识库</button>
                  </div>
                </details>
              </>
            )}
            <button className={`tool-btn${focusMode ? " on" : ""}`} onClick={toggleFocusMode} title={`专注阅读 (${shortcutLabel("⌘⇧F")})`}>{focusMode ? "退出专注" : "专注"}</button>
            <button className={`tool-btn${fullscreen ? " on" : ""}`} aria-pressed={fullscreen}
              title={fullscreen ? "退出沉浸阅读（Esc）" : "沉浸阅读：只留正文，鼠标移到上下边缘显示进度（Esc 退出）"}
              onClick={toggleFullscreen}>沉浸</button>
            <button className="tool-btn" onClick={() => setVerFor("sidebar.json")} title="版本历史">
              历史
            </button>
          </div>}

          {/* 阅读设置面板挂在工具栏下方：入口在工具栏，位置也跟着入口走，
              不会再出现「按钮在正文里、面板却是另一块区域」的对不上。 */}
          {readerPanelOpen && supportsReaderSettings && (
            <div className="reader-settings-popover" role="dialog" aria-label="外观">
              <ReaderSettingsPanel reader={reader} profile={readerProfile} typography={probe?.kind !== "pdf"} theme />
            </div>
          )}
          {bilingualPanelOpen && supportsBilingual && probe && (
            <div className="reader-settings-popover" role="dialog" aria-label="双语对照">
              <BilingualPanel path={probe.path} pdf={probe.kind === "pdf"} />
            </div>
          )}

          <div className={`viewer-split${split && probe && !editor ? " is-split" : ""}`}>
            <div className="viewer-stage" ref={viewerStageRef} key={editor ? "editor" : probe?.path ?? dir?.path ?? "home"}>{renderViewer()}</div>
            {split && (
              <SplitPane
                file={split}
                hidden={!probe || !!editor}
                options={tabs}
                sync={splitSync}
                bodyRef={splitBodyRef}
                onChoose={(target) => { if (target !== split.path) void openSplit(target); }}
                onPickOther={() => void pickSplitFile()}
                onPage={(next) => requestSplitPage(split, next)}
                onSync={setSplitSync}
                onClose={() => void closeSplit()}
              >
                {renderSplitViewer(split)}
              </SplitPane>
            )}
          </div>
        </main>

        <RightPane
          open={rightOpen}
          tab={rightTab}
          width={rightWidth}
          badges={{ chat: agentOnline || docChatOpen, studio: studioBusy }}
          onTab={setRightTab}
          onOpen={showRight}
          onWidthChange={setRightWidth}
          railFooter={<button
            className={`agent-fab${aiMenuOpen ? " is-menu-open" : ""}`}
            aria-label="交给 AI"
            aria-expanded={aiMenuOpen}
            onClick={() => setAiMenuOpen(value => !value)}
            title={agentOnline ? "交给 AI（Agent 已接入）" : "交给 AI"}
          ><Icon name="ear" size={20} /><span className={`dot${busy ? " busy" : agentOnline ? " on" : ""}`} /></button>}
          notes={probe && !editor
            ? (notesActivated || showReaderNotes) && <ReaderNotes
                key={probe.path}
                path={probe.path}
                onManage={() => openCards("", probe.path)}
                onOpenSource={async item => {
                  if (item.path !== probe.path) return openAnnotationSource(item);
                  if (item.pdf && item.pdf.page !== page && !await requestPage(item.pdf.page)) return false;
                  setFocusExpectedHash(undefined); setFocusAnnotationId(item.id);
                  setFocusSource(sourceFromAnnotation(item));
                  return true;
                }}
                onOpenReadingSource={openReadingSource}
                onDraftChange={onReaderNoteDraftChange}
                onBusyChange={onReaderNoteBusyChange}
                onAttachToChat={attachToChat}
                onOpenMindmap={openMindmap}
              />
            : <PaneEmpty title="笔记" text="打开一篇文档后，这里显示本篇的划线、标注和想法。">
                <button type="button" className="tool-btn" onClick={() => openCards()}>打开我的笔记</button>
              </PaneEmpty>}
          chat={<>
            {docChatOpen && (
              <div className="pane-switch" role="tablist" aria-label="对话对象">
                <button type="button" role="tab" aria-selected={chatTarget === "doc"} onClick={() => setChatTarget("doc")}>本文档</button>
                <button type="button" role="tab" aria-selected={chatTarget !== "doc"} onClick={() => setChatTarget("agent")}>Agent</button>
              </div>
            )}
            <ChatPanel
              visible={showChat && (!docChatOpen || chatTarget === "agent")}
              current={editor?.path ?? probe?.path ?? null}
              page={page}
              agentOnline={agentOnline}
              agentName={agentName}
              busy={busy}
              onTagContext={() => {}}
              requestedSession={chatRequest}
              onOpenSetup={() => setShowAgentSetup(true)}
              onNotify={(message) => { if (document.hidden) setNotice(message); }}
              onOpenFile={(path) => { void openPath(path); }}
            />
            {readingAi && docChatOpen && (
              <div className="pane-slot" hidden={chatTarget !== "doc"}>
                <DocChatPanel key={readingAi.key} launch={readingAi.launch} onClose={() => { setReadingAi(null); setChatTarget("agent"); }} onOpenSource={openReadingSource} onOpenModelSettings={() => setShowModelSettings(true)} onEditPresets={() => setShowPresets(true)} onBusyChange={onReadingBusyChange} />
              </div>
            )}
          </>}
          studio={readingAi && !docChatOpen
            ? (readingAi.launch.mode === "check"
              ? <KnowledgeCheckPanel key={readingAi.key} launch={readingAi.launch} onClose={() => setReadingAi(null)} onOpenSource={openReadingSource} onDraftChange={onReadingDraftChange} onBusyChange={onReadingBusyChange} />
              : <ReadingAssistant key={readingAi.key} launch={readingAi.launch} onClose={() => setReadingAi(null)} onOpenSource={openReadingSource} onDraftChange={onReadingDraftChange} onBusyChange={onReadingBusyChange} onCheckRequested={launchReadingAi} onOpenModelSettings={() => setShowModelSettings(true)} onEditPresets={() => setShowPresets(true)} />)
            : studio !== null
            ? <StudioPanel
                key={studio.key}
                currentPath={supportsWholeKnowledgeCheck && !editor ? path : null}
                openPaths={studioDocumentPaths}
                artifactId={studio.artifactId}
                onClose={() => setStudio(null)}
                onOpenSource={openReadingSource}
                onOpenModelSettings={() => setShowModelSettings(true)}
                onOpenKnowledge={openKnowledge}
                onBusyChange={onReadingBusyChange}
              />
            : libraryQaKey !== null
            ? <LibraryQaPanel
                key={libraryQaKey}
                onClose={() => setLibraryQaKey(null)}
                onOpenSource={openReadingSource}
                onOpenModelSettings={() => setShowModelSettings(true)}
                onOpenKnowledge={openKnowledge}
                onBusyChange={onReadingBusyChange}
              />
            : <PaneEmpty title="工作室" text="跨资料提问、生成摘要、测验和闪卡、检查对整篇的理解。结果都带出处，可以点回原文。选中正文后，也可以用工具条上的「问这段」和预设动作。">
                <button type="button" className="tool-btn" onClick={openLibraryQa}>全库问答</button>
                <button type="button" className="tool-btn" onClick={() => openStudio()}>摘要、测验与闪卡</button>
                {openMindmap && <button type="button" className="tool-btn" onClick={openMindmap}>文档导图</button>}
                {supportsWholeKnowledgeCheck && !editor && <button type="button" className="tool-btn" onClick={openDocChat}>和这篇文档对话</button>}
                {supportsWholeKnowledgeCheck && <button type="button" className="tool-btn" onClick={() => launchReadingAi({ source: wholeDocumentSource(), mode: "check", scope: "document" })}>检查我对整篇的理解</button>}
              </PaneEmpty>}
        />

        {fullscreen && (
          <div className={`immersive-edge${fullscreenHint ? " show" : ""}`} role="status" aria-label="阅读位置">
            {probe && <span className="immersive-title">{probe.name}</span>}
            {immersive.text && <span className="immersive-position">{immersive.text}</span>}
            {immersive.ratio !== null && <span className="immersive-track" aria-hidden="true"><span style={{ width: `${immersive.ratio * 100}%` }} /></span>}
            <button className="tool-btn" onClick={() => setFullscreen(false)}>退出沉浸<kbd>Esc</kbd></button>
          </div>
        )}

        <AiActionsMenu
          open={aiMenuOpen && !rightOpen}
          agentOnline={agentOnline}
          canCheckDocument={supportsWholeKnowledgeCheck}
          onClose={() => setAiMenuOpen(false)}
          onChat={() => openChat()}
          onCheckDocument={() => launchReadingAi({ source: wholeDocumentSource(), mode: "check", scope: "document" })}
          onNotes={() => openCards()}
          onKnowledge={openKnowledge}
          onLibraryQa={openLibraryQa}
          onDocChat={supportsWholeKnowledgeCheck && !editor ? openDocChat : undefined}
          onSetup={() => setShowAgentSetup(true)}
        />
        {dropActive && <div className="drop-overlay"><Icon name="folder" size={42} /><strong>松开即可打开</strong><span>支持文件与文件夹，可一次拖入多个</span></div>}
      </div>

      <CommandPalette
        open={showCommandPalette}
        sidebar={sidebar}
        tags={tags}
        reading={readingProgress.records}
        currentPath={probe?.path ?? undefined}
        onOpenBodyResult={hit => {
          const source: ReadingSource = { path: hit.path, quote: hit.quote, start: hit.start, end: hit.end,
            prefix: hit.prefix, suffix: hit.suffix, heading: hit.heading, ...(hit.pdf ? { pdf: hit.pdf } : {}) };
          void openReadingSource(source, { focusExpectedHash: hit.docHash });
        }}
        onClose={() => setShowCommandPalette(false)}
        onOpenPath={(file) => void openPath(file)}
        onOpenNotes={(query) => openCards(query)}
        onOpenKnowledge={openKnowledge}
        onOpenChat={(sessionId) => openChat(sessionId)}
        onAttachToChat={attachToChat}
        onNew={() => void newDocument()}
        onPickFile={() => void pickFile()}
        onOpenFolder={() => void openFolder()}
        onOpenSettings={() => setShowSettings(true)}
        onOpenAgentSetup={() => setShowAgentSetup(true)}
        onOpenModelSettings={() => setShowModelSettings(true)}
        onOpenDataBackup={() => setShowDataBackup(true)}
        onCheckUpdate={() => setShowUpdate(true)}
        onOpenLibraryQa={openLibraryQa}
        onOpenDocChat={supportsWholeKnowledgeCheck && !editor ? openDocChat : undefined}
        onOpenPresets={() => setShowPresets(true)}
        onOpenReview={openReview}
        onOpenStudio={() => openStudio()}
        onOpenMindmap={openMindmap}
        onShowShortcuts={() => setShowShortcuts(true)}
        onToggleSidebar={() => setShowSidebar(value => !value)}
        onToggleFocus={toggleFocusMode}
      />

      {showAgentSetup && <AgentSetupWizard onClose={() => setShowAgentSetup(false)} onConnected={() => setAgentOnline(true)} />}
      {showModelSettings && <ModelSettingsPanel onClose={() => setShowModelSettings(false)} />}
      {showDataBackup && <DataBackupPanel onClose={() => setShowDataBackup(false)} />}
      {showUpdate && <UpdatePanel onClose={() => setShowUpdate(false)} />}
      {showPresets && <ReadingPresetsPanel onClose={() => setShowPresets(false)} />}
      {showShortcuts && <ShortcutsDialog onClose={() => setShowShortcuts(false)} />}

      {verFor && (
        <VersionPanel name={verFor} onClose={() => setVerFor(null)} onChanged={() => void reloadStore()} />
      )}

      {tagFor && (
        <TagModal
          path={tagFor}
          tags={tags.tags}
          onPick={(t) => void applyTag(tagFor, t)}
          onClose={() => setTagFor(null)}
        />
      )}
    </div>
  );
}


function parentDirectory(path: string | null): string | null {
  if (!path) return null;
  const parent = dirname(path);
  return parent === "." || parent === path ? null : parent;
}

function normalizePathSegments(value: string): string[] | null {
  // \\?\C:\x 与 C:\x 是同一个位置，先去掉扩展前缀再比较。
  const normalized = stripVerbatimPrefix(value).replace(/\\/g, "/");
  if (!isAbsolute(normalized)) return null;
  const segments: string[] = [];
  for (const segment of normalized.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      // 不允许用 .. 跳出盘符/根目录；这类路径一律走用户确认。
      if (segments.length === 0) return null;
      segments.pop();
      continue;
    }
    segments.push(segment.toLowerCase());
  }
  return segments;
}

function isPathInside(root: string, path: string): boolean {
  const base = normalizePathSegments(root);
  const target = normalizePathSegments(path);
  // 相对路径、根目录或越界路径都无法在不做真实文件系统解析的前提下判定，
  // 一律要求用户确认，避免 Agent 用 ../ 或 "/" 绕过自动放行。
  if (!base?.length || !target?.length || target.length < base.length) return false;
  return base.every((segment, index) => segment === target[index]);
}

function TagModal({
  path, tags, onPick, onClose,
}: {
  path: string; tags: string[]; onPick: (t: string) => void; onClose: () => void;
}) {
  const [q, setQ] = useState("");
  const [newTag, setNewTag] = useState("");
  const list = tags.filter((t) => t.toLowerCase().includes(q.toLowerCase()));

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <div className="modal-mask" role="presentation" onClick={onClose}>
      <div className="modal" role="dialog" aria-modal="true" aria-labelledby="tag-modal-title" onClick={(e) => e.stopPropagation()}>
        <h3 id="tag-modal-title">给文件打标签</h3>
        <div className="modal-body">
          <div style={{ fontSize: 12, color: "var(--text-dim)", wordBreak: "break-all" }}>
            {path}
          </div>
          <div className="field">
            <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="搜已有标签" aria-label="搜已有标签" autoFocus />
          </div>
          <div style={{ display: "flex", gap: 6, flexWrap: "wrap", maxHeight: 200, overflowY: "auto" }}>
            {list.map((t) => (
              <button key={t} className="tb-btn" onClick={() => onPick(t)}>{t}</button>
            ))}
            {list.length === 0 && (
              <span style={{ fontSize: 12, color: "var(--text-faint)" }}>没有匹配的标签</span>
            )}
          </div>
          <div className="field">
            <label>新建标签</label>
            <input
              value={newTag}
              onChange={(e) => setNewTag(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter" && newTag.trim()) onPick(newTag.trim()); }}
              placeholder="回车确认"
              aria-label="新建标签"
            />
          </div>
        </div>
        <div className="modal-foot">
          <button className="tb-btn" onClick={onClose}>取消</button>
        </div>
      </div>
    </div>
  );
}
