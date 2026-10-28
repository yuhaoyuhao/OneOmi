// 临时文件服务器：把「渲染页」和「任意绝对路径的用户文件」喂给 headless Chrome。
//
// 这是 omia-see 与 dev-harness 唯一的实质差别 —— dev-harness 只能读它自己的
// assets/ 目录，omia-see 要能读用户硬盘上任何一个文件。
//
// 只监听 127.0.0.1 + 随机端口 + 用完即关，不对外暴露。

import { createServer } from "node:http";
import { createReadStream, existsSync, statSync } from "node:fs";
import { join, normalize, extname } from "node:path";

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".wasm": "application/wasm",
};

/**
 * @param rootDir 渲染页构建产物目录（只喂静态资源时给 null）
 * @param opts.inlineHtml 直接喂一段内存里的 HTML，路径 /__inline.html
 *        —— 出口那条路（write→PDF）用。走 HTTP 而不是 data: URL，
 *        因为 data URL 有长度上限，长文档会被截断。
 */
export function startServer(rootDir, { inlineHtml = null } = {}) {
  const server = createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");

    if (inlineHtml !== null && url.pathname === "/__inline.html") {
      const buf = Buffer.from(inlineHtml, "utf8");
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-length": buf.length });
      res.end(buf);
      return;
    }

    // ① 用户文件：按绝对路径直取
    if (url.pathname === "/file") {
      const p = url.searchParams.get("path") ?? "";
      if (!p || !existsSync(p) || !statSync(p).isFile()) {
        res.writeHead(404).end("not found");
        return;
      }
      const size = statSync(p).size;
      const headers = {
        "content-type": MIME[extname(p).toLowerCase()] ?? "application/octet-stream",
        "accept-ranges": "bytes",
      };
      let options;
      if (req.headers.range) {
        const match = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range);
        const start = match ? Number(match[1]) : NaN;
        const end = match?.[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
        if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start >= size || end < start) {
          res.writeHead(416, { ...headers, "content-range": `bytes */${size}` }).end();
          return;
        }
        options = { start, end };
        res.writeHead(206, { ...headers, "content-length": end - start + 1, "content-range": `bytes ${start}-${end}/${size}` });
      } else {
        res.writeHead(200, { ...headers, "content-length": size });
      }
      const stream = createReadStream(p, options);
      res.on("close", () => stream.destroy());
      stream.on("error", () => res.destroy());
      stream.pipe(res);
      return;
    }

    // ② 渲染页静态资源
    if (!rootDir) { res.writeHead(404).end("not found"); return; }
    const rel = url.pathname === "/" ? "/index.html" : url.pathname;
    // normalize 掉 ..，防止跳出 rootDir（本地自用也不给自己留坑）
    const f = join(rootDir, normalize(rel).replace(/^(\.\.[/\\])+/, ""));
    if (!existsSync(f) || !statSync(f).isFile()) {
      res.writeHead(404).end("not found");
      return;
    }
    res.writeHead(200, { "content-type": MIME[extname(f).toLowerCase()] ?? "application/octet-stream" });
    createReadStream(f).pipe(res);
  });

  return new Promise((resolve, reject) => {
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      resolve({
        port: server.address().port,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}
