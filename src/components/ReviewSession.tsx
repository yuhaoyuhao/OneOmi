import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { sourceFromAnnotation } from "../lib/readingAi";
import type { ReadingSource } from "../lib/readingAiTypes";
import { loadReviewSnapshot, type ReviewItem } from "../lib/reviewItems";
import { REVIEW_RATINGS, previewIntervals, recallContext, type ReviewRating, type ReviewState } from "../lib/reviewSchedule";
import { recordReview, type StudyCardOrigin } from "../lib/studyCards";
import "./review.css";

/**
 * 今日复习（2.0 B4、B5）：逐张遮挡回忆。
 *
 * 标注卡片先遮住摘录，只露出前后文和自己写的想法；独立卡片先只显示问题。
 * 用户回想后点「显示」，再自评「忘了、模糊、记得」。每次自评立即写入 reviews.json。
 * 「忘了」的卡在本次复习末尾再出现一次。
 */
export interface ReviewSessionProps {
  onClose: () => void;
  onOpenSource: (source: ReadingSource) => Promise<boolean>;
}

const ORIGIN_LABEL: Record<StudyCardOrigin, string> = {
  check: "理解检查",
  quiz: "测验错题",
  flashcard: "闪卡",
  manual: "卡片",
  vocab: "生词",
};

function basename(path: string): string {
  return path.split(/[\\/]/).pop() || path;
}

function errorMessage(error: unknown): string {
  return String((error as { message?: string })?.message ?? error).replace(/^Error:\s*/i, "");
}

function itemSource(item: ReviewItem): ReadingSource | null {
  if (item.kind === "annotation") return sourceFromAnnotation(item.annotation);
  return item.card.source ?? null;
}

function sourceLabel(source: ReadingSource | null): string {
  if (!source) return "";
  return `${basename(source.path)}${source.pdf ? ` · 第 ${source.pdf.page} 页` : ""}`;
}

type Phase = "loading" | "error" | "review" | "done";

