/** Agent 请求的宿主端：把「打开文件 / 跳页 / 格式转换」暴露给 agentChannel。
 *
 * 为什么存在：这些处理逻辑原来挂在 App.tsx 的一个 useEffect 里，生命周期
 * 跟着 React 渲染走，于是出过「令牌随 openPath 变化而重置」的事故
 * （见 BUGFIXES.md）。现在令牌是本模块的模块级常量，处理器只依赖
 * installAgentHost 收到的两个回调，与渲染无关。
 *
 * window 钩子只剩一个理由：agentChannel 与 HTML 预览的 sandbox 约定要经过
 * 它们。每个钩子都必须先过令牌校验 —— iframe/第三方脚本能碰到 window，
 * 但拿不到令牌。
 */

import { api } from "./api";
import { extractDocument } from "./documentExtraction";
import { makeGlb } from "./glb";

export interface AgentHostDeps {
  open(path: string): Promise<boolean>;
  goto(page: number): void | Promise<void>;
  authorize?(paths: string[], access: "read" | "read-write"): Promise<boolean>;
}

export interface AppRequest {
  op?: string;
  from?: string;
  to?: string;
  out?: string;
  page?: number;
  [key: string]: unknown;
}

type TokenWindow = Window & { __oneomiToken?: string };

function ensureToken(): string {
  const w = window as TokenWindow;
  // 🔴 令牌必须终身不变：已有就复用，不重建。
  if (!w.__oneomiToken) {
    w.__oneomiToken = Math.random().toString(36).slice(2) + Date.now().toString(36);
  }
  return w.__oneomiToken;
}

/** 模块加载时就生成：任何 effect 运行前令牌已经存在，不存在「还没挂上」的窗口。 */
const TOKEN: string = typeof window === "undefined" ? "" : ensureToken();

export function agentToken(): string {
  return TOKEN;
}

function requireToken(token?: string) {
  if (token !== TOKEN) throw new Error("内部调用令牌不匹配");
}

async function authorizePaths(
  deps: AgentHostDeps,
  paths: string[],
  access: "read" | "read-write",
): Promise<boolean> {
  if (!deps.authorize) return true;
  return deps.authorize(paths, access);
}

/** 把宿主能力挂到 window。返回卸载函数，只会撤掉自己装的那一组钩子。 */
export function installAgentHost(deps: AgentHostDeps): () => void {
  const w = window as any;
  const open = async (path: string, token?: string) => {
    requireToken(token);
    try {
      if (!await authorizePaths(deps, [path], "read")) return false;
      return await deps.open(path);
    } catch { return false; }
  };
  const goto = (page: number, token?: string) => {
    requireToken(token);
    return deps.goto(page);
  };
  const appRequest = async (req: AppRequest, token?: string) => {
    requireToken(token);
    return handleAppRequest(deps, req);
  };
  w.__oneomiOpen = open;
  w.__oneomiGoto = goto;
  w.__oneomiAppRequest = appRequest;
  return () => {
    if (w.__oneomiOpen === open) delete w.__oneomiOpen;
    if (w.__oneomiGoto === goto) delete w.__oneomiGoto;
    if (w.__oneomiAppRequest === appRequest) delete w.__oneomiAppRequest;
  };
}

async function handleAppRequest(deps: AgentHostDeps, req: AppRequest): Promise<boolean> {
  if (req.op === "goto") {
    try {
      await deps.goto(typeof req.page === "number" ? req.page : 1);
      return true;
    } catch (error) {
      await api.writeDebugLog(`goto 失败：${String(error)}`);
      return false;
    }
  }
  if (req.op === "convert-cad") {
    try {
      const paths = [String(req.from), String(req.out)];
      if (!await authorizePaths(deps, paths, "read-write")) {
        await api.writeDebugLog(`convert-cad 被拒绝：路径未经用户授权：${paths.join(" -> ")}`);
        return false;
      }
      await convertCadToGlb(paths[0], paths[1]);
      return true;
    } catch (e) {
      await api.writeDebugLog(`convert-cad 失败: ${String(e)}`);
      return false;
    }
  }
  if (req.op === "convert") {
    try {
      const paths = [String(req.from), String(req.out)];
      if (!await authorizePaths(deps, paths, "read-write")) {
        await api.writeDebugLog(`convert 被拒绝：路径未经用户授权：${paths.join(" -> ")}`);
        return false;
      }
      return await viewerConvert(paths[0], String(req.to), paths[1]);
    } catch (e) {
      await api.writeDebugLog(`convert 失败: ${String(e)}`);
      return false;
    }
  }
  await api.writeDebugLog(`未支持的应用请求: ${JSON.stringify(req)}`);
  return false;
}

function base64ToBytes(base64: string): Uint8Array {
  const text = atob(base64);
  const bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i);
  return bytes;
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

