import assert from "node:assert/strict";
import { createToolQueue } from "../cli/mcp/toolQueue.mjs";

const waitFor = async (label, predicate, timeoutMs = 2_000) => {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(`等待超时：${label}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

const serial = (name) => name.startsWith("control-");
const starts = [];
let active = 0;
let maxActive = 0;
let serialActive = 0;
let maxSerial = 0;

function controlledTask(name) {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const task = async () => {
    const isSerial = serial(name);
    active += 1;
    maxActive = Math.max(maxActive, active);
    if (isSerial) {
      serialActive += 1;
      maxSerial = Math.max(maxSerial, serialActive);
    }
    starts.push(name);
    try {
      await gate;
      return name;
    } finally {
      active -= 1;
      if (isSerial) serialActive -= 1;
    }
  };
  return { task, release: () => release() };
}

console.log("\nMCP tool queue\n");

// 四个 worker 可以同时工作，但控制工具始终只占一个串行槽位；排队的
// control-2 必须等 control-1 释放后再启动，并保持控制调用顺序。
const queue = createToolQueue({ maxWorkers: 4, maxPending: 64, isSerial: serial });
const first = controlledTask("control-1");
const second = controlledTask("control-2");
const parallel = [controlledTask("read-1"), controlledTask("read-2"), controlledTask("read-3")];
const firstPromise = queue.run("control-1", first.task);
const parallelPromises = parallel.map((item, index) => queue.run(`read-${index + 1}`, item.task));
await waitFor("四个 worker 启动", () => queue.stats().active === 4);
assert.equal(maxActive, 4);
assert.equal(maxSerial, 1);
const secondPromise = queue.run("control-2", second.task);
assert.equal(queue.stats().pending, 1);
assert.equal(starts.includes("control-2"), false);
first.release();
await waitFor("第二个控制任务启动", () => starts.includes("control-2"));
assert.ok(starts.indexOf("control-1") < starts.indexOf("control-2"));
assert.equal(maxSerial, 1);
second.release();
parallel.forEach((item) => item.release());
await Promise.all([firstPromise, secondPromise, ...parallelPromises]);
assert.equal(queue.stats().active, 0);
console.log("  ✓ 最多 4 个 worker，控制任务最多 1 个且 FIFO");

// 第一项占住唯一 worker 时，恰好允许 64 项排队，第 65 项明确拒绝。
const overflowQueue = createToolQueue({ maxWorkers: 1, maxPending: 64, isSerial: () => false });
const blocker = controlledTask("blocker");
const blockerPromise = overflowQueue.run("blocker", blocker.task);
await waitFor("overflow blocker 启动", () => overflowQueue.stats().active === 1);
const waiting = Array.from({ length: 64 }, (_, index) => overflowQueue.run(`waiting-${index}`, async () => index));
assert.equal(overflowQueue.stats().pending, 64);
await assert.rejects(
  overflowQueue.run("overflow", async () => "overflow"),
  (error) => error?.code === "tool-queue-full",
);
blocker.release();
await Promise.all([blockerPromise, ...waiting]);
assert.equal(overflowQueue.stats().active, 0);
console.log("  ✓ 等待队列超过 64 项会拒绝，不会继续 spawn");

// 任务异常也必须释放 worker，否则后续调用会永久卡在队列里。
const failureQueue = createToolQueue({ maxWorkers: 1, maxPending: 4, isSerial: () => false });
let followUpStarted = false;
const failed = failureQueue.run("failed", async () => { throw new Error("controlled failure"); });
const followUp = failureQueue.run("follow-up", async () => { followUpStarted = true; return "ok"; });
await assert.rejects(failed, /controlled failure/);
assert.equal(await followUp, "ok");
assert.equal(followUpStarted, true);
await waitFor("失败任务释放 worker", () => failureQueue.stats().active === 0);
assert.equal(failureQueue.stats().active, 0);
console.log("  ✓ 任务失败后释放 worker，后续任务仍可执行");

console.log("\n3 MCP queue checks passed\n");

