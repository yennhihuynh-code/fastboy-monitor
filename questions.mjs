// Questions from agents to the user, answered in the monitor window instead of the chat.
//
// One JSON file per question in %APPDATA%\newzensite-mcp\questions\<id>.json, shared by every
// MCP process and the monitor:
//   ask_user (MCP)  -> writes {status:"pending"} + logs a "question" event, then polls the file
//   monitor window  -> shows it with buttons; POST /answer writes {status:"answered", answer}

import { mkdirSync, readFileSync, writeFileSync, readdirSync, renameSync, unlinkSync, statSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { DATA_DIR, logEvent, sessionMeta } from "./activity.mjs";

export const Q_DIR = join(DATA_DIR, "questions");
const file = (id) => join(Q_DIR, `${id}.json`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function readQ(id) { try { return JSON.parse(readFileSync(file(id), "utf8")); } catch { return null; } }
function writeQ(q) {
  mkdirSync(Q_DIR, { recursive: true });
  const tmp = file(q.id) + ".tmp";
  writeFileSync(tmp, JSON.stringify(q));
  renameSync(tmp, file(q.id)); // atomic: readers never see half a file
}

// Pending questions (oldest first). Old files (> 2 days) are cleaned up on the way.
export function listQuestions({ pendingOnly = true } = {}) {
  let names = [];
  try { names = readdirSync(Q_DIR).filter((n) => n.endsWith(".json")); } catch { return []; }
  const out = [];
  for (const n of names) {
    const p = join(Q_DIR, n);
    try { if (Date.now() - statSync(p).mtimeMs > 2 * 86400000) { unlinkSync(p); continue; } } catch {}
    const q = readQ(n.slice(0, -5));
    if (q && (!pendingOnly || q.status === "pending")) out.push(q);
  }
  return out.sort((a, b) => a.ts.localeCompare(b.ts));
}

export function answerQuestion(id, answer, by = "monitor") {
  const q = readQ(String(id).replace(/[^\w-]/g, ""));
  if (!q) return { ok: false, error: "Không thấy câu hỏi." };
  if (q.status !== "pending") return { ok: false, error: "Câu hỏi đã được trả lời hoặc đã hết hạn." };
  const a = String(answer ?? "").trim();
  if (!a) return { ok: false, error: "Chưa chọn / nhập câu trả lời." };
  Object.assign(q, { status: "answered", answer: a, answered_at: new Date().toISOString(), answered_by: by });
  writeQ(q);
  logEvent({ type: "answer", qid: q.id, answer: a.slice(0, 300), project_id: q.project_id });
  return { ok: true };
}

// Blocks until the user answers in the monitor (or timeout). onTick(seconds) keeps the client alive.
export async function askUser({ question, options = [], allowText = true, projectId, context, timeoutMs = 15 * 60 * 1000, onTick, onCreated }) {
  const id = `${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;
  const q = {
    id, ts: new Date().toISOString(), ...sessionMeta(), status: "pending",
    question: String(question), options: options.map(String).filter(Boolean).slice(0, 8), allow_text: allowText !== false,
    project_id: projectId != null ? String(projectId) : undefined, context: context ? String(context).slice(0, 2000) : undefined,
  };
  writeQ(q);
  logEvent({ type: "question", qid: id, question: q.question.slice(0, 300), options: q.options, project_id: q.project_id });
  try { await onCreated?.(id); } catch {}
  const t0 = Date.now();
  let lastTick = 0;
  while (Date.now() - t0 < timeoutMs) {
    await sleep(700);
    const cur = readQ(id);
    if (!cur) return { status: "cancelled" };
    if (cur.status === "answered") return { status: "answered", answer: cur.answer, seconds: Math.round((Date.now() - t0) / 1000) };
    if (cur.status !== "pending") return { status: cur.status };
    if (onTick && Date.now() - lastTick > 15000) { lastTick = Date.now(); onTick(Math.round((Date.now() - t0) / 1000)); }
  }
  const cur = readQ(id);
  if (cur?.status === "answered") return { status: "answered", answer: cur.answer };
  if (cur) { cur.status = "timeout"; writeQ(cur); }
  logEvent({ type: "answer", qid: id, timeout: true, project_id: q.project_id });
  return { status: "timeout" };
}
