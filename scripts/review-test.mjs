// 间隔复习（2.0 B4、B5、B12）：调度规则、卡片与复习记录存储、复习界面。
// 存储用内存里的假 app-data，按文件指纹做与真实后端相同的写入冲突检查。
import { createHash } from "node:crypto";
import React, { act } from "react";
import { createChecks, installDom, loadTs } from "./lib/harness.mjs";

const { ok, finish } = createChecks();

const DAY = 24 * 60 * 60 * 1000;
const schedule = loadTs("src/lib/reviewSchedule.ts");
const { scheduleReview, buildReviewQueue, formatInterval, previewIntervals, startOfLocalDay, NEW_CARDS_PER_DAY } = schedule;

console.log("\n调度规则\n");
const t0 = new Date(2026, 10, 18, 21, 0, 0).getTime();
const firstGood = scheduleReview(null, "a:1", "good", t0);
ok("新卡记得：1 天后", firstGood.intervalDays === 1 && firstGood.due === t0 + DAY && firstGood.reps === 1);
const secondGood = scheduleReview(firstGood, "a:1", "good", t0 + DAY);
ok("第二次记得：6 天后", secondGood.intervalDays === 6 && secondGood.reps === 2);
const thirdGood = scheduleReview(secondGood, "a:1", "good", t0 + 7 * DAY);
ok("第三次记得：间隔乘以难度系数", thirdGood.intervalDays === Math.round(6 * 2.5));
const lapse = scheduleReview(thirdGood, "a:1", "again", t0 + 30 * DAY);
ok("忘了：10 分钟后重学，连续次数清零，遗忘次数加一", lapse.intervalDays === 0 && lapse.reps === 0 && lapse.lapses === 1 && lapse.due === t0 + 30 * DAY + 10 * 60 * 1000);
ok("忘了：难度系数降 0.2", lapse.ease === 2.3);
ok("新卡忘了不算遗忘", scheduleReview(null, "a:2", "again", t0).lapses === 0);
const hard = scheduleReview(secondGood, "a:1", "hard", t0 + 7 * DAY);
ok("模糊：间隔按 1.2 倍增长，至少加一天", hard.intervalDays === 7 && hard.ease === 2.35);
let floor = null;
for (let i = 0; i < 20; i += 1) floor = scheduleReview(floor, "a:3", "again", t0);
ok("难度系数不低于 1.3", floor.ease === 1.3);
ok("首次复习时间保留", scheduleReview(firstGood, "a:1", "hard", t0 + DAY).firstReviewedAt === t0);
ok("间隔文字", formatInterval(10 * 60 * 1000) === "10 分钟" && formatInterval(6 * DAY) === "6 天" && formatInterval(60 * DAY) === "2 个月" && formatInterval(400 * DAY) === "1.1 年");
const preview = previewIntervals(null, t0);
ok("按钮提示：忘了 10 分钟、模糊 1 天、记得 1 天", preview.again === "10 分钟" && preview.hard === "1 天" && preview.good === "1 天");

console.log("\n今日队列\n");
const morning = new Date(2026, 10, 19, 8, 0, 0).getTime();
const states = new Map([
  ["a:due-late", { ...firstGood, key: "a:due-late", due: morning + 10 * 60 * 60 * 1000 }],
  ["a:due-early", { ...firstGood, key: "a:due-early", due: morning - DAY }],
  ["a:future", { ...firstGood, key: "a:future", due: morning + 3 * DAY }],
]);
const items = [
  { key: "a:due-late", createdAt: 1 },
  { key: "a:due-early", createdAt: 2 },
  { key: "a:future", createdAt: 3 },
  ...Array.from({ length: 25 }, (_, index) => ({ key: `c:new-${String(index).padStart(2, "0")}`, createdAt: 100 + index })),
];
const queue = buildReviewQueue(items, states, morning);
ok("今天结束前到期的都算今天，最早到期的在前", queue.due.join(",") === "a:due-early,a:due-late");
ok("未来到期的不进队列", !queue.due.includes("a:future"));
ok("新卡受每日上限约束，最早创建的在前", queue.fresh.length === NEW_CARDS_PER_DAY && queue.fresh[0] === "c:new-00" && queue.freshRemaining === 5);
const introduced = new Map(states);
for (let i = 0; i < 5; i += 1) introduced.set(`c:new-${String(i).padStart(2, "0")}`, { ...firstGood, key: `c:new-${i}`, firstReviewedAt: startOfLocalDay(morning) + 1000, lastReviewedAt: startOfLocalDay(morning) + 1000, due: morning + 5 * DAY });
const afterIntro = buildReviewQueue(items, introduced, morning);
ok("今天已引入的新卡占用名额", afterIntro.fresh.length === NEW_CARDS_PER_DAY - 5 && afterIntro.reviewedToday === 5);

