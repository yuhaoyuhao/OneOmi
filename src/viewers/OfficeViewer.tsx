import { useEffect, useState } from "react";
import type { ComponentProps } from "react";
import { api } from "../lib/api";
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

  useEffect(() => {
    let dead = false;
    const requestId = crypto.randomUUID();
    setPreview(null); setError(null); setMode("pages"); setSheet(0);
    props.onPageCount?.(0);
    api.prepareOffice(path, requestId).then(result => {
      if (!dead) setPreview(result);
    }).catch(cause => {
      if (!dead) setError(String(cause));
    });
    return () => { dead = true; void api.cancelOffice(requestId).catch(() => {}); };
  }, [path, revision, props.onPageCount]);

  const external = async () => {
    setActionError(null);
    try { await api.openExternal(path); } catch (cause) { setActionError(String(cause)); }
  };
  if (error) return (
    <div className="center-msg" role="alert">
      <h2>文档预览准备失败</h2><p className="hint">{error}</p>
      <div><button className="tb-btn" onClick={() => setRevision(value => value + 1)}>重试</button>
        <button className="tb-btn" onClick={() => void external()}>外部打开</button></div>
      {actionError && <p className="hint">{actionError}</p>}
    </div>
  );
  if (!preview) return <div className="center-msg" role="status"><span className="spin" />正在准备完整文档预览…<p className="hint">首次打开需要生成页面，原文件不会被修改。</p></div>;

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
          {preview.worksheets.map((item, index) => <button key={index} className="sheet-tab" role="tab" aria-selected={index === sheet} onClick={() => setSheet(index)}>{item.name}</button>)}
        </div>
        <PagedTableViewer key={current.valuesPath} path={current.valuesPath} formulaPath={current.formulasPath ?? undefined} />
      </> : <PdfViewer {...props} sourcePath={preview.pdfPath} />}
    </div>
  );
}
