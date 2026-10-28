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
    lastStep: Math.max(0, Math.min(4, Math.floor(parsed.lastStep))),
  };
}