console.log("\n卡片与复习记录存储\n");
const files = new Map();
const fingerprint = (content) => createHash("sha256").update(content).digest("hex");
const fakeApi = {
  readAppData: async (name) => {
    const content = files.has(name) ? files.get(name) : null;
    return { name, content, fingerprint: content === null ? undefined : fingerprint(content), exists: content !== null };
  },
  writeAppData: async (name, content, expected) => {
    const current = files.has(name) ? files.get(name) : null;
    if (expected !== undefined && expected !== null && expected !== (current === null ? "" : fingerprint(current))) {
      throw new Error("数据已被其他操作修改，请重新加载后重试");
    }
    files.set(name, content);
    return { name, bytes: content.length, fingerprint: fingerprint(content), snapshot: null };
  },
};
const loadStudy = () => loadTs("src/lib/studyCards.ts", {
  "./jsonStore": loadTs("src/lib/jsonStore.ts", { "./api": { api: fakeApi } }),
  "./storageValidators": loadTs("src/lib/storageValidators.ts"),
  "./reviewSchedule": schedule,
});
const study = loadStudy();
let notified = 0;
study.subscribeStudy(() => { notified += 1; });
const source = { path: "/docs/灯塔.md", quote: "灯塔用闪光周期区分航道", start: 3, end: 14, prefix: "前文", suffix: "后文", heading: "航标" };
const { created, skipped } = await study.createStudyCards([
  { front: "灯塔怎么区分航道？", back: "闪光周期", source, origin: "flashcard", originId: "gen:1" },
  { front: "雾天怎么办？", back: "雾笛", origin: "quiz", originId: "quiz:1" },
]);
ok("批量新建卡片", created.length === 2 && skipped === 0 && JSON.parse(files.get("cards.json")).cards.length === 2);
ok("写盘后通知监听者", notified === 1);
const again = await study.createStudyCards([{ front: "重复", back: "x", origin: "flashcard", originId: "gen:1" }]);
ok("同一 originId 只建一次", again.created.length === 0 && again.skipped === 1 && JSON.parse(files.get("cards.json")).cards.length === 2);
let rejected = null;
try { await study.createStudyCards([{ front: "好", back: "", origin: "quiz" }, { front: "  ", back: "空", origin: "quiz" }]); } catch (error) { rejected = error; }
ok("有一张不合格时整批不写", rejected instanceof study.StudyStorageError && JSON.parse(files.get("cards.json")).cards.length === 2);
const cardKey = `c:${created[0].id}`;
const state1 = await study.recordReview(cardKey, "good", t0);
const state2 = await study.recordReview(cardKey, "good", t0 + DAY);
ok("自评写入 reviews.json", JSON.parse(files.get("reviews.json")).states.length === 1 && state2.intervalDays === 6 && state1.intervalDays === 1);
ok("流水按次记录", JSON.parse(files.get("reviews.json")).log.map((entry) => entry.rating).join(",") === "good,good");
const restarted = loadStudy();
const reread = await restarted.readReviewDocument();
ok("重新加载模块后复习记录还在", reread.states[0].key === cardKey && reread.states[0].intervalDays === 6 && reread.states[0].reps === 2);
ok("重新加载模块后卡片还在", (await restarted.readStudyCards()).some((card) => card.id === created[0].id && card.source?.quote === source.quote));
let badKey = null;
try { await study.recordReview("x:1", "good"); } catch (error) { badKey = error; }
ok("拒绝未知前缀的 key", badKey instanceof study.StudyStorageError);
ok("删除独立卡片同时删掉它的复习状态", await study.deleteStudyCard(created[0].id) && JSON.parse(files.get("reviews.json")).states.length === 0);
files.set("reviews.json", "   ");
let blank = null;
try { await study.recordReview(`c:${created[1].id}`, "good"); } catch (error) { blank = error; }
ok("空白的 reviews.json 拒绝覆盖", blank instanceof study.StudyStorageError && files.get("reviews.json") === "   ");
files.set("reviews.json", JSON.stringify({ version: 1, states: [{ key: "a:1", due: 1, intervalDays: 1, ease: 9, reps: 1, lapses: 0, firstReviewedAt: 1, lastReviewedAt: 1 }], log: [] }));
let invalid = null;
try { await study.readReviewDocument(); } catch (error) { invalid = error; }
ok("难度系数越界时拒绝读入", invalid instanceof study.StudyStorageError);
files.delete("reviews.json");

