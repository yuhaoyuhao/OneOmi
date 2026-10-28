// headless Chrome 的启动、CDP 驱动与清理。
//
// 🔴 不用 puppeteer —— Omia 是要上架的产品，依赖越少越好。
//    Node 原生 WebSocket + fetch 足够，打法抄 Omni 的 bb-capture.mjs。
//
// 三条踩出来的规矩，一条都不能省：
//   ① 每次用独立临时 profile —— 否则撞 SingletonLock（用户自己的 Chrome 开着时必炸）
//   ② 拿到结果立刻 kill + 挂 exit 兜底 —— 否则 Chrome 不退出，进程越堆越多
//   ③ 连上先开 focus emulation —— 否则页面被当成后台，rAF 不跑、渲染卡死

import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** 探测顺序：Chrome → Brave → Edge；同一套真机渲染工具同时覆盖 macOS/Windows。 */
export const CHROME_PATHS = [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
  "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
  "C:/Program Files/BraveSoftware/Brave-Browser/Application/brave.exe",
  "C:/Program Files (x86)/BraveSoftware/Brave-Browser/Application/brave.exe",
  "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
  "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 让系统分配空闲端口，避免随机撞上本机已有服务后误把它当成 Chrome CDP。 */
async function findFreePort() {
  return await new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close();
        reject(new Error("无法取得浏览器调试端口"));
        return;
      }
      const port = address.port;
      server.close((error) => error ? reject(error) : resolve(port));
    });
  });
}

export function findChrome() {
  for (const p of CHROME_PATHS) if (existsSync(p)) return p;
  const e = new Error(
    `找不到浏览器。需要 Chrome / Brave / Edge 之一，找过这些位置:\n  ${CHROME_PATHS.join("\n  ")}`,
  );
  e.code = 3;
  throw e;
}

/** CDP 一问一答。 */
function rpc(ws, id, method, params, sessionId) {
  return new Promise((resolve, reject) => {
    const msg = { id, method, params: params || {} };
    if (sessionId) msg.sessionId = sessionId;
    const onMsg = (ev) => {
      let d;
      try { d = JSON.parse(ev.data); } catch { return; }
      if (d.id === id) {
        ws.removeEventListener("message", onMsg);
        d.error ? reject(new Error(d.error.message)) : resolve(d.result);
      }
    };
    ws.addEventListener("message", onMsg);
    ws.send(JSON.stringify(msg));
  });
}

