import { useEffect, useRef, useState } from "react";
import type { ComponentProps } from "react";
import { useReaderCommand } from "../lib/readerCommands";
import { useSecondaryViewer } from "../lib/viewerRole";
import { api } from "../lib/api";
import { basename } from "../lib/paths";
import type { OfficePreview } from "../lib/officeTypes";
import { PdfViewer } from "./PdfViewer";
import { PagedTableViewer } from "./PagedTableViewer";

type PdfProps = ComponentProps<typeof PdfViewer>;

export function OfficeViewer(props: PdfProps) {
  const { path } = props;
  const [preview, setPreview] = useState<OfficePreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [mode, setMode] = useState<"pages" | "data">("pages");
  const [sheet, setSheet] = useState(0);
  const [revision, setRevision] = useState(0);
  const [actionError, setActionError] = useState<string | null>(null);
  const [cancelled, setCancelled] = useState(false);
  const [startedAt, setStartedAt] = useState(Date.now());
  const [elapsed, setElapsed] = useState(0);
  const requestIdRef = useRef<string>(crypto.randomUUID());
  const activeSheetTab = useRef<HTMLButtonElement>(null);
  const secondary = useSecondaryViewer();
  useReaderCommand(!secondary && mode === "data", command => {
    if (command === "outline") activeSheetTab.current?.focus();
  });
  const fileName = basename(path) || path;

  useEffect(() => {
    const timer = window.setInterval(() => setElapsed(Math.max(0, Math.floor((Date.now() - startedAt) / 1000))), 1000);
    return () => window.clearInterval(timer);
  }, [startedAt]);

  useEffect(() => {
    let dead = false;
    const requestId = crypto.randomUUID();
    requestIdRef.current = requestId;
    setPreview(null); setError(null); setCancelled(false); setMode("pages"); setSheet(0); setStartedAt(Date.now());
    props.onPageCount?.(0);
    api.prepareOffice(path, requestId).then(result => {
      if (!dead) setPreview(result);
    }).catch(cause => {
      if (!dead) setError(String(cause));
    });
    return () => { dead = true; void api.cancelOffice(requestId).catch(() => {}); };
  }, [path, revision, props.onPageCount]);

  const cancel = async () => {
    setCancelled(true);
    await api.cancelOffice(requestIdRef.current).catch((cause) => setActionError(String(cause)));
  };

  // 注意：这个函数必须在下面的提前 return 之前定义。cancelled / error 分支的
  // JSX 会捕获 `external`，若声明在 return 之后，点击按钮时绑定仍未初始化，
  // 会抛 ReferenceError。
  const external = async () => {
    setActionError(null);
    try { await api.openExternal(path); } catch (cause) { setActionError(String(cause)); }
  };

  if (cancelled) return (
    <div className="center-msg task-error" role="status">
      <h2>已取消本次文档转换</h2>
      <p className="hint">原文件没有被修改。可以随时重新生成预览，或先用系统程序打开。</p>
      <div className="task-error-actions">
        <button className="tb-btn primary" onClick={() => setRevision(value => value + 1)}>重新准备</button>
        <button className="tb-btn" onClick={() => void external()}>用默认程序打开</button>
      </div>
      {actionError && <p className="hint" role="alert">取消失败：{actionError}</p>}
    </div>
  );

  if (error) return (
    <div className="center-msg task-error" role="alert">
      <h2>文档预览准备失败</h2>
      <p className="hint">{error}</p>
      <p className="task-error-hint">文件本身没有被修改。重试会重新生成页面；也可以先用系统程序打开。</p>
      <div className="task-error-actions">
        <button className="tb-btn primary" onClick={() => setRevision(value => value + 1)}>重试</button>
        <button className="tb-btn" onClick={() => void external()}>外部打开</button>
      </div>
      {actionError && <p className="hint">{actionError}</p>}
    </div>
  );
  if (!preview) return (
    <div className="center-msg task-loading" role="status" aria-live="polite">
      <span className="spin" />
      <strong>正在准备 {fileName}</strong>
      <p className="hint">正在用随包 Office 引擎生成分页预览 · 已等待 {elapsed} 秒</p>
      <p className="hint">首次打开需要生成页面，原文件不会被修改。</p>
      <button className="tb-btn" onClick={() => void cancel()}>取消转换</button>
    </div>
  );

  const current = preview.worksheets[sheet];
  return (
    <div style={{ display: "flex", flexDirection: "column", minHeight: 0, flex: 1, height: "100%" }}>
      {preview.worksheets.length > 0 && (
        <div className="sheet-tabs" role="tablist" aria-label="表格查看方式">
          <button className="sheet-tab" role="tab" aria-selected={mode === "pages"} onClick={() => setMode("pages")}>排版与图表</button>
          <button className="sheet-tab" role="tab" aria-selected={mode === "data"} onClick={() => { setMode("data"); props.onPageCount?.(0); }}>全部数据与公式</button>
        </div>
      )}
      {mode === "data" && current ? <>
        <div className="sheet-tabs" role="tablist" aria-label="工作表">
          {preview.worksheets.map((item, index) => <button key={index} ref={index === sheet ? activeSheetTab : undefined} className="sheet-tab" role="tab" aria-selected={index === sheet} onClick={() => setSheet(index)}>{item.name}</button>)}
        </div>
        <PagedTableViewer key={current.valuesPath} path={current.valuesPath} formulaPath={current.formulasPath ?? undefined} />
      </> : <PdfViewer {...props} sourcePath={preview.pdfPath} />}
    </div>
  );
}
