const ONBOARDING_FILE = "onboarding.json";
const ONBOARDING_VERSION = 1 as const;

export type OnboardingState = {
  version: typeof ONBOARDING_VERSION;
  completed: boolean;
  skipped: boolean;
  lastStep: number;
};

export const EMPTY_ONBOARDING: OnboardingState = {
  version: ONBOARDING_VERSION,
  completed: false,
  skipped: false,
  lastStep: 0,
};

export { ONBOARDING_FILE };

export function parseOnboarding(raw: string | null | undefined): OnboardingState {
  if (!raw || !raw.trim()) return EMPTY_ONBOARDING;
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)
    || !("version" in parsed) || parsed.version !== ONBOARDING_VERSION
    || !("completed" in parsed) || typeof parsed.completed !== "boolean"
    || !("skipped" in parsed) || typeof parsed.skipped !== "boolean"
    || !("lastStep" in parsed) || typeof parsed.lastStep !== "number" || !Number.isFinite(parsed.lastStep)) {
    throw new Error("onboarding.json 格式不受支持");
  }
  return {
    version: ONBOARDING_VERSION,
    completed: parsed.completed,
    skipped: parsed.skipped,
    lastStep: Math.max(0, Math.min(FIRST_RUN_STEPS.length, Math.floor(parsed.lastStep))),
  };
}

/**
 * 首次使用的四步路径（2.0 H10）：读一篇、划一句、问一次、复习一张。
 * lastStep 是已经走过（做完或跳过）的步数，0–4；4 表示四步都走过。
 */
export const FIRST_RUN_STEPS = [
  { id: "read", title: "读一篇", detail: "打开示例，读完第一节" },
  { id: "mark", title: "划一句", detail: "选中一句话，存成思考卡片" },
  { id: "ask", title: "问一次", detail: "对这篇文档提一个问题" },
  { id: "review", title: "复习一张", detail: "凭记忆回想刚才的卡片" },
] as const;

export type FirstRunStepId = (typeof FIRST_RUN_STEPS)[number]["id"];

/** 从本机数据读出的练习进展：示例上有没有标注、卡片、对话与复习记录。 */
export interface PracticeSignals {
  marked: boolean;
  carded: boolean;
  asked: boolean;
  reviewed: boolean;
}

export const NO_SIGNALS: PracticeSignals = { marked: false, carded: false, asked: false, reviewed: false };

/**
 * 当前停在哪一步：按顺序找第一步既没做到、也没跳过的。
 * 做到后面的事等于走过前面的步：划了线说明读过，复习过说明有卡片。
 */
export function practiceStep(lastStep: number, signals: PracticeSignals): number {
  const done = [
    lastStep >= 1 || signals.marked,
    lastStep >= 2 || signals.marked,
    lastStep >= 3 || signals.asked,
    lastStep >= 4 || signals.reviewed,
  ];
  const next = done.findIndex((value) => !value);
  return next < 0 ? FIRST_RUN_STEPS.length : next;
}

/** 练习条上的说明：写明这一步要做的动作。 */
export function practiceInstruction(step: number, signals: PracticeSignals, canAsk: boolean): string {
  switch (FIRST_RUN_STEPS[step]?.id) {
    case "read":
      return "先读完示例的第一节。读完后点「读完了」。";
    case "mark":
      return "选中正文里的一句话，在工具条上点「思考卡片」，写下你的理解后保存。";
    case "ask":
      return canAsk
        ? "点「问这篇文档」，问一个关于这篇文档的问题。回答会标出引用的原文。没有配置模型时可以跳过。"
        : "在右栏的「对话」里问一个关于这篇文档的问题。没有配置模型时可以跳过。";
    case "review":
      return signals.carded
        ? "点「开始复习」，凭记忆回想被遮住的摘录，点「显示」核对，再选「记得」「模糊」或「忘了」。"
        : "复习只包含思考卡片。先在划线上点「转为思考卡片」，再点「开始复习」。";
    default:
      return "四步都完成了。打开自己的文件，用同样的方式阅读。";
  }
}

