// 首次练习（2.0 H10）的进展检测：只读本机数据，不调用模型。
import { readAnnotations } from "./annotations";
import { loadDocChat } from "./docChat";
import type { PracticeSignals } from "./onboarding";
import { annotationReviewKey } from "./reviewSchedule";
import { readReviewDocument } from "./studyCards";

/** 示例文档上有没有标注、思考卡片、文档对话，以及这些卡片有没有复习记录。读失败的项按「没有」处理。 */
export async function loadPracticeSignals(path: string): Promise<PracticeSignals> {
  const [annotations, turns, reviews] = await Promise.all([
    readAnnotations(path).catch(() => []),
    loadDocChat(path).catch(() => []),
    readReviewDocument().catch(() => null),
  ]);
  const cardKeys = new Set(annotations.filter((item) => item.isCard).map((item) => annotationReviewKey(item.id)));
  const reviewed = Boolean(reviews && (
    reviews.log.some((entry) => cardKeys.has(entry.key)) || reviews.states.some((state) => cardKeys.has(state.key))
  ));
  return { marked: annotations.length > 0, carded: cardKeys.size > 0, asked: turns.length > 0, reviewed };
}
