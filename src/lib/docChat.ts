// 单文档对话（2.0 A4）：与 src-tauri/src/library_qa.rs 的 doc_chat_* 命令对应，
// 并负责把每篇文档的对话记录存到 ~/.oneomi/doc-chat-<路径哈希>.json。

import { api } from "./api";
import type { LibraryAnswer } from "./libraryQa";
import type { ReadingAiLaunch, ReadingSource } from "./readingAiTypes";

/** 每篇文档最多保留的轮数；更早的轮次在保存时丢弃。 */
export const DOC_CHAT_MAX_TURNS = 40;
/** 每次提问带给模型的前几轮问答数，与后端 MAX_HISTORY_TURNS 一致。 */
export const DOC_CHAT_HISTORY_TURNS = 6;
const HISTORY_QUESTION_CHARS = 2_000;
const HISTORY_ANSWER_CHARS = 4_000;
/** 引用选区时，回答里返回的证据 id。 */
export const SELECTION_EVIDENCE_ID = "selection";

export interface DocumentQuestionRequest {
  question: string;
  path: string;
  /** 0 表示后端默认值。 */
  maxEvidence: number;
}

export interface ChatTurnInput {
  question: string;
  answer: string;
}

export type DocChatContext =
  | { kind: "passages"; selectedEvidenceIds: string[] }
  | { kind: "selection"; source: ReadingSource };

export interface DocChatTask {
  requestId: string;
  question: string;
  history: ChatTurnInput[];
  context: DocChatContext;
}

export interface DocChatTurn {
  id: string;
  createdAt: number;
  question: string;
  /** 这一轮引用的选区；null 表示在全文里检索。 */
  selection: ReadingSource | null;
  answer: LibraryAnswer;
}

interface DocChatFile {
  version: 1;
  path: string;
  turns: DocChatTurn[];
}

/**
 * 哪些「问 AI」请求由文档对话处理：提问（含预设动作），且不是打开一条旧的分析记录。
 * 检查理解、打开历史分析仍由原来的面板处理。
 */
export function isDocChatLaunch(launch: ReadingAiLaunch): boolean {
  return launch.mode === "ask" && !launch.analysisId && !launch.knowledgeAnalysisId;
}

/** 路径的 64 位 FNV-1a 哈希。文件里另存完整路径，读取时核对。 */
function pathHash(path: string): string {
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  for (const byte of new TextEncoder().encode(path)) {
    hash ^= BigInt(byte);
    hash = (hash * prime) & 0xffffffffffffffffn;
  }
  return hash.toString(16).padStart(16, "0");
}

export function docChatFileName(path: string): string {
  return `doc-chat-${pathHash(path)}.json`;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

function parseTurn(value: unknown, index: number): DocChatTurn {
  const label = `第 ${index + 1} 轮`;
  if (!isRecord(value)) throw new Error(`${label}格式无效`);
  const { id, createdAt, question, selection, answer } = value;
  if (typeof id !== "string" || !id) throw new Error(`${label}缺少编号`);
  if (typeof createdAt !== "number" || !Number.isFinite(createdAt)) throw new Error(`${label}缺少时间`);
  if (typeof question !== "string") throw new Error(`${label}缺少问题`);
  if (selection !== null && !(isRecord(selection) && typeof selection.path === "string" && typeof selection.quote === "string")) throw new Error(`${label}的选区无效`);
  if (!isRecord(answer) || !Array.isArray(answer.sentences) || !Array.isArray(answer.evidence) || !Array.isArray(answer.limitations)) throw new Error(`${label}的回答无效`);
  for (const sentence of answer.sentences) {
    if (!isRecord(sentence) || typeof sentence.text !== "string" || !Array.isArray(sentence.citations)) throw new Error(`${label}的回答无效`);
  }
  return value as unknown as DocChatTurn;
}

/** 解析对话记录文件；格式不对时抛出原因。 */
export function parseDocChatFile(content: string, path: string): DocChatTurn[] {
  let data: unknown;
  try { data = JSON.parse(content); } catch { throw new Error("文件不是有效的 JSON"); }
  if (!isRecord(data) || data.version !== 1 || !Array.isArray(data.turns)) throw new Error("文件格式无效");
  if (data.path !== path) throw new Error("记录属于另一篇文档");
  return data.turns.map(parseTurn);
}

export function answerText(answer: LibraryAnswer): string {
  return [...answer.sentences.map((sentence) => sentence.text), ...answer.limitations].join("");
}

/** 带给模型的前几轮问答：只有文字，不带出处；过长时截断。 */
export function historyForPrompt(turns: readonly DocChatTurn[]): ChatTurnInput[] {
  return turns.slice(-DOC_CHAT_HISTORY_TURNS).map((turn) => ({
    question: turn.question.slice(0, HISTORY_QUESTION_CHARS),
    answer: answerText(turn.answer).slice(0, HISTORY_ANSWER_CHARS),
  }));
}

/** 读取一篇文档的对话记录。文件不存在时返回空列表；读失败或格式不对时抛出。 */
export async function loadDocChat(path: string): Promise<DocChatTurn[]> {
  const file = await api.readAppData(docChatFileName(path));
  if (!file.exists || file.content === null) return [];
  return parseDocChatFile(file.content, path);
}

/** 保存一篇文档的对话记录，只保留最近 DOC_CHAT_MAX_TURNS 轮。返回实际保存的轮次。 */
export async function saveDocChat(path: string, turns: readonly DocChatTurn[]): Promise<DocChatTurn[]> {
  const kept = turns.slice(-DOC_CHAT_MAX_TURNS);
  const file: DocChatFile = { version: 1, path, turns: kept };
  await api.writeAppData(docChatFileName(path), JSON.stringify(file));
  return kept;
}
