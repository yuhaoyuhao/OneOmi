/** 代码查看器：轻量自研 tokenizer，避免引入 shiki 的体积。
 *
 * 🔴 只做语法着色，不做格式化 —— 查看器不改动用户文件内容。
 *    超过阈值自动降级为纯文本渲染，保证超大文件也能秒开。
 */

import { useEffect, useMemo, useState } from "react";
import { api } from "../lib/api";

const TOKEN_RE =
  /("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`|\/\/[^\n]*|\/\*[\s\S]*?\*\/|#[^\n]*)|(\b\d+(?:\.\d+)?\b|\b0x[0-9a-fA-F]+\b)|(\b(?:true|false|null|undefined|None|nil|True|False)\b)|(\b(?:function|return|if|else|for|while|class|def|import|export|from|const|let|var|struct|impl|fn|pub|match|switch|case|break|continue|async|await|new|type|interface|extends|public|private|static|void|int|float|double|string|bool|char|long|short|enum|trait|func|package|using|namespace|template|typename|try|catch|except|finally|throw|yield|lambda|with|as|in|is|not|and|or|elif|end|then|local|function)\b)|([A-Za-z_$][\w$]*)(?=\s*\()/gm;

interface Props { path: string; }

export function CodeViewer({ path }: Props) {
  const [text, setText] = useState<string | null>(null);
  const [wrap, setWrap] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    let dead = false;
    setText(null); setErr(null);
    (async () => {
      try {
        const r = await api.readTextFile(path);
        if (!dead) setText(r.text);
      } catch (e: any) {
        if (!dead) setErr(String(e?.message ?? e));
      }
    })();
    return () => { dead = true; };
  }, [path]);

  const lines = useMemo(() => {
    if (text === null) return null;
    // 超过 1.5MB 直接不做着色，DOM 节点数才是瓶颈
    if (text.length > 1_500_000) return { raw: text, plain: true } as const;
    return { raw: text, plain: false } as const;
  }, [text]);

  if (err) return <div className="center-msg"><h2>读取失败</h2><p className="hint">{err}</p></div>;
  if (!lines) return <div className="center-msg"><span className="spin" />正在读取…</div>;

  const lineCount = lines.raw.split("\n").length;

  return (
    <>
      <div style={{ display: "flex", gap: 4, alignItems: "center" }}>
        <button className={`tool-btn ${wrap ? "on" : ""}`} onClick={() => setWrap((w) => !w)}>自动换行</button>
        <span style={{ fontSize: 11, color: "var(--text-faint)" }}>{lineCount.toLocaleString()} 行</span>
      </div>
      <div className="viewer-wrap">
        {lines.plain ? (
          <div className={`code-view${wrap ? " wrap" : ""}`}>{lines.raw}</div>
        ) : (
          <Highlighted text={lines.raw} wrap={wrap} />
        )}
      </div>
    </>
  );
}

function Highlighted({ text, wrap }: { text: string; wrap: boolean }) {
  const out = useMemo(() => {
    const parts: React.ReactNode[] = [];
    let last = 0;
    let k = 0;
    TOKEN_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = TOKEN_RE.exec(text))) {
      if (m.index > last) parts.push(text.slice(last, m.index));
      const cls = m[1] ? "tk-str"
        : m[2] ? "tk-num"
        : m[3] ? "tk-bool"
        : m[4] ? "tk-kw" : "tk-fn";
      parts.push(<span key={k++} className={cls}>{m[0]}</span>);
      last = m.index + m[0].length;
      // 零宽匹配会导致死循环，这里防御一次
      if (m[0].length === 0) TOKEN_RE.lastIndex++;
    }
    if (last < text.length) parts.push(text.slice(last));
    return parts;
  }, [text]);

  return <div className={`code-view${wrap ? " wrap" : ""}`}>{out}</div>;
}