console.log("\n理解检查转卡片\n");
const { cardFromCheck } = loadTs("src/lib/cardSources.ts", {
  "./evidenceSource": loadTs("src/lib/evidenceSource.ts"),
});
const evidence = { id: "ev-1", docId: "d", docHash: "a".repeat(64), extractionVersion: "v1", fileName: "灯塔.md", section: "航标", page: null, text: "灯塔用闪光周期区分不同航道。", sourceKind: "unlabeled", role: "currentClaim", path: "/docs/灯塔.md", start: 10, end: 24, quote: "灯塔用闪光周期区分不同航道。", prefix: "", suffix: "" };
const evidenceById = new Map([["ev-1", evidence]]);
ok("理解正确的不转", cardFromCheck({ kind: "correct", text: "对", sources: [], suggestion: "" }, "check:r#0", evidenceById) === null);
const checkCard = cardFromCheck({ kind: "misread", text: "你把闪光当成了照明", sources: [{ evidenceId: "ev-1", exactQuote: "闪光周期" }], suggestion: "重读航标一节" }, "check:r#1", evidenceById);
ok("误读转成问答卡：正面是问题", checkCard.front.startsWith("【可能误读】你把闪光当成了照明") && checkCard.front.endsWith("原文是怎么说的？"));
ok("背面是原文出处和建议", checkCard.back.includes("「闪光周期」——灯塔.md · 航标") && checkCard.back.includes("建议：重读航标一节"));
ok("出处定位到引文", checkCard.source.quote === "闪光周期" && checkCard.source.start === 13 && checkCard.origin === "check" && checkCard.originId === "check:r#1");
const noSource = cardFromCheck({ kind: "unsupported", text: "材料没有提到", sources: [{ evidenceId: "gone", exactQuote: "x" }], suggestion: "" }, "check:r#2", evidenceById);
ok("找不到证据时不带出处，背面写明", noSource.source === undefined && noSource.back === "这条检查没有给出原文出处。");

