import { useEffect, useState } from "react";
import { api } from "../lib/api";
import { extIcon, formatSize, formatTime } from "../lib/display";
import type { ChatMessage, FileProbe } from "../lib/types";

/** 一条 agent 回复里能显示成卡片的文件：`files` 在前，`opened` 不重复时排在最后。 */
export function artifactPaths(message: Pick<ChatMessage, "role" | "files" | "opened">): string[] {
  if (message.role !== "agent") return [];
  const out: string[] = [];
  const push = (value: unknown) => {
    if (typeof value !== "string") return;
    const path = value.trim();
    // 只认绝对路径：相对路径不知道相对于哪里，点开只会扑空。
    if (!path || !(path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path))) return;
    if (!out.includes(path)) out.push(path);
  };
  if (Array.isArray(message.files)) message.files.slice(0, 10).forEach(push);
  push(message.opened);
  return out;
}

function baseName(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() ?? path;
}

function parentName(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts.length >= 2 ? parts[parts.length - 2] : "";
}

function extOf(path: string): string {
  const name = baseName(path);
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
}

type ProbeState = { kind: "loading" } | { kind: "ready"; probe: FileProbe } | { kind: "missing" };

interface CardProps {
  path: string;
  opened: boolean;
  onOpen: (path: string) => void;
}

function ArtifactCard({ path, opened, onOpen }: CardProps) {
  const [state, setState] = useState<ProbeState>({ kind: "loading" });

  // 只读文件元数据，不读内容。对话每秒轮询会重渲染，但同一张卡片不会重复探测。
  useEffect(() => {
    let alive = true;
    api.probeFile(path)
      .then((probe) => { if (alive) setState({ kind: "ready", probe }); })
      .catch(() => { if (alive) setState({ kind: "missing" }); });
    return () => { alive = false; };
  }, [path]);

  const name = baseName(path);
  const parent = parentName(path);
  const detail = state.kind === "ready"
    ? [parent, formatSize(state.probe.size), formatTime(state.probe.mtime)].filter(Boolean).join(" · ")
    : state.kind === "missing" ? "文件不存在或无法读取" : parent;

  return (
    <li className={`chat-artifact${state.kind === "missing" ? " is-missing" : ""}`}>
      <button
        type="button"
        className="chat-artifact-open"
        onClick={() => onOpen(path)}
        disabled={state.kind !== "ready"}
        title={path}
        aria-label={`打开 ${name}`}
      >
        <span className="chat-artifact-kind" aria-hidden="true">{extIcon(extOf(path)) || "FILE"}</span>
        <span className="chat-artifact-main">
          <strong>{name}</strong>
          <small>{opened ? `已打开 · ${detail}` : detail}</small>
        </span>
      </button>
      <button type="button" className="chat-artifact-reveal" onClick={() => void api.revealInFinder(path).catch(() => {})} disabled={state.kind !== "ready"} aria-label={`在访达中显示 ${name}`} title="在访达中显示">⌕</button>
    </li>
  );
}

interface Props {
  message: Pick<ChatMessage, "role" | "files" | "opened">;
  onOpen: (path: string) => void;
}

/** agent 生成或打开的文件：显示成卡片，点击在标签页里打开。 */
export function ArtifactCards({ message, onOpen }: Props) {
  const paths = artifactPaths(message);
  if (paths.length === 0) return null;
  const producedCount = Array.isArray(message.files) ? message.files.length : 0;
  return (
    <ul className="chat-artifacts" aria-label={producedCount > 0 ? `生成的文件 ${paths.length} 个` : "打开的文件"}>
      {paths.map((path) => (
        <ArtifactCard key={path} path={path} opened={path === message.opened?.trim() && !(message.files ?? []).includes(path)} onOpen={onOpen} />
      ))}
    </ul>
  );
}
