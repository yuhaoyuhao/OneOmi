/** 归档 / XMind / PSD 的查看器。 */

import { useEffect, useState } from "react";
import { api } from "../lib/api";
import { formatSize } from "../lib/display";
import { decodeBase64 } from "../lib/documentExtraction";
import { fflate } from "./fflate-shim";

/* ───────── ZIP / 归档 ───────── */


export function ArchiveViewer({ path }: { path: string }) {
  const [entries, setEntries] = useState<Array<{ name: string; size: number }> | null>(null);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    let dead = false;
    setEntries(null);
    setErr(null);
    (async () => {
      try {
        const r = await api.readBinaryFile(path);
        if (dead) return;
        const bytes = decodeBase64(r.base64);
        const list = fflate.list(bytes)
          .filter((e) => !e.name.endsWith("/"))
          .sort((a, b) => a.name.localeCompare(b.name));
        if (!dead) setEntries(list);
      } catch (e: any) {
        if (!dead) setErr(String(e?.message ?? e));
      }
    })();
    return () => { dead = true; };
  }, [path]);

  if (err) return <div className="center-msg"><h2>归档打开失败</h2><p className="hint">{err}</p></div>;
  if (!entries) return <div className="center-msg"><span className="spin" />正在读取目录…</div>;

  const total = entries.reduce((n, e) => n + e.size, 0);
  return (
    <div className="viewer-wrap">
      <div style={{ padding: "10px 14px", borderBottom: "1px solid var(--border)", fontSize: 12, color: "var(--text-dim)" }}>
        {entries.length} 个条目 · 解压后 {formatSize(total)}
      </div>
      <table className="grid">
        <thead><tr><th>名称</th><th style={{ width: 110 }}>大小</th></tr></thead>
        <tbody>
          {entries.map((e) => (
            <tr key={e.name}><td>{e.name}</td><td className="num">{formatSize(e.size)}</td></tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/* ───────── XMind（xmind = zip + json） ───────── */

interface XmindTopic {
  id: string;
  title: string;
  note: string;
  kind: string;
  children: XmindTopic[];
}

interface XmindSheet {
  title: string;
  root: XmindTopic;
  relationships: string[];
}

export function parseXmindDocument(text: string, xml = false): XmindSheet[] {
  let sources: any[];
  if (xml) {
    const doc = new window.DOMParser().parseFromString(text, "application/xml");
    if (doc.getElementsByTagName("parsererror").length) throw new Error("XMind XML 内容损坏");
    const children = (node: Element, name: string) => Array.from(node.children).filter(child => child.localName === name);
    const childText = (node: Element, name: string) => children(node, name)[0]?.textContent ?? "";
    const xmlTopic = (node: Element, depth = 0): any => {
      if (depth > 128) throw new Error("XMind 主题层级超过 128 层");
      const groups: Record<string, any[]> = {};
      for (const container of children(node, "children")) {
        for (const group of children(container, "topics")) {
          const kind = group.getAttribute("type") ?? "attached";
          groups[kind] = children(group, "topic").map(topic => xmlTopic(topic, depth + 1));
        }
      }
      return {
        id: node.getAttribute("id"), title: childText(node, "title"),
        notes: { plain: { content: children(node, "notes").map(note => childText(note, "plain")).join("\n") } },
        children: groups,
      };
    };
    sources = Array.from(doc.getElementsByTagNameNS("*", "sheet")).map(sheet => ({
      title: childText(sheet, "title"),
      rootTopic: children(sheet, "topic")[0] ? xmlTopic(children(sheet, "topic")[0]) : null,
      relationships: Array.from(sheet.getElementsByTagNameNS("*", "relationship")).map(rel => ({
        end1Id: rel.getAttribute("end1"), end2Id: rel.getAttribute("end2"), title: childText(rel, "title"),
      })),
    }));
  } else {
    const doc = JSON.parse(text);
    sources = Array.isArray(doc) ? doc : [doc];
  }
  let count = 0;
  const topic = (value: any, kind = "attached", depth = 0): XmindTopic => {
    if (++count > 20_000 || depth > 128) throw new Error("XMind 主题数量或层级超过预览上限");
    if (!value || typeof value !== "object") throw new Error("XMind 主题结构损坏");
    const plain = value.notes?.plain?.content;
    const html = value.notes?.html?.content;
    const note = typeof plain === "string" ? plain
      : typeof html === "string" ? new window.DOMParser().parseFromString(html, "text/html").body.textContent ?? "" : "";
    return {
      id: String(value.id ?? ""), title: String(value.title ?? "(未命名)"), note, kind,
      children: Object.entries(value.children ?? {}).flatMap(([type, nodes]) =>
        Array.isArray(nodes) ? nodes.map(node => topic(node, type, depth + 1)) : []),
    };
  };
  if (!sources.length) throw new Error("XMind 内容为空");
  return sources.map((source, index) => {
    const root = topic(source?.rootTopic);
    const titles = new Map<string, string>();
    const collect = (node: XmindTopic) => { if (node.id) titles.set(node.id, node.title); node.children.forEach(collect); };
    collect(root);
    return {
      title: String(source.title ?? `画布 ${index + 1}`), root,
      relationships: (Array.isArray(source.relationships) ? source.relationships : []).map((rel: any) =>
        `${titles.get(String(rel.end1Id)) ?? "未知主题"} → ${titles.get(String(rel.end2Id)) ?? "未知主题"}${rel.title ? `：${String(rel.title)}` : ""}`),
    };
  });
}

export function XmindViewer({ path }: { path: string }) {
  const [sheets, setSheets] = useState<XmindSheet[] | null>(null);
  const [selected, setSelected] = useState(0);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    let dead = false;
    setSheets(null); setSelected(0); setErr(null);
    (async () => {
      try {
        const r = await api.readBinaryFile(path);
        if (dead) return;
        const bytes = decodeBase64(r.base64);
        const keys = fflate.list(bytes).map(entry => entry.name);
        const pick = keys.includes("content.json") ? "content.json" : keys.includes("content.xml") ? "content.xml" : null;
        if (!pick) throw new Error("XMind 缺少 content.json 或 content.xml");
        const unz = await fflate.unzip(bytes, [pick]);
        if (dead) return;
        setSheets(parseXmindDocument(new TextDecoder().decode(unz[pick]), pick.endsWith(".xml")));
      } catch (e: any) {
        if (!dead) setErr(String(e?.message ?? e));
      }
    })();
    return () => { dead = true; };
  }, [path]);

  if (err) return <div className="center-msg" role="alert"><h2>XMind 打开失败</h2><p className="hint">{err}</p></div>;
  if (!sheets) return <div className="center-msg"><span className="spin" />正在读取思维导图…</div>;
  const current = sheets[selected] ?? sheets[0];
  return (
    <div className="viewer-wrap" style={{ padding: 22 }}>
      <div className="sheet-tabs" role="tablist" aria-label="XMind 画布">
        {sheets.map((sheet, i) => <button key={i} className="sheet-tab" role="tab" aria-selected={selected === i} onClick={() => setSelected(i)}>{sheet.title}</button>)}
      </div>
      <p className="hint">结构阅读：显示主题、笔记与关联文字；原始布局及附件请用 XMind 打开。</p>
      <TreeNode key={selected} node={current.root} depth={0} />
      {current.relationships.length > 0 && <div><h3>关联关系</h3>{current.relationships.map((rel, i) => <p key={i}>{rel}</p>)}</div>}
    </div>
  );
}

function TreeNode({ node, depth }: { node: XmindTopic; depth: number }) {
  const [open, setOpen] = useState(depth < 2);
  const hasKids = node.children.length > 0;
  return (
    <div style={{ marginLeft: depth ? 18 : 0, padding: "2px 0" }}>
      <button className="tool-btn" onClick={() => setOpen(value => !value)} aria-expanded={open}>
        {hasKids ? (open ? "▼ " : "▶ ") : "· "}{node.title}
        {node.kind === "detached" ? "（自由主题）" : node.kind === "summary" ? "（概要）" : ""}
      </button>
      {open && node.note && <p style={{ marginLeft: 18, whiteSpace: "pre-wrap" }}>{node.note}</p>}
      {open && node.children.map((child, i) => <TreeNode key={i} node={child} depth={depth + 1} />)}
    </div>
  );
}

/* ───────── PSD 等无法预览时的说明页 ───────── */

interface UnsupportedProps {
  path: string;
  title: string;
  what: string;
  why: string;
  how: string[];
}

export function UnsupportedViewer({ path, title, what, why, how }: UnsupportedProps) {
  const [actionError, setActionError] = useState<string | null>(null);
  useEffect(() => setActionError(null), [path]);
  const runAction = async (action: () => Promise<unknown>) => {
    setActionError(null);
    try { await action(); } catch (error) { setActionError(String(error)); }
  };
  return (
    <div className="viewer-wrap">
      <div className="center-msg" style={{ maxWidth: 560, margin: "0 auto" }}>
        <span className="badge">{what}</span>
        <h2 style={{ marginTop: 4 }}>{title}</h2>
        <p className="hint" style={{ textAlign: "left", width: "100%" }}>{why}</p>
        <div style={{ textAlign: "left", width: "100%", fontSize: 12, lineHeight: 1.9 }}>
          <b>你可以这样处理：</b>
          <ul style={{ margin: "5px 0 0", paddingLeft: 18 }}>
            {how.map((h, i) => <li key={i}>{h}</li>)}
          </ul>
        </div>
        <div style={{ marginTop: 8, display: "flex", gap: 8 }}>
          <button
            className="tb-btn primary"
            onClick={() => void runAction(() => api.openExternal(path))}
          >用系统默认程序打开</button>
          <button className="tb-btn" onClick={() => void runAction(() => api.revealInFinder(path))}>
            在访达中显示
          </button>
        </div>
        {actionError && <p className="hint" role="alert">操作失败：{actionError}</p>}
      </div>
    </div>
  );
}

/**
 * 没有内置预览的格式集中在这张表里。
 *
 * 🔴 为什么需要它：这些扩展名曾经有预览，重构后只剩「用外部程序打开」。
 *    如果放任它们落回 binary/code，用户看到的是 hex 或代码着色，
 *    分不清是文件坏了还是应用不支持 —— 说清楚比给错的更有用。
 */
interface UnsupportedSpec {
  what: string;
  title: string;
  why: string;
  how: string[];
}

const MESH_SPEC: UnsupportedSpec = {
  what: "3D",
  title: "三维网格文件",
  why: "OneOmi 目前只内置 PLY 网格预览，GLB / GLTF / OBJ / STL 不再提供内置查看器。",
  how: [
    "用系统默认程序打开（Blender、预览或其它三维软件）",
    "在建模软件里导出为 PLY，OneOmi 可以直接查看",
    "CAD 的精确曲面仍可用 STEP / BREP 打开",
  ],
};

const CAD2D_SPEC: UnsupportedSpec = {
  what: "CAD 2D",
  title: "二维 CAD 文件",
  why: "OneOmi 目前不提供二维 CAD 的内置预览。",
  how: [
    "在 CAD 软件里导出 PDF 或 PNG，再用 OneOmi 打开",
    "三维模型可导出 STEP（.step / .stp），OneOmi 能直接看",
    "用系统默认程序直接打开",
  ],
};

const ARCHIVE_SPEC: UnsupportedSpec = {
  what: "归档",
  title: "归档文件",
  why: "OneOmi 的内置归档浏览目前只支持 ZIP。TAR 与 GZIP 没有中央目录（GZIP 可能只是单文件压缩），需要不同的解包路径。",
  how: [
    "用系统「归档实用工具」或解压软件打开，再浏览解出的文件",
    "如果里面是 ZIP，改名为 .zip 后 OneOmi 可以列目录",
  ],
};

const UNSUPPORTED_BY_EXT: Record<string, UnsupportedSpec> = {
  glb: MESH_SPEC,
  gltf: MESH_SPEC,
  obj: MESH_SPEC,
  stl: MESH_SPEC,
  dwg: CAD2D_SPEC,
  dxf: CAD2D_SPEC,
  tar: ARCHIVE_SPEC,
  gz: ARCHIVE_SPEC,
  tgz: ARCHIVE_SPEC,
  skp: {
    what: "SKP",
    title: "SketchUp 文件",
    why: "SKP 是封闭的 SketchUp 专有格式，没有开源解析器可以稳定还原几何。给出错误的面数比不给更糟。",
    how: [
      "用 SketchUp 打开，导出 PDF 截图或导出 PLY 后再用 OneOmi 查看",
      "用系统默认程序直接打开",
    ],
  },
  cdr: {
    what: "CDR",
    title: "CDR 文件",
    why: "CDR 是 CorelDRAW 的专有格式，结构随版本变化，没有可靠的开源解析器。",
    how: [
      "在 CorelDRAW 里导出 PDF 或 PNG，再用 OneOmi 打开",
      "用系统默认程序直接打开",
    ],
  },
  iges: {
    what: "IGES",
    title: "IGES 文件",
    why: "随包分发的 OpenCASCADE 不含 IGES 模块。IGES 与 STEP 描述的都是 B-rep 曲面，转一道就能完整保留几何。",
    how: [
      "在 CAD 软件里另存为 STEP（.step / .stp），再用 OneOmi 打开",
      "用系统默认程序直接打开",
    ],
  },
  igs: {
    what: "IGES",
    title: "IGES 文件",
    why: "随包分发的 OpenCASCADE 不含 IGES 模块。IGES 与 STEP 描述的都是 B-rep 曲面，转一道就能完整保留几何。",
    how: [
      "在 CAD 软件里另存为 STEP（.step / .stp），再用 OneOmi 打开",
      "用系统默认程序直接打开",
    ],
  },
};

/** classify 返回 "unsupported" 时的统一入口；查不到也有兜底。 */
export function UnsupportedByPath({ path }: { path: string }) {
  const ext = (path.split(".").pop() ?? "").toLowerCase();
  const spec = UNSUPPORTED_BY_EXT[ext];
  if (!spec) {
    return (
      <UnsupportedViewer
        path={path}
        what={ext ? ext.toUpperCase() : "未知"}
        title="暂不支持这种格式"
        why={`OneOmi 没有 .${ext || "未知"} 的内置查看器。`}
        how={["用系统默认程序直接打开", "在访达中查看文件信息"]}
      />
    );
  }
  return <UnsupportedViewer path={path} {...spec} />;
}

export function PsdViewer({ path }: { path: string }) {
  const [src, setSrc] = useState<string | null>(null);
  const [meta, setMeta] = useState<{ w: number; h: number; note: string } | null>(null);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    let dead = false;
    setSrc(null); setErr(null); setMeta(null);
    (async () => {
      try {
        const r = await api.readPsdPreview(path);
        if (dead) return;
        setSrc(r.dataUri);
        setMeta({ w: r.width, h: r.height, note: r.note });
      } catch (e: any) {
        if (!dead) setErr(String(e?.message ?? e));
      }
    })();
    return () => { dead = true; };
  }, [path]);

  if (err) {
    return (
      <UnsupportedViewer
        path={path}
        title="PSD 预览图"
        what="PSD"
        why={err}
        how={[
          "这个文件里没有内嵌的合成预览图 —— 多半是从别的格式另存的",
          "用系统默认程序（Photoshop / 预览）打开查看",
          "导出 PNG 后交给图像查看器，可缩放可看细节",
        ]}
      />
    );
  }
  if (!src) return <div className="center-msg"><span className="spin" />正在读取合成预览…</div>;

  return (
    <>
      <div style={{ padding: "6px 14px", fontSize: 11, color: "var(--text-faint)", borderBottom: "1px solid var(--border)" }}>
        {meta?.w}×{meta?.h} · {meta?.note}
      </div>
      <div className="viewer-wrap">
        <div className="img-stage"><img src={src} alt={path} onError={() => setErr("内嵌预览图损坏，无法显示")} /></div>
      </div>
    </>
  );
}