/** STEP/BREP → glb：走 OCCT 三角化，与预览同一条管线。 */
async function convertCadToGlb(from: string, out: string): Promise<void> {
  const r = await api.convertCad(from, "balanced");
  const gltfText = atob((await api.readBinaryFile(r.gltf)).base64);
  const bin = base64ToBytes((await api.readBinaryFile(r.bin)).base64);
  const glb = makeGlb(gltfText, bin);
  // 走命令落盘：扩展名白名单在 Rust 侧查，不是前端说要写哪就写哪
  await api.writeOutput(out, bytesToBase64(glb));
}

/** 需要 viewer 解析结果的转换：docx/pptx/xlsx/pdf 之间的文本与结构导出。
 *
 * 🔴 走 Rust 的 extract_document（解包 + 抽文字），再拼成目标格式。
 *    这条路径不重排版 —— 转换结果与用户眼前看到的排版**不保证一致**，
 *    要保真排版得走 oneomi convert --to pdf（走浏览器打印）。
 *
 * 🔴 两种情况必须失败而不是「写点东西再说」：
 *    · 没有可导出的内容（xlsx 索引只有 {kind,unit,pageCount,sheets}，
 *      没有 pages/paragraphs/text）—— 写 0 字节再回 true，
 *      等于告诉调用方转好了，而对方拿到的是空文件；
 *    · 目标格式不支持 —— 偷偷把扩展名换成 .txt 再倒一份 JSON，
 *      用户要的是 pdf，拿到的是个 .txt，而且 CLI 还会报 out: x.pdf。
 *    两者都抛错，由调用方转成 false 并写进调试日志。
 */
export async function viewerConvert(from: string, to: string, out: string): Promise<boolean> {
  const doc = from.toLowerCase().endsWith(".pdf") ? await pdfAsPagedDoc(from) : await api.extractViewText(from);
  const kind = doc?.kind ?? "text";

  let body = "";
  const ext = to.toLowerCase().replace(/^\./, "");

  if (ext === "md") {
    if (kind === "paged" && doc.pages) {
      body = doc.pages
        .map((pg: any, i: number) => `## 第 ${i + 1} 页\n\n${(pg.text ?? []).join("\n\n")}`)
        .join("\n\n");
    } else if (doc.paragraphs) {
      body = doc.paragraphs
        .map((par: any) => {
          const h = par.heading ? "#".repeat(Math.min(6, par.heading + 1)) + " " : "";
          return h + (par.text ?? "");
        })
        .join("\n\n");
    } else {
      body = doc.text ?? "";
    }
  } else if (ext === "txt") {
    if (doc.pages) body = doc.pages.flatMap((pg: any) => pg.text ?? []).join("\n\n");
    else if (doc.paragraphs) body = doc.paragraphs.map((par: any) => par.text ?? "").join("\n\n");
    else body = doc.text ?? "";
  } else if (ext === "json") {
    body = JSON.stringify(doc, null, 2);
  } else if (ext === "csv") {
    if (doc.pages) {
      body = doc.pages
        .map((pg: any) => (pg.text ?? []).map((t: string) => csvCell(t)).join(","))
        .join("\n");
    } else if (doc.paragraphs) {
      body = doc.paragraphs.map((par: any) => csvCell(par.text ?? "")).join("\n");
    } else if (doc.text) {
      body = doc.text.split(/\r?\n/).map((line: string) => csvCell(line)).join("\n");
    }
  } else {
    throw new Error(`不支持的转换目标：.${ext || "(无扩展名)"}；可用：.md .txt .json .csv`);
  }

  // 🔴 空内容不写盘、更不报成功。JSON 目标例外：结构本身就是内容。
  if (ext !== "json" && !body.trim()) {
    throw new Error(`源文件没有可导出的文本内容（${kind}），未写出任何文件`);
  }

  // 编码成 base64 交给 Rust 落盘（扩展名白名单在那边查）
  const target = out.endsWith(`.${ext}`) ? out : `${out}.${ext}`;
  await api.writeOutput(target, bytesToBase64(new TextEncoder().encode(body)));
  return true;
}

/** PDF 没有 Rust 侧的解包器，走与知识库相同的 pdf.js 全文提取（扫描页会 OCR）。 */
async function pdfAsPagedDoc(path: string) {
  const { document } = await extractDocument(path);
  const status = document.status.kind;
  if (status === "unsupported" || status === "failed") {
    throw new Error(`PDF 无法提取文字（${status}）`);
  }
  const pages = document.pages.map(page => ({ text: page.renderedText ? [page.renderedText] : [] }));
  if (!pages.some(page => page.text.length > 0)) throw new Error("PDF 里没有可提取的文字");
  return { kind: "paged", pages };
}

function csvCell(v: string): string {
  const s = String(v ?? "");
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
