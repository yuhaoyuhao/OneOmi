import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

if (process.platform === "win32") {
  console.log("CLI agent timeout regression: skipped on Windows");
  process.exit(0);
}

const home = mkdtempSync(join(tmpdir(), "oneomi-agent-timeout-"));
const marker = join(home, "orphan-was-alive");
process.env.ONEOMI_HOME = home;
process.env.ONEOMI_AGENT_TIMEOUT_MS = "0.05";

try {
  const { dispatch } = await import("../cli/chat.mjs");
  const { BUSY_FILE } = await import("../cli/channel.mjs");
  // 子 shell 忽略 SIGTERM，只有真正的进程组 SIGKILL 才能阻止它写 marker。
  const command = `(trap '' TERM; sleep 3.5; touch ${JSON.stringify(marker)}) >/dev/null 2>&1 & sleep 10`;
  const resultPromise = dispatch(command, { ask: "timeout regression" });
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(existsSync(BUSY_FILE), true, "超时等待 SIGKILL 期间不能提前清 BUSY");
  const result = await resultPromise;
  assert.equal(result.code, 124);
  assert.equal(existsSync(BUSY_FILE), false, "进程组终止后 BUSY 应释放");
  await new Promise((resolve) => setTimeout(resolve, 4_200));
  assert.equal(existsSync(marker), false, "超时后 shell 后代仍在运行");
  console.log("CLI agent timeout regression: passed");
} finally {
  rmSync(home, { recursive: true, force: true });
}
