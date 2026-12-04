// One place for "which AI does this person use". Every key belongs to the person on this machine and is stored
// only in <DATA_DIR>\ai_keys.json; it is sent only to that provider's own API.
//   claude  -> Anthropic SDK
//   openai  -> api.openai.com (chat/completions)
//   gemini  -> Google's OpenAI-compatible endpoint (chat/completions)
// askJson()  = one question, JSON answer (reading a popup note + posters).
// runAgent() = a tool loop: the model works with the newzensite MCP tools until it stops.

import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync, existsSync, readdirSync, statSync } from "node:fs";
import { seal, unseal } from "./secret.mjs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawn } from "node:child_process";
import { DATA_DIR } from "./activity.mjs";

const FILE = join(DATA_DIR, "ai_keys.json");
const OLD_FILE = join(DATA_DIR, "anthropic.json");
export const PROVIDERS = {
  claude: { label: "Claude", key: /^sk-ant-[\w-]{20,}$/, hint: "sk-ant-…", read: "claude-haiku-5-5", agent: "claude-sonnet-5-5" },
  openai: { label: "ChatGPT (OpenAI)", key: /^sk-(?!ant-)[\w-]{20,}$/, hint: "sk-…", base: "https://api.openai.com/v1" },
  gemini: { label: "Gemini", key: /^[\w.-]{30,}$/, hint: "key từ Google AI Studio", base: "https://generativelanguage.googleapis.com/v1beta/openai" },
};

function load() {
  try { const d = JSON.parse(readFileSync(FILE, "utf8")); for (const p of Object.keys(d.keys || {})) d.keys[p] = unseal(d.keys[p]); return { engine: d.engine || null, provider: d.provider || null, keys: d.keys || {}, models: d.models || {} }; } catch {}
  try { const k = JSON.parse(readFileSync(OLD_FILE, "utf8")).key; if (k) return { provider: "claude", keys: { claude: k }, models: {} }; } catch {}
  return { provider: null, keys: {}, models: {} };
}
function save(d) { mkdirSync(DATA_DIR, { recursive: true }); const keys = Object.fromEntries(Object.entries(d.keys || {}).map(([p, k]) => [p, seal(k)])); writeFileSync(FILE, JSON.stringify({ ...d, keys }, null, 1), { mode: 0o600 }); }

// ---------- Claude Code on this machine ----------
function onPath(name) {
  for (const dir of String(process.env.PATH || "").split(process.platform === "win32" ? ";" : ":"))
    for (const ext of process.platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""]) { const p = join(dir, name + ext); if (dir && existsSync(p)) return p; }
  return null;
}
function newestFile(root, file, depth = 5) {
  let best = null;
  const walk = (d, n) => {
    if (n < 0) return;
    let items; try { items = readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const it of items) {
      const p = join(d, it.name);
      if (it.isDirectory()) walk(p, n - 1);
      else if (it.name.toLowerCase() === file) { const t = statSync(p).mtimeMs; if (!best || t > best.t) best = { p, t }; }
    }
  };
  walk(root, depth);
  return best?.p || null;
}
export const claudeBin = () => process.env.NEWZEN_CLAUDE_BIN || onPath("claude") ||
  (process.platform === "win32" ? newestFile(join(process.env.LOCALAPPDATA || "", "Claude-Data"), "claude.exe") : null);
// Without the desktop session's own variables the CLI uses the person's login. A build can take minutes, so tools get time.
export const cliEnv = () => ({ ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CLAUDE|CLAUDECODE|ANTHROPIC)/i.test(k))), NEWZEN_NO_MONITOR: "1", MCP_TOOL_TIMEOUT: "7200000" });
export function cliRun(args, { input = "", cwd, timeoutMs = 300000 } = {}) {
  return new Promise((res) => {
    const bin = claudeBin();
    if (!bin) return res({ code: -1, out: "", err: "Không tìm thấy Claude Code." });
    const p = spawn(bin, args, { env: cliEnv(), cwd, windowsHide: true });
    let out = "", err = "";
    const t = setTimeout(() => p.kill(), timeoutMs);
    p.stdout.on("data", (d) => { out += d; }); p.stderr.on("data", (d) => { err += d; });
    p.on("close", (code) => { clearTimeout(t); res({ code, out, err }); }); p.on("error", (e) => { clearTimeout(t); res({ code: -1, out, err: e.message }); });
    p.stdin.on("error", () => {}); p.stdin.end(input);
  });
}
const cli = { at: 0, ok: false };
export async function refreshCli(force = false) {
  if (force || Date.now() - cli.at > 60000) {
    cli.at = Date.now();
    const r = await cliRun(["auth", "status"], { timeoutMs: 20000 });
    try { cli.ok = JSON.parse(r.out).loggedIn === true; } catch { cli.ok = false; }
  }
  return cli.ok;
}
const keyReady = (use) => { const d = load(); return !!(d.provider && d.keys[d.provider] && modelOf(d, d.provider, use)); };
// The engine picked by the person, else whatever works: Claude Code first (no extra cost on top of the plan), then the key.
export function engine(use = "agent") {
  const want = load().engine;
  if (want === "key") return keyReady(use) ? "key" : null;
  if (want === "claude") return cli.ok ? "claude" : null;
  return cli.ok ? "claude" : keyReady(use) ? "key" : null;
}
export function setEngine(e) { const d = load(); d.engine = ["key", "claude"].includes(e) ? e : null; save(d); return aiStatus(); }

