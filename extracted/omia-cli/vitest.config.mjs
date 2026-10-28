import { defineConfig } from "vitest/config";
import { resolve } from "node:path";
import { tmpdir } from "node:os";

// omia-see 的测试配置 —— 与根 vite.config.ts 完全隔离。
//
// 🔴 故意不去改根配置的 test.include：那是 app 构建与测试的中枢，
//    按 R0「不得改变任何已测好的旧功能」，动它就有风险。隔离一份零成本。
//
// 与根配置的三处差别，都是有意的：
//   environment: node —— 这里测的是纯 Node 逻辑（fs / http / 子进程），不需要 jsdom
//   无 setupFiles     —— 那份 setup 是给 React 组件测试用的
//   testTimeout 长    —— Task 4/6 要真起 headless Chrome，冷启动就要几秒
export default defineConfig({
  root: resolve(import.meta.dirname, "../.."),
  test: {
    environment: "node",
    globals: true,
    include: ["tools/omia-see/__tests__/**/*.test.mjs"],
    testTimeout: 120_000,
    hookTimeout: 60_000,
    // 🔴 测试文件必须串行。chrome.test.mjs 里有两条断言是比较「起浏览器前后的
    //    临时 profile 数 / GoogleUpdater 进程数」，并行跑时别的文件同时起 Chrome
    //    会把计数搅乱 → 偶发假失败（踩过一次：单独跑全过，整组跑挂一条）。
    //    代价很小：快测组本来就只有 chrome.test.mjs 起浏览器。
    fileParallelism: false,
    // 🔴 把测试的收件箱指到临时目录，**绝不能碰真实的 ~/.omia**。
    //    以前 chat.mjs 写死 HOME，测试只能往真实收件箱写夹具 —— 用户后台常驻的
    //    `omia watch` 见到新会话文件就派活，于是**跑一次测试就驱动一个在你机器上
    //    有完全权限的 agent**（2026-08-08 一天漏 4 次，骗到过至少 3 个 agent）。
    //    必须在这儿设：ESM 的 import 是提升的，测试文件里再赋值已经晚了。
    env: { OMIA_HOME: resolve(tmpdir(), "omia-test-home") },
  },
});
