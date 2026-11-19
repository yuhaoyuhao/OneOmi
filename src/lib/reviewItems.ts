// 把标注卡片和独立卡片合成一个复习队列（2.0 B4、B5）。
import { readAnnotations, type Annotation } from "./annotations";
import { annotationReviewKey, buildReviewQueue, cardReviewKey, type ReviewQueue, type ReviewState } from "./reviewSchedule";
import { readReviewDocument, readStudyCards, type StudyCard } from "./studyCards";

export type ReviewItem =
  | { key: string; kind: "annotation"; createdAt: number; annotation: Annotation }
  | { key: string; kind: "card"; createdAt: number; card: StudyCard };

/** isCard 的标注和全部独立卡片都进入复习。 */
export function collectReviewItems(annotations: readonly Annotation[], cards: readonly StudyCard[]): ReviewItem[] {
  return [
    ...annotations.filter((item) => item.isCard).map((annotation): ReviewItem => ({
      key: annotationReviewKey(annotation.id),
      kind: "annotation",
      createdAt: annotation.createdAt,
      annotation,
    })),
    ...cards.map((card): ReviewItem => ({ key: cardReviewKey(card.id), kind: "card", createdAt: card.createdAt, card })),
  ];
}

export interface ReviewSnapshot {
  items: Map<string, ReviewItem>;
  states: Map<string, ReviewState>;
  queue: ReviewQueue;
}

export async function loadReviewSnapshot(now = Date.now()): Promise<ReviewSnapshot> {
  const [annotations, cards, reviews] = await Promise.all([readAnnotations(), readStudyCards(), readReviewDocument()]);
  const list = collectReviewItems(annotations, cards);
  const states = new Map(reviews.states.map((state) => [state.key, state]));
  return {
    items: new Map(list.map((item) => [item.key, item])),
    states,
    queue: buildReviewQueue(list, states, now),
  };
}
