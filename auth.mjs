// Token handling for the Newzensite MCP.
//
// The token is kept in a file only this Windows user can read (%APPDATA%\newzensite-mcp\token),
// read fresh on every request, so a new token works at once — no restart, no setx.
// NEWZEN_TOKEN (env) is still used as a fallback.
//
// login() serves a one-time page on 127.0.0.1 with an input box. Whatever is pasted there
// (bare token, "authorization: Bearer …" line, or a whole Cookie header) never goes through
// the chat: candidates are tried against the API and the first one that works is saved.

import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync, existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { note, DATA_DIR } from "./activity.mjs";
import { seal, unseal, isSealed } from "./secret.mjs";

const PORTAL = (process.env.NEWZEN_API || "https://api.newzensite.com/api/v1/web_portal").replace(/\/$/, "").replace(/\/project$/, "");
export const TOKEN_FILE = join(DATA_DIR, "token");

const clean = (t) => String(t || "").replace(/^Bearer\s+/i, "").trim();

export function getToken() {
  try { const raw = readFileSync(TOKEN_FILE, "utf8").trim(); const t = clean(unseal(raw)); if (t) { if (!isSealed(raw)) saveToken(t); return t; } } catch {}
  return clean(process.env.NEWZEN_TOKEN);
}

export function tokenSource() {
  if (existsSync(TOKEN_FILE)) return { source: "file", path: TOKEN_FILE, saved_at: statSync(TOKEN_FILE).mtime.toISOString() };
  return clean(process.env.NEWZEN_TOKEN) ? { source: "env NEWZEN_TOKEN" } : { source: "none" };
}

function saveToken(t) {
  mkdirSync(dirname(TOKEN_FILE), { recursive: true });
  writeFileSync(TOKEN_FILE, seal(t), { encoding: "utf8", mode: 0o600 });
}

export async function checkToken(t = getToken()) {
  if (!t) return { ok: false, reason: "chưa có token" };
  try {
    const r = await fetch(`${PORTAL}/organization/site`, {
      headers: { Authorization: `Bearer ${t}`, Accept: "application/json", Origin: "https://apps.newzensite.com", Referer: "https://apps.newzensite.com/" },
    });
    return r.ok ? { ok: true } : { ok: false, reason: `HTTP ${r.status}` };
  } catch (e) {
    return { ok: false, reason: e.message };
  }
}

// Pull token-looking strings out of whatever the user pasted.
function candidates(input) {
  const s = String(input || "").trim();
  const out = [];
  const bearer = s.match(/bearer\s+([A-Za-z0-9._~+\/=-]{16,})/i);
  if (bearer) out.push(bearer[1]);
  // Cookie header / name=value pairs (values may be URL-encoded).
  for (const m of s.matchAll(/(?:^|[;\s])[^=;\s]+=([^;\s]{16,})/g)) {
    let v = m[1];
    try { v = decodeURIComponent(v); } catch {}
    out.push(v.replace(/^"|"$/g, ""));
    const inner = v.match(/[A-Za-z0-9_-]{30,}/g); // token wrapped in JSON etc.
    if (inner) out.push(...inner);
  }
  if (!/\s/.test(s)) out.push(s); // bare token
  for (const m of s.matchAll(/[A-Za-z0-9_-]{30,}/g)) out.push(m[0]);
  return [...new Set(out.map(clean).filter((x) => x.length >= 16))].slice(0, 40);
}

function openBrowser(url) {
  if (process.env.NEWZEN_NO_BROWSER === "1") return; // tests
  const cmd = process.platform === "win32" ? ["cmd", ["/c", "start", "", url]] : process.platform === "darwin" ? ["open", [url]] : ["xdg-open", [url]];
  try { spawn(cmd[0], cmd[1], { stdio: "ignore", detached: true, windowsHide: true }).unref(); } catch {}
}

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