/** 二进制只取文件头 256 字节 —— 看类型足够，不必把整个文件读进内存。 */
const BINARY_HEAD_BYTES = 256;
/** 与 Rust 侧 read_binary_file 的上限一致（src-tauri/src/commands.rs）。 */
const BINARY_READ_LIMIT = 192 * 1024 * 1024;

export function BinaryViewer({ path }: { path: string }) {
  const [head, setHead] = useState<number[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [meta, setMeta] = useState<{ name: string; size: number } | null>(null);
  useEffect(() => {
    let dead = false;
    setHead(null); setErr(null);
    (async () => {
      // 🔴 先按元信息判大小：超上限的文件 read_binary_file 必然 reject，
      //    与其把整份 base64 拉过 IPC 再失败，不如当场说清楚是什么、多大。
      const info = await api.probeFile(path).catch(() => null);
      if (dead) return;
      if (info) setMeta({ name: info.name, size: info.size });
      if (typeof api.openFileReader === "function") {
        let id: string | null = null;
        try {
          const reader = await api.openFileReader(path);
          id = reader.id;
          if (dead) return;
          const data = reader.size ? await api.readFileChunk(reader.id, 0, Math.min(reader.size, BINARY_HEAD_BYTES)) : new ArrayBuffer(0);
          if (!dead) setHead(Array.from(new Uint8Array(data)));
        } catch (error) {
          if (!dead) setErr(String(error));
        } finally { if (id) await api.closeFileReader(id).catch(() => {}); }
        return;
      }
      if (info && info.size > BINARY_READ_LIMIT) {
        setErr(`${info.name} 有 ${formatSize(info.size)}，超过 ${formatSize(BINARY_READ_LIMIT)} 的读取上限`);
        return;
      }
      // 🔴 之前是 `.catch(() => null)` + `!r 就 return`：错误被吞掉，
      //    head 永远不被设置，界面永久停在「正在读取…」。这里把错误显示出来。
      try {
        const r = await api.readBinaryFile(path);
        if (dead) return;
        // 只解出文件头那点字节（base64 长度取 4 的倍数，避免 atob 边界报错）
        const bin = atob(r.base64.slice(0, Math.ceil(BINARY_HEAD_BYTES / 3) * 4));
        setHead(Array.from(bin.slice(0, BINARY_HEAD_BYTES), (c) => c.charCodeAt(0)));
      } catch (e: any) {
        if (!dead) setErr(String(e?.message ?? e));
      }
    })();
    return () => { dead = true; };
  }, [path]);

  if (err) {
    return (
      <div className="center-msg" style={{ maxWidth: 620, margin: "0 auto" }}>
        <h2>读不了这个文件</h2>
        <p className="hint">{err}</p>
        <p className="hint" style={{ fontSize: 11.5, textAlign: "left" }}>
          {meta ? `${meta.name} · ${formatSize(meta.size)}。` : ""}
          未能读取文件头，可使用系统程序打开原文件。
        </p>
        <div style={{ display: "flex", gap: 8, justifyContent: "center" }}>
          <button className="tb-btn" onClick={() => api.openExternal(path).catch(() => {})}>用默认程序打开</button>
          <button className="tb-btn" onClick={() => api.revealInFinder(path).catch(() => {})}>在访达中显示</button>
        </div>
      </div>
    );
  }
  if (!head) return <div className="center-msg"><span className="spin" />正在读取…</div>;
  return (
    <div className="center-msg" style={{ maxWidth: 620, margin: "0 auto", alignItems: "stretch" }}>
      <h2>二进制文件</h2>
      <p className="hint" style={{ textAlign: "left" }}>
        这是二进制内容，没有可渲染的结构。下方是文件头字节，agent 可用它判断文件类型。
      </p>
      <pre className="code-view" style={{ textAlign: "left", background: "var(--bg-sunken)", borderRadius: 6, padding: 12 }}>
        {hexDump(head)}
      </pre>
      <div style={{ display: "flex", gap: 8, justifyContent: "center" }}>
        <button className="tb-btn" onClick={() => api.openExternal(path).catch(() => {})}>用默认程序打开</button>
        <button className="tb-btn" onClick={() => api.revealInFinder(path).catch(() => {})}>在访达中显示</button>
      </div>
    </div>
  );
}

function hexDump(bytes: number[]): string {
  const lines: string[] = [];
  for (let i = 0; i < bytes.length; i += 16) {
    const chunk = bytes.slice(i, i + 16);
    const hex = chunk.map((b) => b.toString(16).padStart(2, "0")).join(" ").padEnd(47, " ");
    const ascii = chunk.map((b) => (b >= 32 && b < 127 ? String.fromCharCode(b) : ".")).join("");
    lines.push(`${i.toString(16).padStart(6, "0")}  ${hex}  |${ascii}|`);
  }
  return lines.join("\n");
}
