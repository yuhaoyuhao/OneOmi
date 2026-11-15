import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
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

  const signalMarker = join(home, "watch-signal-orphan");
  const mockBin = join(home, "mock-bin");
  mkdirSync(mockBin, { recursive: true });
  const mockAgent = join(mockBin, "mcode");
  const agentPidFile = join(home, "agent-pid");
  writeFileSync(mockAgent, `#!/bin/sh
echo $$ > ${JSON.stringify(agentPidFile)}
trap '' TERM
( trap '' TERM; sleep 4; touch ${JSON.stringify(signalMarker)} ) >/dev/null 2>&1 &
sleep 20
`);
  chmodSync(mockAgent, 0o755);
  const watch = spawn(process.execPath, [
    fileURLToPath(new URL("../cli/oneomi.mjs", import.meta.url)),
    "watch", "--agent", "minimax",
  ], {
    env: {
      ...process.env,
      ONEOMI_HOME: home,
      ONEOMI_AGENT_TIMEOUT_MS: "60",
      PATH: `${mockBin}:${process.env.PATH ?? ""}`,
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let watchErr = "";
  watch.stderr.on("data", (chunk) => { watchErr += String(chunk); });
  const onlineDeadline = Date.now() + 8_000;
  while (Date.now() < onlineDeadline && !existsSync(join(home, "agent-online.json"))) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  writeFileSync(join(home, "chat-user-signal-case.jsonl"), JSON.stringify({
    role: "user",
    at: new Date().toISOString(),
    text: "long running task",
    context: { path: null },
  }) + "\n");
  const busyDeadline = Date.now() + 8_000;
  while (Date.now() < busyDeadline && !existsSync(join(home, "agent-busy.json"))) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(existsSync(join(home, "agent-busy.json")), true, `agent 未开始派活：${watchErr}`);
  const signalSent = watch.kill("SIGTERM");
  const exitInfo = await new Promise((resolve) => watch.once("exit", (code, signal) => resolve({ code, signal })));
  await new Promise((resolve) => setTimeout(resolve, 4_800));
  const agentPid = existsSync(agentPidFile) ? Number(readFileSync(agentPidFile, "utf8").trim()) : null;
  let agentAlive = false;
  try { if (agentPid) process.kill(agentPid, 0); agentAlive = Boolean(agentPid); } catch {}
  assert.equal(existsSync(signalMarker), false,
    `watch 退出后 agent 进程组仍在运行（pid=${agentPid ?? "?"}，alive=${agentAlive}，sent=${signalSent}，exit=${JSON.stringify(exitInfo)}，stderr=${watchErr.slice(-200)}）`);
  assert.equal(existsSync(join(home, "agent-online.json")), false, "watch 退出后心跳未清理");
  assert.equal(existsSync(join(home, "agent-busy.json")), false, "watch 退出后 BUSY 未清理");
  console.log("CLI agent timeout regression: passed");
} finally {
  rmSync(home, { recursive: true, force: true });
}