// Generic one-time input page. o = {title, heading, okHeading, intro, steps (html), placeholder}
const PAGE = (o, action, msg = "", ok = false) => `<!doctype html><html lang="vi"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(o.title)}</title><style>
:root{--bg:#f6f7f9;--card:#fff;--ink:#1d2330;--muted:#5d6675;--line:#d9dde3;--accent:#2457d6;--ok:#137a3f;--err:#b3261e}
@media (prefers-color-scheme:dark){:root{--bg:#14171c;--card:#1d2128;--ink:#e8ebf0;--muted:#a3abb8;--line:#343a44;--accent:#7aa2ff;--ok:#5fd08f;--err:#ff8a80}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.55 system-ui,Segoe UI,sans-serif;padding:32px 16px}
main{max-width:640px;margin:0 auto;background:var(--card);border:1px solid var(--line);border-radius:12px;padding:28px}
h1{font-size:20px;margin:0 0 6px}p{margin:0 0 14px;color:var(--muted)}ol{padding-left:20px;margin:0 0 18px;color:var(--muted)}li{margin:4px 0}
code{background:var(--bg);border:1px solid var(--line);border-radius:4px;padding:0 4px;font-size:13px;color:var(--ink)}
textarea{width:100%;min-height:110px;padding:10px;border:1px solid var(--line);border-radius:8px;background:var(--bg);color:var(--ink);font:13px ui-monospace,Consolas,monospace}
button{margin-top:12px;background:var(--accent);color:#fff;border:0;border-radius:8px;padding:10px 18px;font-size:15px;cursor:pointer}
.msg{margin-top:14px;font-weight:600}.ok{color:var(--ok)}.err{color:var(--err)}</style></head><body><main>
<h1>${esc(ok ? o.okHeading : o.heading)}</h1>
${ok ? `<p class="msg ok">${esc(msg)}</p><p>Đóng tab này và quay lại Claude.</p>` : `
<p>${o.intro}</p>
<ol>${o.steps}</ol>
<form method="post" action="${action}"><textarea name="t" autofocus placeholder="${esc(o.placeholder)}"></textarea><button type="submit">Lưu</button></form>
${msg ? `<p class="msg err">${esc(msg)}</p>` : ""}`}
</main></body></html>`;

const pages = new Map(); // key -> {promise, url}: one page per kind at a time

// Serves a one-time page on 127.0.0.1/<nonce>. accept(input) -> {ok, message} decides and saves.
// Resolves {ok, message} once accept() succeeds, or on timeout.
export function inputPage(key, o, accept, { timeoutMs = 5 * 60 * 1000, open = true } = {}) {
  if (pages.has(key)) return pages.get(key).promise;
  const nonce = randomBytes(16).toString("hex");
  let done;
  const promise = new Promise((res) => { done = res; });
  const html = (...a) => ({ "Content-Type": "text/html; charset=utf-8", body: PAGE(o, ...a) });
  const server = createServer(async (req, res) => {
    const path = new URL(req.url, "http://x").pathname;
    if (path !== `/${nonce}`) { res.writeHead(404).end(); return; }
    const send = (h) => res.writeHead(200, { "Content-Type": h["Content-Type"] }).end(h.body);
    if (req.method === "GET") return send(html(`/${nonce}`));
    if (req.method !== "POST") { res.writeHead(405).end(); return; }
    let body = "";
    for await (const c of req) { body += c; if (body.length > 200000) break; }
    const input = new URLSearchParams(body).get("t") || "";
    let r;
    try { r = await accept(input); } catch (e) { r = { ok: false, message: e.message }; }
    if (r.ok) { send(html("", r.message, true)); finish({ ok: true, message: r.message }); }
    else send(html(`/${nonce}`, r.message));
  });
  const timer = setTimeout(() => finish({ ok: false, message: "Hết 5 phút chưa nhập." }), timeoutMs);
  function finish(r) {
    clearTimeout(timer);
    setTimeout(() => server.close(), 500);
    pages.delete(key);
    done(r);
  }
  const entry = { promise, url: null };
  pages.set(key, entry);
  server.listen(0, "127.0.0.1", () => {
    entry.url = `http://127.0.0.1:${server.address().port}/${nonce}`;
    note(`Đã mở trang nhập: ${o.heading}`);
    if (open) openBrowser(entry.url);
  });
  return promise;
}
export const inputPageUrl = (key) => pages.get(key)?.url || null;

const NZ_PAGE = {
  title: "Newzensite token",
  heading: "Nhập token Newzensite",
  okHeading: "Đã lưu token",
  intro: `Token chỉ lưu trên máy này (<code>${TOKEN_FILE}</code>), không đi qua chat.`,
  steps: `<li>Mở <code>apps.newzensite.com</code> (đã đăng nhập), bấm <b>F12</b>, vào tab <b>Network</b>, bấm <b>F5</b>.</li>
<li>Gõ <code>api.newzensite</code> vào ô lọc, bấm request <code>me</code> (ở cột Name), tab <b>Headers</b> → Request URL phải là <code>api.newzensite.com</code>.</li>
<li>Copy dòng <code>authorization: Bearer …</code> rồi dán vào đây (hoặc chuột phải request → Copy as cURL, dán cả đoạn). Cookie của trang <code>apps.newzensite.com</code> không dùng được.</li>`,
  placeholder: "authorization: Bearer ...",
};

// Opens the Newzensite token page and resolves once a working token is saved (or on timeout).
export function login(opts) {
  return inputPage("newzensite", NZ_PAGE, async (input) => {
    const list = candidates(input);
    for (const t of list) {
      if ((await checkToken(t)).ok) { saveToken(t); return { ok: true, message: "Token hợp lệ, MCP dùng được ngay, không cần khởi động lại." }; }
    }
    return { ok: false, message: list.length ? "Không có chuỗi nào dùng được (token sai hoặc đã hết hạn). Đăng nhập lại web rồi copy lại." : "Không thấy token trong nội dung vừa dán." };
  }, opts);
}
export const loginUrl = () => inputPageUrl("newzensite");
