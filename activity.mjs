// Activity log shared by every MCP process (Claude Code, Antigravity, …) on this machine.
// One JSON object per line in <DATA_DIR>\activity.jsonl; screenshots go to shots\.
// monitor.mjs tails this file and shows it live.
//
// DATA_DIR = %USERPROFILE%\.newzensite-mcp (override: NEWZEN_DATA_DIR). NOT %APPDATA%: the Claude
// desktop app is an MSIX package, so its writes to AppData\Roaming are silently redirected to
// Packages\Claude_…\LocalCache, and Claude and Antigravity would each see a different folder.

import { appendFileSync, mkdirSync, renameSync, statSync, writeFileSync, existsSync, copyFileSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";

export const DATA_DIR = process.env.NEWZEN_DATA_DIR || join(homedir(), ".newzensite-mcp");
const LEGACY_DIR = join(process.env.APPDATA || join(homedir(), ".config"), "newzensite-mcp");

// One-time move from the old %APPDATA% folder (as this process sees it): credentials are copied if
// missing here; the ticket log is merged (union by day + ticket id).
function migrate() {
  try {
    mkdirSync(DATA_DIR, { recursive: true });
    if (LEGACY_DIR === DATA_DIR || !existsSync(LEGACY_DIR)) return;
    for (const f of ["token", "crm_auth.json"]) {
      if (!existsSync(join(DATA_DIR, f)) && existsSync(join(LEGACY_DIR, f))) copyFileSync(join(LEGACY_DIR, f), join(DATA_DIR, f));
    }
    const lt = join(LEGACY_DIR, "tickets_log.json"), nt = join(DATA_DIR, "tickets_log.json");
    if (existsSync(lt)) {
      const read = (p) => { try { return JSON.parse(readFileSync(p, "utf8")) || []; } catch { return []; } };
      const cur = read(nt), keys = new Set(cur.map((r) => `${r.day}|${r.ticket_id}`));
      const add = read(lt).filter((r) => !keys.has(`${r.day}|${r.ticket_id}`));
      if (add.length) writeFileSync(nt, JSON.stringify([...cur, ...add], null, 1));
    }
  } catch {}
}
migrate();
export const LOG_FILE = join(DATA_DIR, "activity.jsonl");
export const SHOTS_DIR = join(DATA_DIR, "shots");
const MAX_LOG = 20 * 1024 * 1024;

const session = {
  id: `${process.pid}-${randomBytes(3).toString("hex")}`,
  client: "unknown",
  client_version: "",
  started: new Date().toISOString(),
};

// Version of this MCP server; the Monitor warns when a running client still uses an older one.
export const MCP_VERSION = "1.0.0";

export function setClient(info) {
  if (info?.name) session.client = info.name;
  if (info?.version) session.client_version = info.version;
  write({ type: "session", cwd: process.cwd(), server_version: MCP_VERSION });
}

function write(ev) {
  try {
    mkdirSync(DATA_DIR, { recursive: true });
    try { if (statSync(LOG_FILE).size > MAX_LOG) renameSync(LOG_FILE, LOG_FILE + ".1"); } catch {}
    appendFileSync(LOG_FILE, JSON.stringify({ ts: new Date().toISOString(), session: session.id, client: session.client, client_version: session.client_version, server_version: MCP_VERSION, ...ev }) + "\n");
  } catch {} // logging must never break a tool call
}

// Keep the log small and free of secrets: long strings (file contents) are cut.
function sanitize(v, depth = 0) {
  if (typeof v === "string") return v.length > 300 ? v.slice(0, 300) + `…[${v.length} ký tự]` : v;
  if (Array.isArray(v)) return v.slice(0, 30).map((x) => sanitize(x, depth + 1));
  if (v && typeof v === "object" && depth < 4) {
    const o = {};
    for (const [k, x] of Object.entries(v)) o[k] = /token|password|secret|authorization|cookie/i.test(k) ? "[ẩn]" : sanitize(x, depth + 1);
    return o;
  }
  return v;
}

let seq = 0;
export function callStart(tool, args) {
  const id = `${session.id}-${++seq}`;
  write({ type: "start", id, tool, project_id: args?.project_id != null ? String(args.project_id) : undefined, args: sanitize(args || {}) });
  return { id, t0: Date.now() };
}

// content = MCP content array returned by the tool.
export function callEnd(call, tool, content, isError) {
  const texts = [];
  const shots = [];
  for (const c of content || []) {
    if (c.type === "text") texts.push(c.text);
    else if (c.type === "image") {
      try {
        mkdirSync(SHOTS_DIR, { recursive: true });
        const name = `${call.id}-${shots.length + 1}.${(c.mimeType || "image/jpeg").split("/")[1]}`;
        writeFileSync(join(SHOTS_DIR, name), Buffer.from(c.data, "base64"));
        shots.push({ file: name, label: texts[texts.length - 1] || "" });
      } catch {}
    }
  }
  const text = texts.join("\n");
  write({
    type: "end", id: call.id, tool, ok: !isError, ms: Date.now() - call.t0,
    result: text.length > 4000 ? text.slice(0, 4000) + `\n…[${text.length} ký tự]` : text,
    shots,
  });
}

// Free-form progress lines (build batches, login page opened…).
export function note(message, extra = {}) { write({ type: "note", message, ...extra }); }

// Raw event (questions / answers).
export const logEvent = (ev) => write(ev);
export const sessionMeta = () => ({ session: session.id, client: session.client });
