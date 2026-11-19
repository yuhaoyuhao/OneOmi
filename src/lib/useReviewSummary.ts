import { useEffect, useState } from "react";
import { subscribeAnnotations } from "./annotations";
import { loadReviewSnapshot } from "./reviewItems";
import { subscribeStudy } from "./studyCards";

export interface ReviewSummary {
  /** 今天到期的旧卡数。 */
  due: number;
  /** 今天可以引入的新卡数。 */
  fresh: number;
  /** 全部可复习的卡片数。 */
  cards: number;
  ready: boolean;
}

const EMPTY: ReviewSummary = { due: 0, fresh: 0, cards: 0, ready: false };
const REFRESH_MS = 5 * 60 * 1000;

/** 今日复习的数量。卡片或复习记录变化、窗口回到前台、每 5 分钟各刷新一次。 */
export function useReviewSummary(): ReviewSummary {
  const [summary, setSummary] = useState<ReviewSummary>(EMPTY);
  useEffect(() => {
    let alive = true;
    let running = false;
    let again = false;
    const refresh = async () => {
      if (running) { again = true; return; }
      running = true;
      try {
        do {
          again = false;
          const snapshot = await loadReviewSnapshot();
          if (alive) setSummary({ due: snapshot.queue.due.length, fresh: snapshot.queue.fresh.length, cards: snapshot.items.size, ready: true });
        } while (again && alive);
      } catch {
        // 数据文件损坏时由打开复习的界面报错；这里只是计数，不打断别的操作。
        if (alive) setSummary((value) => ({ ...value, ready: true }));
      } finally {
        running = false;
      }
    };
    void refresh();
    const offStudy = subscribeStudy(() => void refresh());
    const offAnnotations = subscribeAnnotations(() => void refresh());
    const onFocus = () => void refresh();
    window.addEventListener("focus", onFocus);
    const timer = window.setInterval(() => void refresh(), REFRESH_MS);
    return () => {
      alive = false;
      offStudy();
      offAnnotations();
      window.removeEventListener("focus", onFocus);
      window.clearInterval(timer);
    };
  }, []);
  return summary;
}
