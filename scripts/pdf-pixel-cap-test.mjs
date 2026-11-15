// VW-10 验证：显示路径的位图像素上限。
// 直接复用 scripts/pdf-viewer-test.mjs 的 jsdom 挂载夹具（不改动原文件），
// 只把假页面的尺寸换成大页面 + 把 zoom 拉到 4，让上限真正生效。
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const source = readFileSync(join(ROOT, "scripts/pdf-viewer-test.mjs"), "utf8");

const injected = `
// ── VW-10：大页面 + 4 倍缩放时，位图像素必须被上限压住 ──
let zoomFn = null;
await render({ path: "/book.pdf", page: 1, registerZoom: (fn) => { zoomFn = fn; } });
await act(async () => { zoomFn?.(4); await tick(); });
const canvas = host.querySelector(".omi-pdf-canvas");
const px = canvas ? canvas.width * canvas.height : 0;
// 不封顶时：fit=(960-32)/2000=0.464，scale=0.464*4*dpr(1)=1.856 → 3713×5197 ≈ 19.3M
// 封顶后：scale=min(1.856, sqrt(6M/(2000*2800))=1.035) → 2071×2899 ≈ 6.0M
ok("4 倍缩放大页面的位图像素被上限压住", px > 0 && px <= 6_100_000, \`px=\${px} \${canvas?.width}x\${canvas?.height}\`);
ok("位图上限远低于不封顶时的 19.3M", px > 0 && px < 12_000_000, \`px=\${px}\`);
ok("CSS 显示尺寸不受像素上限影响", Number.parseFloat(canvas?.style?.width ?? "0") > 900, \`style.width=\${canvas?.style?.width}\`);

`;

let patched = source.replace('getViewport: ({ scale }) => ({ width: 800 * scale, height: 1000 * scale })',
  'getViewport: ({ scale }) => ({ width: 2000 * scale, height: 2800 * scale })');
if (patched === source) throw new Error("未能替换 fake page viewport —— pdf-viewer-test.mjs 结构变了");
// 🔴 生成的副本不在 scripts/ 下，`import.meta.url` 推不出项目根；
//    必须把 ROOT 固定成解析后的绝对路径，否则夹具读不到 src/viewers/PdfViewer.tsx。
const rootLine = 'const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");';
if (!patched.includes(rootLine)) throw new Error("找不到 ROOT 声明 —— pdf-viewer-test.mjs 结构变了");
patched = patched.replace(rootLine, () => `const ROOT = ${JSON.stringify(ROOT)};`);
// 🔴 锚点用**唯一标记**定位，不用卸载那行代码本身：
//    用代码本身做锚点时，被测文件里任何注释只要逐字提到它，
//    注入代码就会被塞进注释中间，报出来的错误还指向无关的行。
const anchor = '// ==== PDF-VIEWER-TEST-UNMOUNT-ANCHOR ====';
// 🔴 必须用**函数**形式替换：直接传字符串时，替换串里的 `$` + 反引号
//    会被当成"插入匹配前缀"的特殊模式，把被测文件里的注释与代码搅乱，
//    报出来的语法错误还指向完全无关的行。
patched = patched.replace(anchor, () => injected + anchor);
if (!patched.includes("UNMOUNT-ANCHOR")) throw new Error("未能找到卸载锚点 —— pdf-viewer-test.mjs 结构变了");
if (!patched.includes("VW-10")) throw new Error("未能注入 VW-10 断言 —— pdf-viewer-test.mjs 结构变了");

// 🔴 生成文件放 node_modules/.cache：既不在源码树里，裸导入
//    （typescript / react / jsdom）也能沿目录向上解析到项目的 node_modules。
const cacheRoot = join(ROOT, "node_modules", ".cache");
mkdirSync(cacheRoot, { recursive: true });
const dir = mkdtempSync(join(cacheRoot, "oneomi-pdf-pixel-cap-"));
const out = join(dir, "pdf-pixel-cap-test.generated.mjs");
try {
  writeFileSync(out, patched);
  console.log(`已生成临时测试 ${out}，开始跑：\n`);
  await import(`${pathToFileURL(out).href}?${Date.now()}`);
} finally {
  rmSync(dir, { recursive: true, force: true });
  // 清掉旧版本遗留在源码树里的生成文件
  rmSync(join(ROOT, "scripts/pdf-pixel-cap-test.generated.mjs"), { force: true });
}
