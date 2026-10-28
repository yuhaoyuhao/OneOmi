import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = join(fileURLToPath(new URL("..", import.meta.url)));
const CLI = join(ROOT, "cli");
const home = mkdtempSync(join(tmpdir(), "oneomi-cli-regression-"));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const env = { ...process.env, ONEOMI_HOME: home };
const tinyPng = "AQID";

function waitForClose(child, timeoutMs = 20_000) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };
    const timer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch {}
      finish(reject, new Error(`shot 子进程 ${timeoutMs}ms 内未退出`));
    }, timeoutMs);
    child.once("error", (error) => finish(reject, error));
    child.once("close", (code) => finish(resolve, code));
  });
}

async function testShotOutIsAFile() {
  const out = join(home, "nested", "capture.png");
  const child = spawn(process.execPath, [join(CLI, "shot.mjs"), "--out", out], { env });
  const requestPath = join(home, "agent-control-request.json");
  const timer = setInterval(() => {
    try {
      const request = JSON.parse(readFileSync(requestPath, "utf8"));
      if (!request?.id) return;
      writeFileSync(join(home, `agent-control-result-${request.id}.json`), JSON.stringify({
        id: request.id,
        ok: true,
        image: `data:image/png;base64,${tinyPng}`,
        context: { path: null, kind: "model3d", page: 1, pageCount: 1 },
      }));
      writeFileSync(requestPath, "{}");
    } catch {}
  }, 10);
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  let code;
  try {
    code = await waitForClose(child);
  } finally {
    clearInterval(timer);
    if (child.exitCode === null) {
      try { child.kill("SIGKILL"); } catch {}
    }
  }
  assert.equal(code, 0, stderr);
  const result = JSON.parse(stdout);
  assert.equal(result.path, out);
  assert.equal(statSync(out).isFile(), true);
}

function testLsRejectsZero() {
  writeFileSync(join(home, "sidebar.json"), JSON.stringify({ recent: [], folders: [], pinned: [] }));
  const result = spawnSync(process.execPath, [join(CLI, "ls.mjs"), "--limit", "0"], { env, encoding: "utf8" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /正整数/);
}

function testCliIsDeclaredAsAppResource() {
  const config = JSON.parse(readFileSync(join(ROOT, "src-tauri", "tauri.conf.json"), "utf8"));
  assert.equal(config.bundle?.resources?.["../cli/"], "cli/");
  for (const file of ["oneomi.mjs", "channel.mjs", "write.mjs", "chat.mjs", "mcp/server.mjs"]) {
    assert.equal(existsSync(join(CLI, file)), true, file);
  }
}

try {
  await testShotOutIsAFile();
  testLsRejectsZero();
  testCliIsDeclaredAsAppResource();
  console.log("CLI/native regression: 3 passed");
} finally {
  rmSync(home, { recursive: true, force: true });
}
