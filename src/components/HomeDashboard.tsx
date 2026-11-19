import { useEffect, useState } from "react";
import { readAnnotations, subscribeAnnotations, type Annotation } from "../lib/annotations";
import { api } from "../lib/api";
import type { Library } from "../lib/knowledgeTypes";
import type { ReviewSummary } from "../lib/useReviewSummary";
import { annotationStyleClass } from "../lib/selectionToolbar";
import { outputLabel } from "../lib/studio";
import { readStudioArtifacts, subscribeStudio, type StudioArtifact } from "../lib/studioArtifacts";

/**
 * 资料库首页（2.0 F1）的看板：今日复习、知识库状态、最近标注、最近产物。
 * 只读本机数据，不联网。各块读不到时各自显示原因，不影响其他块。
 */
export interface HomeDashboardProps {
  review: ReviewSummary;
  onReview: () => void;
  onOpenAnnotation: (annotation: Annotation) => void;
  onOpenNotes: () => void;
  onOpenKnowledge: () => void;
  /** 打开工作室里的一份产物。 */
  onOpenArtifact?: (artifactId: string) => void;
}

const RECENT_LIMIT = 5;

function basename(path: string): string {
  return path.split(/[\\/]/).pop() || path;
}

function errorText(error: unknown): string {
  return String((error as { message?: string })?.message ?? error).replace(/^Error:\s*/i, "");
}

export function summarizeLibraries(libraries: readonly Library[]): { total: number; processed: number; supported: number; scanning: boolean; failed: number } {
  let processed = 0;
  let supported = 0;
  let scanning = false;
  let failed = 0;
  for (const library of libraries) {
    processed += library.scan.counts.processedFiles;
    supported += library.scan.counts.supportedFiles;
    if (library.scan.kind === "scanning") scanning = true;
    if (library.scan.kind === "failed") failed += 1;
  }
  return { total: libraries.length, processed, supported, scanning, failed };
}

export function recentAnnotations(annotations: readonly Annotation[], limit = RECENT_LIMIT): Annotation[] {
  return annotations.slice().sort((a, b) => b.updatedAt - a.updatedAt).slice(0, limit);
}

export function HomeDashboard({ review, onReview, onOpenAnnotation, onOpenNotes, onOpenKnowledge, onOpenArtifact }: HomeDashboardProps) {
  const [annotations, setAnnotations] = useState<Annotation[] | null>(null);
  const [annotationError, setAnnotationError] = useState<string | null>(null);
  const [libraries, setLibraries] = useState<Library[] | null>(null);
  const [libraryError, setLibraryError] = useState<string | null>(null);
  const [artifacts, setArtifacts] = useState<StudioArtifact[]>([]);
  const [artifactError, setArtifactError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    const load = () => readAnnotations()
      .then((items) => { if (alive) { setAnnotations(recentAnnotations(items)); setAnnotationError(null); } })
      .catch((reason) => { if (alive) setAnnotationError(errorText(reason)); });
    void load();
    const off = subscribeAnnotations((document) => { if (alive) setAnnotations(recentAnnotations(document.annotations)); });
    api.knowledgeLibraries()
      .then((items) => { if (alive) setLibraries(items); })
      .catch((reason) => { if (alive) setLibraryError(errorText(reason)); });
    readStudioArtifacts()
      .then((items) => { if (alive) setArtifacts(items); })
      .catch((reason) => { if (alive) setArtifactError(errorText(reason)); });
    const offStudio = subscribeStudio((items) => { if (alive) setArtifacts(items); });
    return () => { alive = false; off(); offStudio(); };
  }, []);

  const today = review.due + review.fresh;
  const knowledge = libraries ? summarizeLibraries(libraries) : null;

  return (
    <div className="home-dashboard">
      <div className="home-cards">
        <section className="home-card home-review" aria-label="今日复习">
          <h2>今日复习</h2>
          {!review.ready ? <p className="home-dim">正在统计…</p> : today > 0 ? <>
            <p className="home-big"><strong>{today}</strong> 张</p>
            <p className="home-dim">到期 {review.due} · 新卡 {review.fresh}</p>
            <button type="button" className="home-primary" onClick={onReview}>开始复习</button>
          </> : <>
            <p className="home-big"><strong>0</strong> 张</p>
            <p className="home-dim">{review.cards > 0 ? `今天没有到期的卡片，共 ${review.cards} 张在复习中。` : "选中正文后点「思考卡片」，摘录就会进入复习。"}</p>
            <button type="button" className="home-secondary" onClick={onReview}>打开复习</button>
          </>}
        </section>
        <section className="home-card home-knowledge" aria-label="知识库状态">
          <h2>知识库</h2>
          {libraryError ? <p className="home-dim">状态读取失败：{libraryError}</p>
            : !knowledge ? <p className="home-dim">正在读取…</p>
            : knowledge.total === 0 ? <>
              <p className="home-dim">还没有知识库。把资料文件夹加进来，就可以全库问答、生成摘要和测验。</p>
              <button type="button" className="home-secondary" onClick={onOpenKnowledge}>添加知识库</button>
            </> : <>
              <p className="home-big"><strong>{knowledge.total}</strong> 个</p>
              <p className="home-dim">已索引 {knowledge.processed} / {knowledge.supported} 个文件{knowledge.scanning ? " · 正在索引" : ""}{knowledge.failed ? ` · ${knowledge.failed} 个索引失败` : ""}</p>
              <button type="button" className="home-secondary" onClick={onOpenKnowledge}>管理知识库</button>
            </>}
        </section>
      </div>

      <section className="home-list" aria-label="最近标注">
        <header><h2>最近标注</h2>{annotations && annotations.length > 0 && <button type="button" onClick={onOpenNotes}>全部笔记</button>}</header>
        {annotationError ? <p className="home-dim">读取标注失败：{annotationError}</p>
          : !annotations ? <p className="home-dim">正在读取…</p>
          : annotations.length === 0 ? <p className="home-dim">还没有标注。在正文里选中文字，就能划线、记想法、做成卡片。</p>
          : <ul>{annotations.map((annotation) => (
            <li key={annotation.id}>
              <button type="button" onClick={() => onOpenAnnotation(annotation)} title={annotation.path}>
                <span className={`home-dot ${annotationStyleClass("is-", annotation.color)}`} aria-hidden="true" />
                <span className="home-quote">{annotation.quote}</span>
                <small>{basename(annotation.path)}{annotation.pdf ? ` · 第 ${annotation.pdf.page} 页` : annotation.epub?.chapter ? ` · ${annotation.epub.chapter}` : ""}{annotation.isCard ? " · 卡片" : ""}</small>
              </button>
            </li>
          ))}</ul>}
      </section>

      {(artifacts.length > 0 || artifactError) && (
        <section className="home-list" aria-label="最近产物">
          <header><h2>最近产物</h2></header>
          {artifactError ? <p className="home-dim">读取产物失败：{artifactError}</p>
            : <ul>{artifacts.slice(0, RECENT_LIMIT).map((item) => (
              <li key={item.id}>
                <button type="button" onClick={() => onOpenArtifact?.(item.id)} title={item.scope}>
                  <span className="home-quote">{item.title}</span>
                  <small>{outputLabel(item.output)} · {new Date(item.createdAt).toLocaleDateString("zh-CN")}</small>
                </button>
              </li>
            ))}</ul>}
        </section>
      )}
    </div>
  );
}

export default HomeDashboard;
