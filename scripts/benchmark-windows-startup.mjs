import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { performance } from "node:perf_hooks";
import { submitControlRequest } from "../cli/channel.mjs";

const [exe, report] = process.argv.slice(2);
mkdirSync(process.env.ONEOMI_HOME, { recursive: true });
const start = performance.now();
const app = spawn(exe, { cwd: dirname(exe), stdio: "ignore", windowsHide: false });
const exited = new Promise((_, reject) => {
  app.once("error", reject);
  app.once("exit", code => reject(new Error(`OneOmi exited before readiness (${code})`)));
});

try {
  // snapshot is served by the React workspace after the WebView starts.
  const response = await Promise.race([
    exited,
    submitControlRequest({ op: "snapshot" }, { timeout: 30_000 }),
  ]);
  const startupMs = performance.now() - start;
  if (!response.controls?.some(control => control.id === "editor.body")) {
    throw new Error("Startup response did not come from the initialized workspace");
  }
  writeFileSync(report, JSON.stringify({ startupMs, controls: response.controls.length }) + "\n");
  console.log(`BENCH_STARTUP ${report} ${startupMs.toFixed(1)}ms`);
} finally {
  if (app.pid && app.exitCode === null) {
    spawnSync("taskkill.exe", ["/PID", String(app.pid), "/T", "/F"], { stdio: "ignore" });
  }
}