async function cliAsk({ system, text, images, schema, use }) {
  const dir = mkdtempSync(join(tmpdir(), "nz-ask-"));
  try {
    const names = [];
    for (const [i, im] of images.entries()) {
      const r = await fetch(im.url);
      if (!r.ok) throw new Error(`Không tải được ảnh ${im.name || ""} (${r.status}).`);
      const ext = { "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif" }[(r.headers.get("content-type") || "").split(";")[0]] || "png";
      names.push(`image${i + 1}.${ext}`); writeFileSync(join(dir, names[i]), Buffer.from(await r.arrayBuffer()));
    }
    const model = use === "read" ? "haiku" : "sonnet";
    const input = text + (names.length ? `\n\nThe images are files in the current folder: ${names.map((n, i) => `Image #${i + 1} = ${n}`).join(", ")}. Open every one with the Read tool before answering.` : "");
    const r = await cliRun(["-p", "--model", model, "--output-format", "json", "--json-schema", JSON.stringify(schema), "--tools", names.length ? "Read" : "", "--strict-mcp-config", "--setting-sources", "", "--no-session-persistence", "--append-system-prompt", system], { input, cwd: dir });
    let j; try { j = JSON.parse(r.out); } catch { throw new Error("Claude Code: " + (r.err || r.out || "không trả lời").slice(0, 250)); }
    if (j.is_error) { if (/not logged in|login/i.test(j.result || "")) { cli.ok = false; cli.at = Date.now(); throw new Error("Claude Code chưa đăng nhập (chạy login-claude.ps1)."); } throw new Error("Claude Code: " + String(j.result || j.subtype).slice(0, 250)); }
    const u = j.usage || {};
    return { data: j.structured_output || parseJson(j.result), usage: { model: "Claude Code " + model, input: (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0), output: u.output_tokens || 0 } };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

const modelOf = (d, p, use) => d.models?.[p]?.[use] || PROVIDERS[p][use] || "";
// Never returns a key, only its last 4 characters.
export function aiStatus() {
  const d = load();
  return {
    engine: engine(), engine_pick: d.engine, claude_code: cli.ok, claude_bin: !!claudeBin(),
    provider: d.provider && d.keys[d.provider] ? d.provider : null,
    providers: Object.fromEntries(Object.entries(PROVIDERS).map(([p, v]) => [p, {
      label: v.label, hint: v.hint, set: !!d.keys[p], tail: d.keys[p] ? "…" + d.keys[p].slice(-4) : "",
      read: modelOf(d, p, "read"), agent: modelOf(d, p, "agent"),
    }])),
  };
}
export const aiReady = (use = "agent") => !!engine(use);

const fail = (p, status, body) => {
  const name = PROVIDERS[p].label;
  if (status === 401 || status === 403) return new Error(`${name}: key bị từ chối (${status}).`);
  if (status === 429) return new Error(`${name}: hết lượt hoặc gọi quá nhanh (429). Chờ rồi thử lại, hoặc kiểm tra hạn mức của key.`);
  return new Error(`${name}: lỗi ${status}. ${String(body).replace(/\s+/g, " ").slice(0, 250)}`);
};

// Models this key can use, newest first when the API says so. Also proves the key works.
export async function listModels(p, key = load().keys[p]) {
  if (!PROVIDERS[p]) throw new Error("Không có AI này.");
  if (!key) throw new Error("Chưa có key.");
  const r = p === "claude"
    ? await fetch("https://api.anthropic.com/v1/models?limit=100", { headers: { "x-api-key": key, "anthropic-version": "2023-06-01" } })
    : await fetch(`${PROVIDERS[p].base}/models`, { headers: { Authorization: `Bearer ${key}` } });
  const text = await r.text();
  if (!r.ok) throw fail(p, /API key not valid|API_KEY_INVALID/i.test(text) ? 401 : r.status, text);
  const ids = (JSON.parse(text).data || []).sort((a, b) => (b.created || 0) - (a.created || 0)).map((m) => String(m.id).replace(/^models\//, ""));
  return ids.filter((id) => !/embed|whisper|tts|audio|image|dall-e|moderation|realtime|transcribe|veo|imagen|aqa|live/i.test(id));
}

// { provider, key?, read?, agent?, remove?, use? }
export async function saveAi(b) {
  const d = load(), p = b.provider;
  if (!PROVIDERS[p]) throw new Error("Chọn Claude, ChatGPT hoặc Gemini.");
  if (b.remove) { delete d.keys[p]; if (d.provider === p) d.provider = Object.keys(d.keys)[0] || null; save(d); return aiStatus(); }
  if (b.key) {
    const key = String(b.key).trim();
    if (!PROVIDERS[p].key.test(key)) throw new Error(`Key không đúng dạng (${PROVIDERS[p].hint}).`);
    await listModels(p, key); // a wrong key stops here and is not saved
    d.keys[p] = key;
  }
  if (!d.keys[p]) throw new Error("Chưa có key.");
  d.models[p] = { read: b.read || modelOf(d, p, "read"), agent: b.agent || modelOf(d, p, "agent") };
  d.provider = p;
  save(d);
  return aiStatus();
}

async function claudeClient(key) {
  try { const { default: Anthropic } = await import("@anthropic-ai/sdk"); return new Anthropic({ apiKey: key }); }
  catch { throw new Error("Chưa cài thư viện @anthropic-ai/sdk (chạy npm install trong thư mục tool)."); }
}
const claudeErr = (e) => (e?.status ? fail("claude", e.status, e.message) : e);

async function chat(p, key, body, signal) {
  const r = await fetch(`${PROVIDERS[p].base}/chat/completions`, {
    method: "POST", signal, headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` }, body: JSON.stringify(body),
  });
  const text = await r.text();
  if (!r.ok) throw fail(p, r.status, text);
  const j = JSON.parse(text);
  if (!j.choices?.[0]?.message) throw new Error(`${PROVIDERS[p].label}: không có câu trả lời.`);
  return j;
}

function current(use) {
  const d = load(), p = d.provider;
  if (!p || !d.keys[p]) throw new Error("Chưa nhập key AI (tab ⚙ AI).");
  const model = modelOf(d, p, use);
  if (!model) throw new Error(`Chưa chọn model cho ${PROVIDERS[p].label} (tab ⚙ AI).`);
  return { p, key: d.keys[p], model };
}

// images: [{ url }] — downloaded here, so the CRM link itself is never handed to the provider.
export async function askJson({ system, text, images = [], schema, use = "read", maxTokens = 4000 }) {
  if (engine(use) === "claude") return cliAsk({ system, text, images, schema, use });
  const { p, key, model } = current(use);
  const pics = [];
  for (const im of images) {
    const r = await fetch(im.url);
    if (!r.ok) throw new Error(`Không tải được ảnh ${im.name || ""} (${r.status}).`);
    const type = (r.headers.get("content-type") || "image/png").split(";")[0];
    pics.push({ type: /^image\/(png|jpeg|webp|gif)$/.test(type) ? type : "image/png", data: Buffer.from(await r.arrayBuffer()).toString("base64") });
  }
  let raw, usage;
  if (p === "claude") {
    const client = await claudeClient(key);
    const content = [{ type: "text", text }];
    pics.forEach((x, i) => content.push({ type: "text", text: `Image #${i + 1}:` }, { type: "image", source: { type: "base64", media_type: x.type, data: x.data } }));
    let res;
    try { res = await client.messages.create({ model, max_tokens: maxTokens, system, output_config: { effort: use === "read" ? "low" : "high", format: { type: "json_schema", schema } }, messages: [{ role: "user", content }] }); }
    catch (e) { throw claudeErr(e); }
    if (res.stop_reason === "refusal") throw new Error("AI từ chối trả lời yêu cầu này.");
    if (res.stop_reason === "max_tokens") throw new Error("AI trả lời quá dài, bị cắt giữa chừng.");
    raw = res.content.find((b) => b.type === "text")?.text;
    usage = { input: res.usage?.input_tokens, output: res.usage?.output_tokens };
  } else {
    const content = [{ type: "text", text }];
    pics.forEach((x, i) => content.push({ type: "text", text: `Image #${i + 1}:` }, { type: "image_url", image_url: { url: `data:${x.type};base64,${x.data}` } }));
    const j = await chat(p, key, {
      model, messages: [{ role: "system", content: system }, { role: "user", content }],
      response_format: { type: "json_schema", json_schema: { name: "answer", schema } },
    });
    if (j.choices[0].finish_reason === "length") throw new Error("AI trả lời quá dài, bị cắt giữa chừng.");
    raw = j.choices[0].message.content;
    usage = { input: j.usage?.prompt_tokens, output: j.usage?.completion_tokens };
  }
  return { data: parseJson(raw), usage: { ...usage, model } };
}
export function parseJson(raw) {
  const s = String(raw || "");
  const a = s.indexOf("{"), b = s.lastIndexOf("}");
  if (a < 0 || b < a) throw new Error("AI không trả về đúng dạng JSON.");
  try { return JSON.parse(s.slice(a, b + 1)); } catch { throw new Error("AI trả về JSON bị lỗi."); }
}

// tools: [{ name, description, inputSchema }]; callTool(name, args) -> { text, images: [{ mimeType, data }], isError }
export async function runAgent({ system, prompt, tools, callTool, onText = () => {}, onUsage = () => {}, signal, maxTurns = 60 }) {
  const { p, key, model } = current("agent");
  const check = () => { if (signal?.aborted) throw new Error("Đã dừng."); };
  const total = { input: 0, output: 0, cached: 0, turns: 0, model };
  const safe = async (name, args) => { try { return await callTool(name, args); } catch (e) { return { text: `Lỗi: ${e.message}`, images: [], isError: true }; } };

  if (p === "claude") {
    const client = await claudeClient(key);
    const messages = [{ role: "user", content: prompt }];
    const defs = tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.inputSchema }));
    while (total.turns < maxTurns) {
      check();
      let res;
      try { res = await client.messages.stream({ model, max_tokens: 32000, system, tools: defs, messages, cache_control: { type: "ephemeral" } }, { signal }).finalMessage(); }
      catch (e) { check(); throw claudeErr(e); }
      total.turns++; total.input += (res.usage?.input_tokens || 0) + (res.usage?.cache_creation_input_tokens || 0); total.cached += res.usage?.cache_read_input_tokens || 0; total.output += res.usage?.output_tokens || 0;
      onUsage({ ...total });
      messages.push({ role: "assistant", content: res.content });
      const text = res.content.filter((b) => b.type === "text").map((b) => b.text).join("\n").trim();
      if (text) onText(text);
      if (res.stop_reason === "refusal") throw new Error("AI từ chối làm yêu cầu này.");
      if (res.stop_reason === "max_tokens") throw new Error("AI trả lời quá dài, bị cắt giữa chừng.");
      const calls = res.content.filter((b) => b.type === "tool_use");
      if (!calls.length) return { text, usage: total };
      const results = [];
      for (const c of calls) {
        check();
        const r = await safe(c.name, c.input || {});
        results.push({ type: "tool_result", tool_use_id: c.id, is_error: !!r.isError, content: [{ type: "text", text: r.text || "(trống)" }, ...r.images.map((x) => ({ type: "image", source: { type: "base64", media_type: x.mimeType, data: x.data } }))] });
      }
      messages.push({ role: "user", content: results });
    }
  } else {
    const messages = [{ role: "system", content: system }, { role: "user", content: prompt }];
    const defs = tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.inputSchema } }));
    while (total.turns < maxTurns) {
      check();
      const j = await chat(p, key, { model, messages, tools: defs }, signal);
      total.turns++; total.input += j.usage?.prompt_tokens || 0; total.output += j.usage?.completion_tokens || 0; total.cached += j.usage?.prompt_tokens_details?.cached_tokens || 0;
      onUsage({ ...total });
      const m = j.choices[0].message;
      messages.push(m); // sent back untouched: Gemini keeps its thought signature inside tool_calls
      const text = String(m.content || "").trim();
      if (text) onText(text);
      if (j.choices[0].finish_reason === "length") throw new Error("AI trả lời quá dài, bị cắt giữa chừng.");
      if (!m.tool_calls?.length) return { text, usage: total };
      const pics = [];
      for (const c of m.tool_calls) {
        check();
        let args = null;
        try { args = JSON.parse(c.function.arguments || "{}"); } catch {}
        const r = args ? await safe(c.function.name, args) : { text: "Tham số không phải JSON hợp lệ, gọi lại.", images: [] };
        messages.push({ role: "tool", tool_call_id: c.id, content: r.text || "(trống)" });
        for (const x of r.images) pics.push({ type: "image_url", image_url: { url: `data:${x.mimeType};base64,${x.data}` } });
      }
      // Tool messages carry text only here, so pictures follow in their own message.
      if (pics.length) messages.push({ role: "user", content: [{ type: "text", text: "Ảnh do các tool vừa rồi trả về:" }, ...pics] });
    }
  }
  throw new Error(`Dừng vì quá ${maxTurns} lượt mà chưa xong.`);
}