export async function launch(url) {
  const bin = findChrome();
  const profile = mkdtempSync(join(tmpdir(), "omia-see-profile-"));
  const port = await findFreePort();

  const proc = spawn(bin, [
    "--headless=new",
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profile}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-extensions",
    "--hide-scrollbars",
    "--window-size=1440,900",
    // 🔴 下面四条一条都不能删（2026-08-07 在 M2 上实测踩到）：
    // 不禁掉的话 Chrome 一启动就拉起 GoogleUpdater 的 --wake / --wake-all / --crash-handler，
    // 在 SSH 这类无窗口会话里**整个挂死**（实测卡满 10 分钟、留下 31 个僵尸进程），
    // 而且症状极具误导性——看着像「headless 渲染不了」，其实渲染压根没开始。
    "--disable-background-networking",
    "--disable-component-update",
    "--disable-sync",
    "--no-service-autorun",
  ], { stdio: "ignore" });

  // ② 兜底：本进程无论怎么退，都别把 Chrome 留下
  const cleanup = () => {
    try { proc.kill("SIGKILL"); } catch { /* 已经没了 */ }
    try { rmSync(profile, { recursive: true, force: true }); } catch { /* 删不掉就算了 */ }
  };
  process.on("exit", cleanup);

  // 等调试端口起来（Chrome 冷启动一般 300ms~2s）
  let ver = null;
  for (let i = 0; i < 100; i++) {
    try { ver = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json(); break; }
    catch { await sleep(100); }
  }
  if (!ver) {
    cleanup();
    process.removeListener("exit", cleanup);
    const e = new Error(`浏览器起来了但 CDP 端口 ${port} 连不上`);
    e.code = 3;
    throw e;
  }

  const ws = new WebSocket(ver.webSocketDebuggerUrl);
  await new Promise((res, rej) => {
    ws.addEventListener("open", res);
    ws.addEventListener("error", rej);
  });

  let seq = 0;
  const next = () => ++seq;
  const { targetId } = await rpc(ws, next(), "Target.createTarget", { url: "about:blank" });
  const { sessionId } = await rpc(ws, next(), "Target.attachToTarget", { targetId, flatten: true });
  await rpc(ws, next(), "Page.enable", {}, sessionId);
  await rpc(ws, next(), "Runtime.enable", {}, sessionId);

  // ③ 关键：不开这个，页面被当成后台标签 —— rAF 不跑、setTimeout 被限速到 1 秒，
  //    pptx-preview / pdf.js 会卡在半路。不抢用户的窗口焦点。
  await rpc(ws, next(), "Emulation.setFocusEmulationEnabled", { enabled: true }, sessionId);

  const loaded = new Promise((res) => {
    const onMsg = (ev) => {
      let d;
      try { d = JSON.parse(ev.data); } catch { return; }
      if (d.method === "Page.loadEventFired" && d.sessionId === sessionId) {
        ws.removeEventListener("message", onMsg);
        res();
      }
    };
    ws.addEventListener("message", onMsg);
  });
  await rpc(ws, next(), "Page.navigate", { url }, sessionId);
  let loadTimer;
  try {
    await Promise.race([loaded, new Promise(resolve => { loadTimer = setTimeout(resolve, 20_000); })]);
  } finally {
    clearTimeout(loadTimer);
  }

  return {
    /** 本次用的临时 profile 目录 —— 暴露出来是为了测试能断言「这一个」被删了，
     *  而不是去数全局有几个（数全局会被别的并发测试搅乱，偶发假红）。 */
    profileDir: profile,
    async eval(expr) {
      const r = await rpc(ws, next(), "Runtime.evaluate", {
        expression: expr,
        awaitPromise: true,
        returnByValue: true,
      }, sessionId);
      // 页面里的异常必须浮上来 —— 吞掉的话会变成「返回 undefined，看着像成功」
      if (r.exceptionDetails) {
        throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
      }
      return r.result?.value;
    },
    /**
     * 改视口尺寸。
     * ⚠️ deviceScaleFactor 固定 1：清晰度由 screenshot 的 clip.scale=2 提供，
     * 两处都设 2 会叠成 4 倍，图大小直接翻四番。
     */
    async setViewport(w, h) {
      await rpc(ws, next(), "Emulation.setDeviceMetricsOverride", {
        width: w, height: h, deviceScaleFactor: 1, mobile: false,
      }, sessionId);
    },
    async viewport() {
      return await this.eval("({w: innerWidth, h: innerHeight})");
    },
    /**
     * 截图。传 clip（页面坐标 {x,y,width,height}）就只截那一块。
     *
     * 🔴 一定要传 clip：整个视口的截图会带上 viewer 自己的 loading 提示
     *（"正在打开 PPTX…" 那行），还可能截到半页。agent 要的是「那一页」，
     * 不是「浏览器窗口现在长什么样」。
     */
    async screenshot(clip) {
      const params = { format: "png", captureBeyondViewport: true };
      if (clip) params.clip = { ...clip, scale: clip.scale ?? 2 }; // 2x，超长流式文档可自适应降采样
      const { data } = await rpc(ws, next(), "Page.captureScreenshot", params, sessionId);
      return Buffer.from(data, "base64");
    },
    /**
     * 把当前页面打印成 PDF。
     * 用真浏览器排版 —— 出口要保真，CSS/中文字体/分页都交给它，
     * 比自己拼 jsPDF 靠谱得多。
     */
    async printPDF({ landscape = false, marginMm = 18 } = {}) {
      const mm2in = (mm) => mm / 25.4;
      const { data } = await rpc(ws, next(), "Page.printToPDF", {
        landscape,
        printBackground: true,      // 不打背景色的话设计稿会变白纸
        preferCSSPageSize: true,    // 页面自己声明了 @page 就听它的
        marginTop: mm2in(marginMm), marginBottom: mm2in(marginMm),
        marginLeft: mm2in(marginMm), marginRight: mm2in(marginMm),
      }, sessionId);
      return Buffer.from(data, "base64");
    },
    async close() {
      try { ws.close(); } catch { /* 已经断了 */ }
      try { proc.kill("SIGKILL"); } catch { /* 已经没了 */ }
      // 🔴 kill 完不能立刻删 profile —— Chrome 还没放开那些文件，rmSync 会失败
      //    并被 catch 吞掉，目录就留下了。等它真的退出再删，删不掉再重试两次。
      for (let i = 0; i < 3; i++) {
        await sleep(120);
        try { rmSync(profile, { recursive: true, force: true }); } catch { continue; }
        if (!existsSync(profile)) break;
      }
      process.removeListener("exit", cleanup);
    },
  };
}