export function ReviewSession({ onClose, onOpenSource }: ReviewSessionProps) {
  const [phase, setPhase] = useState<Phase>("loading");
  const [items, setItems] = useState<Map<string, ReviewItem>>(new Map());
  const [states, setStates] = useState<Map<string, ReviewState>>(new Map());
  const [queue, setQueue] = useState<string[]>([]);
  const [position, setPosition] = useState(0);
  const [revealed, setRevealed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [counts, setCounts] = useState<Record<ReviewRating, number>>({ again: 0, hard: 0, good: 0 });
  const [freshRemaining, setFreshRemaining] = useState(0);
  const [initialTotal, setInitialTotal] = useState(0);
  const pageRef = useRef<HTMLElement>(null);

  // 复习是整页：不拦 Tab，焦点可以走到标题栏的标签上。进来时聚焦页面，Esc 回到文件页。
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    pageRef.current?.focus({ preventScroll: true });
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      closeRef.current();
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, []);

  useEffect(() => {
    let alive = true;
    loadReviewSnapshot()
      .then((snapshot) => {
        if (!alive) return;
        const keys = [...snapshot.queue.due, ...snapshot.queue.fresh].filter((key) => snapshot.items.has(key));
        setItems(snapshot.items);
        setStates(snapshot.states);
        setQueue(keys);
        setInitialTotal(keys.length);
        setFreshRemaining(snapshot.queue.freshRemaining);
        setPhase(keys.length === 0 ? "done" : "review");
      })
      .catch((reason) => {
        if (!alive) return;
        setError(`读取复习记录失败：${errorMessage(reason)}`);
        setPhase("error");
      });
    return () => { alive = false; };
  }, []);

  const currentKey = phase === "review" ? queue[position] : undefined;
  const current = currentKey ? items.get(currentKey) ?? null : null;
  const currentState = currentKey ? states.get(currentKey) ?? null : null;
  const intervals = useMemo(() => previewIntervals(currentState, Date.now()), [currentState]);
  const reviewed = counts.again + counts.hard + counts.good;

  const reveal = useCallback(() => setRevealed(true), []);

  const rate = useCallback(async (rating: ReviewRating) => {
    if (!currentKey || !revealed || saving) return;
    setSaving(true);
    setError(null);
    try {
      const next = await recordReview(currentKey, rating);
      setStates((map) => new Map(map).set(currentKey, next));
      setCounts((value) => ({ ...value, [rating]: value[rating] + 1 }));
      const nextQueue = rating === "again" ? [...queue, currentKey] : queue;
      setQueue(nextQueue);
      setRevealed(false);
      if (position + 1 >= nextQueue.length) setPhase("done");
      else setPosition(position + 1);
    } catch (reason) {
      // 写盘失败时停在这张卡上，用户可以重试；不前进，避免以为已经记下。
      setError(`没有记下这次自评：${errorMessage(reason)}`);
    } finally {
      setSaving(false);
    }
  }, [currentKey, position, queue, revealed, saving]);

  useEffect(() => {
    if (phase !== "review") return;
    const onKey = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (!revealed && (event.key === " " || event.key === "Enter")) {
        event.preventDefault();
        reveal();
        return;
      }
      if (!revealed) return;
      const rating = REVIEW_RATINGS.find((item) => item.key === event.key);
      if (rating) {
        event.preventDefault();
        void rate(rating.id);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [phase, rate, reveal, revealed]);

  const openSource = async (source: ReadingSource) => {
    try {
      const opened = await onOpenSource(source);
      if (!opened) setError("未能打开原文：文件可能已被移动或删除。");
    } catch (reason) {
      setError(`未能打开原文：${errorMessage(reason)}`);
    }
  };

  const source = current ? itemSource(current) : null;

  return (
    <div className="omi-review-backdrop" role="presentation">
      <section ref={pageRef} className="omi-review" role="region" aria-label="今日复习" tabIndex={-1}>
        <header className="omi-review-head">
          <strong>今日复习</strong>
          {phase === "review" && <span className="omi-review-progress" aria-label="进度">{Math.min(position + 1, queue.length)} / {queue.length}</span>}
        </header>

        {error && <p className="omi-review-error" role="alert">{error}</p>}

        {phase === "loading" && <div className="omi-review-empty"><p>正在读取复习记录…</p></div>}

        {phase === "done" && (
          <div className="omi-review-empty" role="status">
            {initialTotal === 0 ? <>
              <strong>今天没有要复习的卡片</strong>
              <p>在正文里选中文字，点工具条上的「思考卡片」，这条摘录就会进入复习。理解检查和工作室生成的卡片也会出现在这里。</p>
            </> : <>
              <strong>今天的复习完成了</strong>
              <p>共复习 {reviewed} 次：记得 {counts.good}，模糊 {counts.hard}，忘了 {counts.again}。记录已保存在本机。</p>
            </>}
            {freshRemaining > 0 && <p className="omi-review-note">还有 {freshRemaining} 张新卡没有排进今天，之后每天引入一部分。</p>}
            <button type="button" className="omi-review-primary" onClick={onClose}>回到文件</button>
          </div>
        )}

        {phase === "review" && current && (
          <>
            <article className={`omi-review-card is-${current.kind}`} aria-live="polite">
              <p className="omi-review-meta">
                <span>{current.kind === "annotation" ? "划线卡片" : ORIGIN_LABEL[current.card.origin]}</span>
                {source && <span title={source.path}>{sourceLabel(source)}</span>}
                {!currentState && <span className="omi-review-new">新卡</span>}
              </p>
              {current.kind === "annotation" ? (() => {
                const { annotation } = current;
                const context = recallContext(annotation.prefix, annotation.suffix);
                return <>
                  {annotation.note.trim() && <p className="omi-review-cue"><small>你当时的想法</small>{annotation.note}</p>}
                  <p className="omi-review-context">
                    {context.before}
                    {revealed
                      ? <mark className="omi-review-answer">{annotation.quote}</mark>
                      : <button type="button" className="omi-review-mask" onClick={reveal} aria-label="显示被遮住的摘录">回想这段摘录，点按显示</button>}
                    {context.after}
                  </p>
                </>;
              })() : <>
                <p className="omi-review-front">{current.card.front}</p>
                {revealed ? <div className="omi-review-back">
                  <small>答案</small>
                  <p>{current.card.back || "（没有填写答案）"}</p>
                  {current.card.source?.quote && current.card.source.quote !== current.card.back && <blockquote>{current.card.source.quote}</blockquote>}
                </div> : <button type="button" className="omi-review-mask is-block" onClick={reveal}>回想答案，点按显示</button>}
              </>}
              {revealed && source && <button type="button" className="omi-review-source" onClick={() => void openSource(source)}>↗ 回到原文</button>}
            </article>
            <footer className="omi-review-actions">
              {!revealed ? (
                <button type="button" className="omi-review-primary" onClick={reveal}>显示 <kbd>空格</kbd></button>
              ) : REVIEW_RATINGS.map((rating) => (
                <button key={rating.id} type="button" className={`omi-review-rate is-${rating.id}`} disabled={saving} onClick={() => void rate(rating.id)}>
                  <strong>{rating.label}</strong>
                  <small>{intervals[rating.id]}后 · <kbd>{rating.key}</kbd></small>
                </button>
              ))}
            </footer>
          </>
        )}

        {phase === "error" && <div className="omi-review-empty"><button type="button" className="omi-review-primary" onClick={onClose}>回到文件</button></div>}
      </section>
    </div>
  );
}

export default ReviewSession;