console.log("\n复习界面\n");
const dom = installDom({
  html: "<!doctype html><html><body><div id='root'></div></body></html>",
  globals: ["HTMLButtonElement", "KeyboardEvent", "Event"],
});
dom.window.requestAnimationFrame = (callback) => setTimeout(callback, 0);
const { createRoot } = await import("react-dom/client");
files.clear();
const annotations = [
  { id: "n1", path: "/docs/灯塔.md", quote: "雾天改用雾笛", start: 20, end: 26, prefix: "灯塔在晴天闪光。", suffix: "提示船只。", note: "雾天的替代方案", isCard: true, color: "card", createdAt: 10, updatedAt: 10 },
  { id: "n2", path: "/docs/灯塔.md", quote: "普通划线", start: 30, end: 34, prefix: "", suffix: "", note: "", isCard: false, color: "yellow", createdAt: 11, updatedAt: 11 },
];
const uiStudy = loadStudy();
await uiStudy.createStudyCards([{ front: "灯塔怎么区分航道？", back: "闪光周期", source, origin: "flashcard", originId: "gen:ui" }]);
const reviewItems = loadTs("src/lib/reviewItems.ts", {
  "./annotations": { readAnnotations: async () => annotations.map((item) => ({ ...item })) },
  "./reviewSchedule": schedule,
  "./studyCards": uiStudy,
});
ok("只有 isCard 的标注进入复习", reviewItems.collectReviewItems(annotations, []).map((item) => item.key).join(",") === "a:n1");
ok("前后文截断并加省略号", schedule.recallContext("x".repeat(100), "y".repeat(100), 10).before === `…${"x".repeat(10)}`);
const opened = [];
const { ReviewSession } = loadTs("src/components/ReviewSession.tsx", {
  "../lib/readingAi": { sourceFromAnnotation: (annotation) => ({ path: annotation.path, quote: annotation.quote, start: annotation.start, end: annotation.end, prefix: annotation.prefix, suffix: annotation.suffix, heading: "", annotationId: annotation.id }) },
  "../lib/reviewItems": reviewItems,
  "../lib/reviewSchedule": schedule,
  "../lib/studyCards": uiStudy,
  "../lib/useFocusTrap": loadTs("src/lib/useFocusTrap.ts"),
});
let closed = 0;
const root = createRoot(document.getElementById("root"));
await act(async () => {
  root.render(React.createElement(ReviewSession, { onClose: () => { closed += 1; }, onOpenSource: async (value) => { opened.push(value); return true; } }));
});
await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
const text = () => document.querySelector(".omi-review").textContent;
ok("队列：一张标注卡、一张闪卡", document.querySelector(".omi-review-progress")?.textContent === "1 / 2");
ok("标注卡正面遮住摘录，露出前后文与想法", !text().includes("雾天改用雾笛") && text().includes("灯塔在晴天闪光。") && text().includes("雾天的替代方案") && document.querySelector(".omi-review-mask") !== null);
ok("显示前没有自评按钮", document.querySelectorAll(".omi-review-rate").length === 0);
await act(async () => { window.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: " ", bubbles: true })); });
ok("空格显示摘录", text().includes("雾天改用雾笛") && document.querySelectorAll(".omi-review-rate").length === 3);
ok("按钮显示下次复习时间", document.querySelector(".omi-review-rate.is-good")?.textContent.includes("1 天后"));
await act(async () => { document.querySelector(".omi-review-source").click(); });
ok("回到原文传出标注出处", opened[0]?.annotationId === "n1");
await act(async () => { window.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "1", bubbles: true })); });
await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
ok("忘了：写入记录，卡片排到末尾", JSON.parse(files.get("reviews.json")).states[0].key === "a:n1" && document.querySelector(".omi-review-progress")?.textContent === "2 / 3");
ok("闪卡正面只显示问题", text().includes("灯塔怎么区分航道？") && !text().includes("闪光周期"));
await act(async () => { document.querySelector(".omi-review-mask").click(); });
await act(async () => { document.querySelector(".omi-review-rate.is-good").click(); });
await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
ok("重学的卡在末尾再出现", document.querySelector(".omi-review-progress")?.textContent === "3 / 3" && text().includes("灯塔在晴天闪光。"));
await act(async () => { document.querySelector(".omi-review-mask").click(); });
await act(async () => { document.querySelector(".omi-review-rate.is-hard").click(); });
await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
ok("完成后显示统计", text().includes("今天的复习完成了") && text().includes("记得 1，模糊 1，忘了 1"));
const saved = JSON.parse(files.get("reviews.json"));
ok("三次自评都写盘", saved.log.length === 3 && saved.states.length === 2);
await act(async () => { root.unmount(); });

const emptyRoot = createRoot(document.getElementById("root"));
const emptyItems = loadTs("src/lib/reviewItems.ts", {
  "./annotations": { readAnnotations: async () => [] },
  "./reviewSchedule": schedule,
  "./studyCards": { readStudyCards: async () => [], readReviewDocument: async () => ({ version: 1, states: [], log: [] }) },
});
const { ReviewSession: EmptySession } = loadTs("src/components/ReviewSession.tsx", {
  "../lib/readingAi": { sourceFromAnnotation: () => null },
  "../lib/reviewItems": emptyItems,
  "../lib/reviewSchedule": schedule,
  "../lib/studyCards": uiStudy,
  "../lib/useFocusTrap": loadTs("src/lib/useFocusTrap.ts"),
});
await act(async () => { emptyRoot.render(React.createElement(EmptySession, { onClose: () => { closed += 1; }, onOpenSource: async () => true })); });
await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
ok("没有卡片时说明怎么加入复习", document.querySelector(".omi-review").textContent.includes("今天没有要复习的卡片"));
await act(async () => { document.body.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
ok("Esc 关闭", closed === 1);
await act(async () => { emptyRoot.unmount(); });

finish();
