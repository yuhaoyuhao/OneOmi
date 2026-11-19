import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { api } from "../lib/api";
import { describeAnswerSource, describeDestination, type ModelSettingsView } from "../lib/modelSettings";
import { useReaderPreferences } from "../lib/readerSettings";
import { placeToolbar } from "../lib/selectionToolbar";
import { createStudyCards } from "../lib/studyCards";
import type { LookupResponse } from "../lib/translationTypes";
import { MAX_LOOKUP_CHARS, vocabCard, type LookupRequest } from "../lib/vocabulary";
import "./lookup-popover.css";

type Stage =
  | { kind: "loading" }
  | { kind: "done"; response: LookupResponse }
  | { kind: "error"; message: string }
  | { kind: "tooLong" };

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function newRequestId(): string {
  return `lookup-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * 2.0 D4：划词翻译与查词。用户在选区工具条上点「翻译」才会打开；打开即发送选区与
 * 一小段上下文给「翻译」模型，弹层底部写明去向。结果可以加入生词本，进入复习。
 */
export function LookupPopover({ request, onClose }: { request: LookupRequest; onClose: () => void }) {
  const { preferences } = useReaderPreferences();
  const target = preferences.bilingual.target;
  const tooLong = request.text.trim().length > MAX_LOOKUP_CHARS;
  const [stage, setStage] = useState<Stage>(() => (tooLong ? { kind: "tooLong" } : { kind: "loading" }));
  const [modelView, setModelView] = useState<ModelSettingsView | null>(null);
  const [saved, setSaved] = useState<"idle" | "saving" | "added" | "exists" | "failed">("idle");
  const [saveError, setSaveError] = useState<string | null>(null);
  const [position, setPosition] = useState({ left: request.anchor.left, top: request.anchor.bottom + 8 });
  const ref = useRef<HTMLDivElement>(null);
  const targetRef = useRef(target);

  useEffect(() => {
    let alive = true;
    api.modelSettingsGet().then((view) => { if (alive) setModelView(view); }).catch(() => {});
    return () => { alive = false; };
  }, []);

  // requestId 在 effect 里生成：开发模式下 effect 会先跑一遍再清理，清理时取消的
  // 那个 id 不能被第二次请求复用。目标语言用打开时的值，中途改了不重发。
  useEffect(() => {
    if (tooLong) return;
    const requestId = newRequestId();
    let active = true;
    let settled = false;
    api.lookupText({ requestId, target: targetRef.current, text: request.text.trim(), context: request.context })
      .then((response) => { settled = true; if (active) setStage({ kind: "done", response }); })
      .catch((error: unknown) => { settled = true; if (active) setStage({ kind: "error", message: message(error) }); });
    return () => {
      active = false;
      if (!settled) void api.cancelReadingAi(requestId).catch(() => {});
    };
  }, [request.context, request.text, tooLong]);

  useLayoutEffect(() => {
    const node = ref.current;
    const size = node && node.offsetWidth > 0 ? { width: node.offsetWidth, height: node.offsetHeight } : { width: 340, height: 180 };
    const viewport = { width: window.innerWidth || 800, height: window.innerHeight || 600 };
    // 选区下方优先：工具条原来在选区上方，弹层放下面不挡住原文。
    const below = request.anchor.bottom + 8;
    const fitsBelow = below + size.height <= viewport.height - 8;
    const placed = placeToolbar(request.anchor, size, viewport);
    setPosition({ left: placed.left, top: fitsBelow ? below : placed.top });
  }, [request.anchor, stage.kind]);

  useEffect(() => {
    const key = (event: KeyboardEvent) => { if (event.key === "Escape") onClose(); };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [onClose]);

  const addToVocabulary = async (response: LookupResponse) => {
    setSaved("saving");
    setSaveError(null);
    try {
      const result = await createStudyCards([vocabCard(response.result, request, target)]);
      setSaved(result.created.length > 0 ? "added" : "exists");
    } catch (error) {
      setSaved("failed");
      setSaveError(message(error));
    }
  };

  const destination = describeDestination(modelView, "translation");
  const shown = request.text.trim().replace(/\s+/g, " ");
  return (
    <div ref={ref} className="omi-lookup" role="dialog" aria-label="划词翻译" style={{ left: position.left, top: position.top }}
      onMouseDown={(event) => event.stopPropagation()}>
      <header className="omi-lookup-head">
        <strong title={shown}>{shown.length > 60 ? `${shown.slice(0, 60)}…` : shown}</strong>
        <button type="button" className="omi-lookup-close" onClick={onClose} aria-label="关闭">×</button>
      </header>

      {stage.kind === "tooLong" && <p className="omi-lookup-note">选区超过 {MAX_LOOKUP_CHARS} 字。长段落请用工具栏上的「译」打开双语对照。</p>}
      {stage.kind === "loading" && (
        <div className="omi-lookup-loading" role="status">
          <span className="spin" />正在查询…
          <button type="button" onClick={onClose}>取消</button>
        </div>
      )}
      {stage.kind === "error" && <p className="omi-lookup-error" role="alert">查询失败：{stage.message}</p>}
      {stage.kind === "done" && (() => {
        const { result } = stage.response;
        const isTerm = result.kind !== "sentence";
        return (
          <div className="omi-lookup-body">
            {isTerm && (result.headword || result.phonetic) && (
              <p className="omi-lookup-word"><b>{result.headword || shown}</b>{result.phonetic && <span>/{result.phonetic.replace(/^\/+|\/+$/g, "")}/</span>}</p>
            )}
            {isTerm && result.senses.length > 0 && (
              <ol className="omi-lookup-senses">
                {result.senses.map((sense, index) => <li key={index}>{sense.partOfSpeech && <em>{sense.partOfSpeech}</em>}{sense.meaning}</li>)}
              </ol>
            )}
            {result.translation && <p className="omi-lookup-translation">{result.translation}</p>}
            {result.contextMeaning && <p className="omi-lookup-context"><span>文中</span>{result.contextMeaning}</p>}
            <footer className="omi-lookup-actions">
              {isTerm && (
                <button type="button" disabled={saved === "saving" || saved === "added" || saved === "exists"} onClick={() => void addToVocabulary(stage.response)}>
                  {saved === "added" ? "已加入生词本" : saved === "exists" ? "生词本里已有" : saved === "saving" ? "加入中…" : "加入生词本"}
                </button>
              )}
              <small>{describeAnswerSource(stage.response.providerInfo, stage.response.usage)}</small>
            </footer>
            {saved === "added" && <p className="omi-lookup-note" role="status">会出现在「标注与卡片 → 问答卡 → 生词本」，并进入复习。</p>}
            {saveError && <p className="omi-lookup-error" role="alert">加入失败：{saveError}</p>}
          </div>
        );
      })()}

      {stage.kind !== "tooLong" && <p className="omi-lookup-privacy">选区与前后一小段文字已发送给{destination}；不会修改原文。</p>}
    </div>
  );
}
