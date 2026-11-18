/**
 * 路径小工具：同时认 `/` 与 `\`，不依赖 Node 的 path 模块（前端跑在 WebView 里）。
 *
 * 认得的路径形态：
 *   POSIX            /Users/a/b.md
 *   Windows 盘符      C:\Users\a\b.md、C:/Users/a/b.md（可混用分隔符）
 *   Windows 扩展前缀   \\?\C:\Users\a\b.md
 *   UNC              \\server\share\dir\b.md、\\?\UNC\server\share\b.md
 *
 * 输出一律保持输入路径自己用的分隔符，不会把 `\` 悄悄改成 `/`。
 * 不做大小写折叠，也不碰文件系统。
 */

export type PathSeparator = "/" | "\\";

const isSep = (char: string | undefined): boolean => char === "/" || char === "\\";

/**
 * 拆出根部分，返回根的长度。
 * 根包含它自己后面紧跟的那一个分隔符（如 `C:\`、`/`、`\\server\share\`）。
 * `C:` 后面没有分隔符时是「盘符相对路径」，根是 `C:`，不算绝对路径。
 */
function rootLength(path: string): number {
  let match = /^[\\/]{2}[?.][\\/]UNC[\\/][^\\/]+[\\/][^\\/]+[\\/]?/i.exec(path);
  if (match) return match[0].length;
  match = /^[\\/]{2}[?.][\\/][^\\/]+[\\/]?/.exec(path);
  if (match) return match[0].length;
  match = /^\\\\[^\\/]+[\\/][^\\/]+[\\/]?/.exec(path);
  if (match) return match[0].length;
  match = /^[A-Za-z]:[\\/]?/.exec(path);
  if (match) return match[0].length;
  return isSep(path[0]) ? 1 : 0;
}

/** 这条路径自己用的分隔符：以 `/` 开头或根本没有 `\` 时是 `/`，否则是 `\`。 */
export function separatorOf(path: string): PathSeparator {
  if (path.startsWith("/")) return "/";
  return path.includes("\\") ? "\\" : "/";
}

/** 绝对路径：POSIX 根、`C:\`/`C:/`、UNC、`\\?\` 前缀。`C:foo` 与 `foo` 不算。 */
export function isAbsolute(path: string): boolean {
  const length = rootLength(path);
  if (length === 0) return false;
  return !(length === 2 && /^[A-Za-z]:$/.test(path.slice(0, 2)));
}

/** 去掉 Windows 的 `\\?\` / `\\.\` 前缀，`\\?\UNC\a\b` 还原成 `\\a\b`。其余路径原样返回。 */
export function stripVerbatimPrefix(path: string): string {
  const unc = /^[\\/]{2}[?.][\\/]UNC[\\/]/i.exec(path);
  if (unc) return `\\\\${path.slice(unc[0].length)}`;
  const verbatim = /^[\\/]{2}[?.][\\/]/.exec(path);
  return verbatim ? path.slice(verbatim[0].length) : path;
}

/** 去掉末尾分隔符后的结束位置，不会吃进根部分。 */
function trimmedEnd(path: string, root: number): number {
  let end = path.length;
  while (end > root && isSep(path[end - 1])) end--;
  return end;
}

/** 最后一级名字；根目录、`C:\`、空串返回 ""。 */
export function basename(path: string): string {
  const root = rootLength(path);
  const end = trimmedEnd(path, root);
  let start = end;
  while (start > root && !isSep(path[start - 1])) start--;
  return path.slice(start, end);
}

/**
 * 父目录；已经到根时返回根本身（`/`、`C:\`、`\\server\share\`），
 * 没有目录部分的相对路径返回 "."。
 */
export function dirname(path: string): string {
  const root = rootLength(path);
  let end = trimmedEnd(path, root);
  while (end > root && !isSep(path[end - 1])) end--;
  while (end > root && isSep(path[end - 1])) end--;
  if (end > root) return path.slice(0, end);
  return root > 0 ? path.slice(0, root) : ".";
}

/** 用 base 自己的分隔符接上各段；段里的前导分隔符会被吃掉，空段跳过。不处理 `..`。 */
export function join(base: string, ...parts: string[]): string {
  const sep = separatorOf(base);
  let out = base;
  for (const part of parts) {
    if (!part) continue;
    const piece = (sep === "\\" ? part.replace(/\//g, "\\") : part).replace(/^[\\/]+/, "");
    if (!out) { out = piece; continue; }
    if (!isSep(out[out.length - 1]) && !/^[A-Za-z]:$/.test(out)) out += sep;
    out += piece;
  }
  return out;
}

/**
 * 压平 `.`、`..` 与重复分隔符。到根之后的多余 `..` 丢掉；
 * 相对路径开头的 `..` 保留。结果的分隔符取自输入。
 */
export function normalize(path: string): string {
  const sep = separatorOf(path);
  const rootLen = rootLength(path);
  let root = path.slice(0, rootLen);
  const rooted = rootLen > 0 && !(rootLen === 2 && /^[A-Za-z]:$/.test(root));
  const out: string[] = [];
  for (const segment of path.slice(rootLen).split(sep === "\\" ? /[\\/]+/ : /\/+/)) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (out.length > 0 && out[out.length - 1] !== "..") out.pop();
      else if (!rooted) out.push("..");
      continue;
    }
    out.push(segment);
  }
  if (rooted && !isSep(root[root.length - 1]) && out.length > 0) root += sep;
  const body = out.join(sep);
  return root + body || ".";
}

/**
 * 以 baseDir 为基准解析 rel。
 *  - rel 是绝对路径：直接压平。
 *  - rel 以单个 `/` 或 `\` 开头而 baseDir 在某个盘符/UNC 下：沿用 baseDir 的盘符（Windows 的语义）。
 *  - 其余：接在 baseDir 后面再压平。
 */
export function resolve(baseDir: string, rel: string): string {
  const baseRoot = rootLength(baseDir);
  if (isSep(rel[0]) && rootLength(rel) === 1 && baseRoot > 1) {
    return normalize(baseDir.slice(0, baseRoot).replace(/[\\/]+$/, "") + (separatorOf(baseDir) === "\\" ? rel.replace(/\//g, "\\") : rel));
  }
  if (isAbsolute(rel)) return normalize(rel);
  return normalize(join(baseDir, rel));
}
