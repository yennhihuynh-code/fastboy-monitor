// Fastboy CRM (crm.fastboy.dev) — read tickets through its Hasura GraphQL API.
//
// Auth: a short-lived JWT (≈30 min) sent as "Authorization: Bearer", renewed through
// POST /api/auth/refresh_jwt_token (refresh token in the body and/or the session cookie).
// Credentials are pasted once on a local page (crmLogin) and kept in
// %APPDATA%\newzensite-mcp\crm_auth.json — never through the chat.
//
// Read-only on purpose: nothing here posts replies or changes tickets.

import { mkdirSync, readFileSync, writeFileSync, existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { inputPage } from "./auth.mjs";
import { DATA_DIR } from "./activity.mjs";
import { seal, unseal, isSealed } from "./secret.mjs";

const SYS = (process.env.CRM_API || "https://sys.crm.fastboy.dev/api").replace(/\/$/, "");
export const CRM_WEB = "https://crm.fastboy.dev";
export const CRM_FILE = join(DATA_DIR, "crm_auth.json");
const HEADERS = { "Content-Type": "application/json", Accept: "application/json", Origin: CRM_WEB, Referer: CRM_WEB + "/" };

// ---------- credentials ----------
function load() {
  try { const raw = readFileSync(CRM_FILE, "utf8").trim(); const a = JSON.parse(unseal(raw)) || {}; if (!isSealed(raw) && Object.keys(a).length) writeFileSync(CRM_FILE, seal(raw), { encoding: "utf8", mode: 0o600 }); return a; } catch { return {}; }
}
function save(a) {
  mkdirSync(dirname(CRM_FILE), { recursive: true });
  writeFileSync(CRM_FILE, seal(JSON.stringify({ ...a, saved_at: new Date().toISOString() })), { encoding: "utf8", mode: 0o600 });
}

function jwtClaims(t) {
  try { return JSON.parse(Buffer.from(t.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8")); } catch { return null; }
}
const expiresSoon = (t) => { const c = t && jwtClaims(t); return !c?.exp || c.exp * 1000 - Date.now() < 60_000; };

// Merge Set-Cookie headers into a "a=1; b=2" cookie string.
function mergeCookies(cookie, setCookies) {
  const jar = new Map();
  for (const p of String(cookie || "").split(/;\s*/)) { const i = p.indexOf("="); if (i > 0) jar.set(p.slice(0, i).trim(), p.slice(i + 1)); }
  for (const sc of setCookies || []) {
    const first = sc.split(";")[0]; const i = first.indexOf("=");
    if (i <= 0) continue;
    const name = first.slice(0, i).trim(), val = first.slice(i + 1);
    if (!val || /max-age=0|expires=thu, 01 jan 1970/i.test(sc)) jar.delete(name); else jar.set(name, val);
  }
  return [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
}

async function refresh(a) {
  if (!a.refreshToken && !a.cookie) throw new Error("Không có refresh token / cookie để làm mới phiên CRM.");
  const r = await fetch(`${SYS}/auth/refresh_jwt_token`, {
    method: "POST",
    headers: { ...HEADERS, ...(a.cookie ? { Cookie: a.cookie } : {}) },
    body: a.refreshToken ? JSON.stringify({ refreshToken: a.refreshToken }) : undefined,
    signal: AbortSignal.timeout(15_000),
  }).catch((e) => { throw new Error(netMsg(e)); });
  const body = await r.text().catch(() => "");
  // Never log secrets: only status, cookie names, response shape.
  const shape = body.replace(/eyJ[\w-]+\.[\w-]+\.[\w-]+/g, "<jwt>").replace(/[A-Za-z0-9_\-]{24,}/g, "<x>").slice(0, 300);
  const why = { status: r.status, sent_cookie_names: String(a.cookie || "").split(/;\s*/).map((p) => p.split("=")[0]).filter(Boolean), sent_body: !!a.refreshToken, response: shape, set_cookie_names: (r.headers.getSetCookie?.() || []).map((c) => c.split("=")[0]) };
  try { writeFileSync(join(DATA_DIR, "crm_refresh_debug.json"), JSON.stringify({ at: new Date().toISOString(), ...why }, null, 1)); } catch {}
  if (!r.ok) throw Object.assign(new Error(`làm mới phiên bị CRM trả HTTP ${r.status} (${shape.slice(0, 120)})`), { auth: true });
  let j = {}; try { j = JSON.parse(body); } catch {}
  if (!j.token) j.token = j.data?.token || j.accessToken || j.access_token || j.data?.accessToken;
  if (!j.token) throw Object.assign(new Error("Làm mới phiên CRM không trả token"), { auth: true });
  const next = { ...a, token: j.token, refreshToken: j.refreshToken || a.refreshToken, cookie: mergeCookies(a.cookie, r.headers.getSetCookie?.()) || a.cookie };
  return next;
}

const isAuthError = (status, j) => status === 401 || status === 403 ||
  (j?.errors || []).some((e) => /invalid-jwt|access-denied|jwt|unauthori[sz]ed/i.test(`${e.extensions?.code} ${e.message}`));

async function rawGql(a, query, variables, op) {
  const r = await fetch(`${SYS}/graphql${op ? "?" + op : ""}`, {
    method: "POST",
    headers: { ...HEADERS, ...(a.token ? { Authorization: `Bearer ${a.token}` } : {}), ...(a.cookie ? { Cookie: a.cookie } : {}) },
    body: JSON.stringify({ operationName: op, query, variables }),
    signal: AbortSignal.timeout(25_000),
  }).catch((e) => { throw new Error(netMsg(e)); });
  const j = await r.json().catch(() => null);
  return { status: r.status, j };
}

// A dead network / blocked CRM must fail fast, or the Monitor board sits on "Đang tải" forever.
function netMsg(e) {
  if (e?.name === "TimeoutError" || e?.name === "AbortError") return "CRM không phản hồi (quá 25 giây). Kiểm tra mạng / VPN rồi thử lại.";
  return `Không kết nối được CRM (${e?.cause?.code || e?.message || "lỗi mạng"}). Kiểm tra mạng / VPN rồi thử lại.`;
}

// The Chrome extension hands over a new token as soon as the CRM tab renews it (checked every 2 minutes).
// Seen on 2026-12-02: the new token came 35 s after the old one ended.
// So an expired token first waits a little for the next one before a person is bothered.
async function waitForBridge(old, ms = 75_000) {
  if (!old.bridge_at) return false;
  // Extension silent for over 40 min = Chrome/CRM tab closed: waiting won't bring a token, fail now.
  if (Date.now() - Date.parse(old.bridge_at) > 40 * 60_000) return false;
  if (process.env.NEWZEN_NO_LOGIN === "1") ms = Math.min(ms, 30_000); // Monitor: don't hold the board long
  for (const t0 = Date.now(); Date.now() - t0 < ms; ) {
    const c = load();
    if (c.token && c.token !== old.token && !expiresSoon(c.token)) return true;
    await new Promise((r) => setTimeout(r, 1500));
  }
  return false;
}
const CRM_HELP = "Phiên CRM hết hạn. Mở tab crm.fastboy.dev trên Chrome (đã đăng nhập, extension Newzen CRM bridge đang bật), chờ tối đa 2 phút rồi thử lại.";

let refreshing = null;
// GraphQL call with automatic renew; opens the login page when the session is gone.
export async function gql(op, query, variables = {}, retried = false) {
  let a = load();
  if (!a.token && !a.refreshToken && !a.cookie) {
    if (process.env.NEWZEN_NO_LOGIN === "1" || retried) throw new Error("Chưa có phiên CRM. Cài extension Newzen CRM bridge (thư mục crm-bridge) rồi mở tab crm.fastboy.dev, hoặc bấm Kết nối lại CRM trên Monitor.");
    const l = await crmLogin();
    if (!l.ok) throw new Error(l.message);
    return gql(op, query, variables, true);
  }
  if (expiresSoon(a.token) && (a.refreshToken || a.cookie)) {
    try { a = await (refreshing ||= refresh(a).then((n) => { save(n); return n; }).finally(() => { refreshing = null; })); } catch {}
  }
  const { status, j } = await rawGql(a, query, variables, op);
  if (isAuthError(status, j)) {
    if (!retried) {
      try { const n = await refresh(a); save(n); return gql(op, query, variables, true); } catch {}
      if (await waitForBridge(a)) return gql(op, query, variables, true);
    }
    if (process.env.NEWZEN_NO_LOGIN === "1" || a.bridge_at) throw new Error(CRM_HELP);
    const l = await crmLogin();
    if (!l.ok) throw new Error(l.message);
    return gql(op, query, variables, true);
  }
  if (!j) throw new Error(`CRM trả về không phải JSON (HTTP ${status})`);
  if (j.errors?.length) throw new Error("CRM: " + j.errors.map((e) => e.message).join("; "));
  return j.data;
}

// Keep the CRM session alive (called periodically by the Monitor): renew the JWT once it has
// less than 10 minutes left, so the refresh token / cookie never sits unused long enough to expire.
// Never opens the login page; returns a short status for logging.
export async function crmKeepAlive() {
  const a = load();
  if (!a.refreshToken && !a.cookie) return { ok: false, reason: "no-session" };
  const c = a.token ? jwtClaims(a.token) : null;
  if (c?.exp && c.exp * 1000 - Date.now() > 10 * 60_000) return { ok: true, skipped: true };
  try {
    const n = await (refreshing ||= refresh(a).then((x) => { save(x); return x; }).finally(() => { refreshing = null; }));
    const nc = jwtClaims(n.token);
    return { ok: true, token_expires: nc?.exp ? new Date(nc.exp * 1000).toISOString() : undefined };
  } catch (e) {
    return { ok: false, reason: e.message };
  }
}

// Token pushed by the "Newzen CRM bridge" Chrome extension (cookie CrmAuth of the user's own CRM tab).
// Since the Keycloak switch the CRM gives no refresh token we can use; the browser tab keeps CrmAuth
// fresh and the extension hands each new one to the Monitor. Saved only if the CRM accepts it.
export async function crmSetToken(token) {
  const t = String(token || "").replace(/^Bearer\s+/i, "").trim();
  const c = jwtClaims(t);
  if (!c?.exp) return { ok: false, error: "không phải token CRM" };
  if (c.exp * 1000 < Date.now()) return { ok: false, error: "token đã hết hạn" };
  const cur = load();
  if (cur.token === t) return { ok: true, same: true, user: c.name, expires: new Date(c.exp * 1000).toISOString() };
  const { status, j } = await rawGql({ token: t }, "query Me { ticket_ticket_view_get_list_ticket_view }", {}, "Me");
  if (isAuthError(status, j) || !j?.data) return { ok: false, error: `CRM từ chối token (HTTP ${status})` };
  save({ token: t, bridge_at: new Date().toISOString() });
  return { ok: true, user: c.name, expires: new Date(c.exp * 1000).toISOString() };
}

export function crmStatus() {
  const a = load();
  const c = a.token ? jwtClaims(a.token) : null;
  return {
    saved: existsSync(CRM_FILE),
    path: CRM_FILE,
    saved_at: existsSync(CRM_FILE) ? statSync(CRM_FILE).mtime.toISOString() : undefined,
    user: c?.name,
    token_expires: c?.exp ? new Date(c.exp * 1000).toISOString() : undefined,
    can_refresh: !!(a.refreshToken || a.cookie),
    bridge_at: a.bridge_at || undefined,
  };
}
export const crmMe = () => { const c = jwtClaims(load().token || ""); return c ? { id: c.id || c.sub, name: c.name, email: c.preferred_username || c.email } : null; };

// The login token's subject is not always the CRM user id (since the Dec 2026 auth change the token
// carries the identity-provider id). Tickets are assigned by CRM user id, so look it up once by email/name.
let myIdCache = { key: "", id: null };
export async function crmMyId() {
  const me = crmMe();
  if (!me) return null;
  const key = `${me.id}|${me.email}|${me.name}`;
  if (myIdCache.key === key && myIdCache.id) return myIdCache.id;
  let id = me.id;
  try {
    const where = me.email ? { email: { _eq: me.email } } : { name: { _eq: me.name } };
    const d = await gql("CrmMyId", "query CrmMyId($w: user_bool_exp) { user(where: $w, limit: 1) { id } }", { w: where });
    if (d?.user?.[0]?.id) id = d.user[0].id;
  } catch {}
  myIdCache = { key, id };
  return id;
}

// ---------- login page ----------
function parsePaste(input) {
  // "Copy as cURL (cmd)" escapes with ^ ; undo that first.
  const s = String(input || "").replace(/\^(.)/g, "$1");
  const out = { tokens: [], refreshToken: null, cookie: null };
  // "Copy as cURL": -H 'cookie: …' / -b '…' / --cookie "…"
  const cu = s.match(/(?:-H|--header)\s+(['"])cookie:\s*([^'"]+)\1/i) || s.match(/(?:-b|--cookie)\s+(['"])([^'"]+)\1/);
  if (cu) out.cookie = cu[2].trim();
  out.tokens = [...new Set(s.match(/eyJ[\w-]+\.[\w-]+\.[\w-]+/g) || [])];
  // "refreshToken":"…" (JSON), refreshToken: … (DevTools preview), or the bare value alone.
  const rt = s.match(/refresh_?token["']?\s*[:=]\s*["']?([^"'\s,;}]{16,})/i);
  if (rt) out.refreshToken = rt[1];
  const bare = s.trim().replace(/^["']|["']$/g, "");
  if (!rt && !/\s/.test(bare) && bare.length >= 16 && !/^eyJ/.test(bare) && !bare.includes("=")) out.refreshToken = bare;
  const cl = out.cookie ? null : s.match(/(?:^|\n)\s*cookie\s*:?\s*\n?\s*([^\n]+=[^\n]+)/i);
  if (out.cookie) {}
  else if (cl) out.cookie = cl[1].trim();
  // "Copy value" of the cookie header: bare "a=1; b=2" (or a single "a=1").
  else if (/^[^\s=;]+=[^;\s]+(;\s*[^\s=;]+=[^;\n]*)*;?\s*$/.test(s.trim())) out.cookie = s.trim();
  return out;
}

const CRM_PAGE = {
  title: "Fastboy CRM",
  heading: "Kết nối Fastboy CRM",
  okHeading: "Đã kết nối CRM",
  intro: "Chỉ lưu trên máy này (<code>%USERPROFILE%\\.newzensite-mcp\\crm_auth.json</code>), không đi qua chat. MCP chỉ <b>đọc</b> ticket, không gửi reply.",
  steps: `<li><b>Cách nên dùng (tự gia hạn):</b> mở <code>chrome://extensions</code>, bật <b>Developer mode</b>, bấm <b>Load unpacked</b>, chọn thư mục <code>crm-bridge</code> của tool. Mở <code>crm.fastboy.dev</code> và đăng nhập, để tab đó mở. Extension tự gửi token, không cần dán gì, đóng trang này được.</li>
<li><b>Cách tạm, chỉ 30 phút:</b> ở tab CRM bấm <b>F12</b> → <b>Application</b> → <b>Cookies</b> → <code>https://sys.crm.fastboy.dev</code>, copy Value của <code>CrmAuth</code> rồi dán <code>CrmAuth=giá trị</code> vào đây.</li>`,
  placeholder: "CrmAuth=...",
};

export function crmLogin(opts) {
  return inputPage("crm", CRM_PAGE, async (input) => {
    const p = parsePaste(input);
    try { writeFileSync(join(DATA_DIR, "crm_paste_debug.json"), JSON.stringify({ at: new Date().toISOString(), length: String(input).length, starts: String(input).slice(0, 12).replace(/[A-Za-z0-9]/g, "x"), tokens: p.tokens.length, refreshToken: !!p.refreshToken, cookie_names: String(p.cookie || "").split(/;\s*/).map((x) => x.split("=")[0]).filter(Boolean) }, null, 1)); } catch {}
    if (!p.tokens.length && !p.refreshToken && !p.cookie) return { ok: false, message: "Không thấy cookie hoặc token trong nội dung vừa dán." };
    const test = async (a) => { const { status, j } = await rawGql(a, "query Me { ticket_ticket_view_get_list_ticket_view }", {}, "Me"); return !isAuthError(status, j) && !!j?.data; };
    const who = (t) => (jwtClaims(t)?.name ? " (" + jwtClaims(t).name + ")" : "");
    // Diagnostics shown on the page: cookie NAMES only (never values) + why the renew failed.
    const names = String(p.cookie || "").split(/;\s*/).map((x) => x.split("=")[0].trim()).filter(Boolean);
    let why = p.cookie || p.refreshToken ? "" : "token dán tay không tự gia hạn";
    // 1) the cookie / refresh token really renews the session → best case
    if (p.cookie || p.refreshToken) {
      try {
        const a = await refresh({ cookie: p.cookie, refreshToken: p.refreshToken });
        if (await test(a)) { save(a); return { ok: true, message: `Đã kết nối CRM${who(a.token)}. Phiên tự làm mới, không cần kết nối lại.` }; }
        why = "làm mới được nhưng token mới không dùng được";
      } catch (e) { why = e.message; }
    }
    const SHORT = `Đã kết nối, nhưng chỉ được 30 phút. Lý do: ${why}. Cookie đã dán: ${names.length ? names.join(", ") : "(không có)"}. Gửi dòng này cho Claude (chỉ có tên cookie, không có giá trị).`;
    // 2) a pasted access token that still works (no working refresh → only until it expires)
    for (const t of p.tokens) {
      if (await test({ token: t })) { save({ token: t }); return { ok: true, message: SHORT }; }
    }
    if (p.cookie && await test({ cookie: p.cookie })) { save({ cookie: p.cookie }); return { ok: true, message: "Đã kết nối CRM bằng cookie." }; }
    return { ok: false, message: "Không dùng được (phiên đã hết hạn hoặc copy nhầm request). Tải lại CRM rồi copy lại." };
  }, opts);
}

// ---------- tickets ----------
const Q_VIEWS = "query GetListTicketView { ticket_ticket_view_get_list_ticket_view }";
const Q_LIST = `query ListTickets($inputObj: ticket_list_by_view_v2_input!) { ticket_list_by_view_v2(input_obj: $inputObj) {
  total_items data { id externalId subject status priority type assignee company contact createdAt updatedAt dueDate lastUpdatedComment } } }`;
const Q_DETAIL = `query GetTicketDetail($id: Int!) { ticket_ticket_detail(inputObj: { id: $id }) {
  assignee { id } assigneeGroup { id } attachments company { id name whmcsId } contactEmail contactName contactNote contactPhone
  createdAt creator { id name } dueDate externalId followers id priority status subject tags type updatedAt description
  parent { id: internalId subject } totalSubTasks: subTasks ticketMacro { name } } }`;
const Q_CONV = `query GetTicketConversations($where: ticket_conversation_bool_exp, $offset: Int, $limit: Int) {
  ticketConversation: ticket_conversation(where: $where, order_by: { created_at: desc }, offset: $offset, limit: $limit) {
    attachments body createdAt: created_at id incomingName: incoming_name isIncoming: is_incoming isPrivate: is_private user { name } }
  ticket_conversation_aggregate(where: $where) { aggregate { count } } }`;

export async function listViews() {
  return (await gql("GetListTicketView", Q_VIEWS))?.ticket_ticket_view_get_list_ticket_view || [];
}

export async function resolveView(v) {
  if (!v) return "your-unsolved-tasks-ticket";
  const views = await listViews();
  const k = String(v).toLowerCase();
  const hit = views.find((x) => x.slug === k) || views.find((x) => x.name.toLowerCase() === k) || views.find((x) => x.name.toLowerCase().includes(k));
  if (!hit) throw new Error(`Không có view '${v}'. Có: ${views.map((x) => `${x.name} (${x.slug})`).join(", ")}`);
  return hit.slug;
}

export async function listTickets({ view, page = 1, limit = 30 } = {}) {
  const slug = await resolveView(view);
  const d = await gql("ListTickets", Q_LIST, { inputObj: { viewSlug: slug, page, itemsPerPage: limit } });
  return { view: slug, total: d?.ticket_list_by_view_v2?.total_items ?? 0, items: d?.ticket_list_by_view_v2?.data || [] };
}

export const ticketIdFrom = (x) => {
  const m = String(x).match(/tickets\/detail\/(\d+)/) || String(x).match(/^\s*#?(\d+)\s*$/);
  if (!m) throw new Error(`Không hiểu ticket '${x}'. Truyền id (vd 1605834) hoặc link crm.fastboy.dev/tickets/detail/…`);
  return Number(m[1]);
};

// Assignment history of a ticket from ticket_event (any event whose change has "assignee": [from, to]).
// → [{ at: ISO UTC, from, to }] oldest first. Used to split the daily sheet into rounds ("lượt").
const Q_EVENTS = `query TicketEvents($w: ticket_event_bool_exp) {
  ticket_event(where: $w, order_by: { created_at: asc }, limit: 200) { created_at event_type change } }`;
export async function ticketAssignHistory(id) {
  const t = (await gql("GetTicketDetail", Q_DETAIL, { id }))?.ticket_ticket_detail;
  if (!t?.externalId) return [];
  const d = await gql("TicketEvents", Q_EVENTS, { w: { ticket_id: { _eq: t.externalId } } });
  const utc = (s) => new Date(/[zZ]|[+-]\d\d:?\d\d$/.test(String(s)) ? s : s + "Z").toISOString();
  return (d?.ticket_event || [])
    .filter((e) => Array.isArray(e.change?.assignee))
    .map((e) => ({ at: utc(e.created_at), from: e.change.assignee[0] || null, to: e.change.assignee[1] || null }));
}

export async function getTicket(id, { conversations = 20 } = {}) {
  const t = (await gql("GetTicketDetail", Q_DETAIL, { id }))?.ticket_ticket_detail;
  if (!t) throw new Error(`Không thấy ticket ${id} (hoặc không có quyền xem).`);
  let conv = [], convTotal = 0;
  if (t.externalId && conversations > 0) {
    const c = await gql("GetTicketConversations", Q_CONV, { where: { ticket_id: { _eq: t.externalId } }, limit: conversations, offset: 0 });
    conv = (c?.ticketConversation || []).reverse(); // oldest first
    convTotal = c?.ticket_conversation_aggregate?.aggregate?.count ?? conv.length;
  }
  return { ticket: t, conversations: conv, conversations_total: convTotal };
}

// ---------- write: one conversation (internal note by default) ----------
// The only write in this module. Same mutation the CRM web app sends from "Send note" / "Public reply".
export const NOTE_TEMPLATE = "Hi team,\nĐã update theo yêu cầu\nThanks";
const M_CONV = `mutation CreateConversation($id: Int!, $input_obj: ticket_ticket_conversation_insert_input!) {
  ticket_ticket_conversation_insert(id: $id, input_obj: $input_obj) { body } }`;
const escHtml = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
export const textToNoteHtml = (text) =>
  String(text).replace(/\r/g, "").split("\n").map((l) => `<p dir="auto">${l.trim() ? escHtml(l) : "<br>"}</p>`).join("");

export async function createConversation(id, text, { isPrivate = true } = {}) {
  const body = textToNoteHtml(text);
  // Guard against double-sending: skip if the newest conversation already has this exact body.
  const { ticket: t, conversations } = await getTicket(id, { conversations: 3 });
  const last = conversations[conversations.length - 1];
  if (last && last.body === body && !!last.isPrivate === !!isPrivate) {
    return { sent: false, duplicate: true, subject: t.subject };
  }
  await gql("CreateConversation", M_CONV, { id, input_obj: { body, is_private: !!isPrivate, attachments: { images: [], others: [] } } });
  return { sent: true, subject: t.subject };
}

// HTML -> readable text (keeps link targets and inline images).
export function htmlToText(html) {
  if (!html) return "";
  const ent = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", "#39": "'" };
  return String(html)
    .replace(/<img[^>]*src="([^"]+)"[^>]*>/gi, " [ảnh: $1] ")
    .replace(/<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, (_, h, t) => { const tx = t.replace(/<[^>]+>/g, "").trim(); return !tx || tx === h ? h : `${tx} (${h})`; })
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|h\d|tr)>/gi, "\n")
    .replace(/<li[^>]*>/gi, "• ")
    .replace(/<[^>]+>/g, "")
    .replace(/&(#\d+|#x[0-9a-f]+|\w+);/gi, (m, e) => e[0] === "#" ? String.fromCodePoint(e[1] === "x" ? parseInt(e.slice(2), 16) : Number(e.slice(1))) : ent[e] ?? m)
    .replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

export const attachmentList = (att) => [...(att?.images || []), ...(att?.others || [])].map((x) => ({ name: x.name, url: x.url, type: x.mimeType }));
export { parsePaste as _parsePaste };
