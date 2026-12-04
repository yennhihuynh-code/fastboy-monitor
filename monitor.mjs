#!/usr/bin/env node
// Fastboy Monitor — a desktop window showing everything agents (Claude Code, Antigravity, …)
// do through this MCP, and where they ask the user questions (tool ask_user).
//
//   node newzensite-mcp/monitor.mjs        start (if needed) and open the window
//
// The window is Edge/Chrome in --app mode (no tabs, no address bar, own taskbar icon), pointed at
// a tiny server on 127.0.0.1:4747 that tails %APPDATA%\newzensite-mcp\activity.jsonl over SSE.
// The MCP opens it when it starts, and again when a question arrives while no window is open.

import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { existsSync, openSync, readSync, closeSync, statSync, watchFile, readFileSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { LOG_FILE, SHOTS_DIR, DATA_DIR } from "./activity.mjs";
import { listQuestions, answerQuestion } from "./questions.mjs";
import { findBrowser } from "./browser.mjs";
import { ticketsOn, ticketsCsv, ticketsTsv, sheetRow,localDay, loadTickets, REPORT_TZ, setTicketFlags, workedTicketIds, statusKind, editTicket, deleteTicket, recordTicket } from "./tickets.mjs";
import { listTickets, crmMyId, CRM_WEB, crmKeepAlive, crmStatus, crmLogin, crmSetToken, getTicket, htmlToText, createConversation, attachmentList, ticketAssignHistory, crmMe, ticketIdFrom, NOTE_TEMPLATE } from "./crm.mjs";
import { projectApi } from "./lib.mjs";
import { login as newzenLogin } from "./auth.mjs";
import { MCP_VERSION } from "./activity.mjs";
import { plan as popupPlan, startRun as popupRun, getJob as popupJob } from "./popup-auto.mjs";
import { aiStatus, saveAi, listModels, setEngine, refreshCli } from "./ai.mjs";
import { findProjects, scan, startFix, getFixJob } from "./quickfix.mjs";
import { tick, watcherStatus, setWatcher } from "./watcher.mjs";
import * as svc from "./service.mjs";
import * as gal from "./gallery.mjs";
import * as site from "./siteclose.mjs";
import * as snow from "./snow.mjs";
import * as vision from "./vision.mjs";
import { startSetup, getSetupJob } from "./vision-setup.mjs";
import { startTickets, handoff, listJobs, getRunJob, stopJob, agentsStatus, classify, classifyText, redact } from "./runner.mjs";
// CRM tickets assigned to me that are still open, cached 15 s (the Monitor polls every 20 s).
let crmCache = { at: 0, data: null };
async function crmOpen(force = false) {
  if (crmCache.data && Date.now() - crmCache.at < (force ? 5000 : 15000)) return crmCache.data; // the board polls every 20 s; a burst of refreshes shares one CRM call
  // "technical" = the team's queue (tickets get picked up from here); the other = assigned to me.
  const views = ["technical", "your-unsolved-tasks-ticket"];
  const lists = await Promise.all(views.map((v) => listTickets({ view: v, limit: 50 }).catch((error) => ({ items: [], error }))));
  if (lists.every((l) => l.error)) throw lists[0].error; // not connected is not the same as "no tickets"
  if (lists[1].error) throw lists[1].error; // without my own list the board would look finished
  const me = await crmMyId();
  const worked = workedTicketIds();
  const seen = new Set();
  const merged = [];
  lists.forEach((l, i) => { for (const x of l.items || []) if (!seen.has(String(x.id))) { seen.add(String(x.id)); merged.push({ ...x, _view: views[i] }); } });
  const data = {
    total: merged.length,
    items: merged.map((x) => {
      const w = worked.get(String(x.id));
      const upd = x.lastUpdatedComment || x.updatedAt;
      const updMs = upd ? Date.parse(String(upd).replace(" ", "T").replace(/\+0000$/, "Z")) : NaN;
      return {
        id: String(x.id), status: x.status, priority: x.priority, subject: x.subject, kind: classify(x.subject),
        store: x.company?.name ? `${x.company.name}${x.company.whmcs_id != null ? " #" + x.company.whmcs_id : ""}` : "", store_id: x.company?.whmcs_id != null ? String(x.company.whmcs_id) : "",
        due: x.dueDate, updated: upd, mine: x.assignee === me, taken: !!x.assignee && x.assignee !== me, view: x._view,
        link: `${CRM_WEB}/tickets/detail/${x.id}`, worked_day: w?.day || null,
        // CRM changed after our last work on it (AE replied / reopened) → needs a look again
        updated_after_work: !!(w?.last_at && updMs > Date.parse(w.last_at) + 60000),
      };
    }),
  };
  crmCache = { at: Date.now(), data };
  return data;
}

const PORT = Number(process.env.NEWZEN_MONITOR_PORT || 4747);
const URL_ = `http://127.0.0.1:${PORT}`;
const HERE = dirname(fileURLToPath(import.meta.url));

function openBrowser(url) {
  const cmd = process.platform === "win32" ? ["cmd", ["/c", "start", "", url]] : process.platform === "darwin" ? ["open", [url]] : ["xdg-open", [url]];
  try { spawn(cmd[0], cmd[1], { stdio: "ignore", detached: true, windowsHide: true }).unref(); } catch {}
}

// App-style window (own profile so window size and notification permission are remembered).
function openApp(url = URL_) {
  if (process.env.NEWZEN_NO_MONITOR === "1") return;
  const exe = findBrowser();
  if (!exe) return openBrowser(url);
  const profile = join(DATA_DIR, "app-profile");
  try { mkdirSync(profile, { recursive: true }); } catch {}
  try {
    spawn(exe, [`--app=${url}`, `--user-data-dir=${profile}`, "--window-size=1200,860", "--no-first-run", "--no-default-browser-check", "--disable-features=Translate"],
      { stdio: "ignore", detached: true, windowsHide: false }).unref();
  } catch { openBrowser(url); }
}

const VERSION = "8"; // 8: AI keys, quick fix, watcher; 7: CRM open list, reply/closed flags, alerts; 6: US report day + /config, /ticket-days, new UI // bump when the server side changes, so an older running monitor is replaced

async function running() {
  try { return (await (await fetch(`${URL_}/ping`, { signal: AbortSignal.timeout(800) })).text()) === "newzensite-monitor"; } catch { return false; }
}
async function runningVersion() {
  try { const r = await fetch(`${URL_}/version`, { signal: AbortSignal.timeout(800) }); return r.ok ? (await r.text()).trim() : "old"; } catch { return null; }
}

// Start a detached monitor if none is listening; open the window unless one is already open.
// open: true = open if no window is connected; "force" = always open a new window.
export async function ensureMonitor({ open = true } = {}) {
  if (process.env.NEWZEN_NO_MONITOR === "1") return URL_;
  const v = await runningVersion();
  if (v && v !== VERSION && (await running())) {
    // Older monitor still listening: ask it to quit (versions ≥3 support /quit).
    try { await fetch(`${URL_}/quit`, { method: "POST", signal: AbortSignal.timeout(1500) }); } catch {}
    for (let i = 0; i < 15 && (await running()); i++) await new Promise((r) => setTimeout(r, 200));
  }
  if (!(await running())) {
    spawn(process.execPath, [join(HERE, "monitor.mjs"), "--serve"], { stdio: "ignore", detached: true, windowsHide: true }).unref();
    for (let i = 0; i < 30 && !(await running()); i++) await new Promise((r) => setTimeout(r, 200));
  }
  if (open) { try { await fetch(`${URL_}/open${open === "force" ? "?force=1" : ""}`, { method: "POST", signal: AbortSignal.timeout(2000) }); } catch {} }
  return URL_;
}

// Make sure the running monitor actually lists question `id`; if not (stale / broken process),
// restart it so the window shows the question.
export async function ensureQuestionVisible(id) {
  if (process.env.NEWZEN_NO_MONITOR === "1") return true;
  const sees = async () => { try { return (await (await fetch(`${URL_}/questions`, { signal: AbortSignal.timeout(1500) })).json()).some((q) => q.id === id); } catch { return false; } };
  for (let i = 0; i < 4; i++) { if (await sees()) return true; await new Promise((r) => setTimeout(r, 400)); }
  try { await fetch(`${URL_}/quit`, { method: "POST", signal: AbortSignal.timeout(1500) }); } catch {}
  for (let i = 0; i < 15 && (await running()); i++) await new Promise((r) => setTimeout(r, 200));
  await ensureMonitor({ open: true });
  return sees();
}

// ---------- server ----------
function readRange(from, to) {
  const fd = openSync(LOG_FILE, "r");
  try {
    const buf = Buffer.alloc(to - from);
    readSync(fd, buf, 0, buf.length, from);
    return buf.toString("utf8");
  } finally { closeSync(fd); }
}

function serve() {
  process.env.NEWZEN_NO_LOGIN = "1"; // the Monitor only reads; never pop a CRM/token login page from here
  const clients = new Set();
  let offset = 0;
  let partial = "";
  const history = []; // last events, replayed to new pages
  const MAX_HISTORY = 3000;
  let lastOpen = 0;

  // One window at a time: skip if a page is connected or a window was just launched.
  const openWindow = (force = false) => {
    if (!force && (clients.size > 0 || Date.now() - lastOpen < 20000)) return false;
    lastOpen = Date.now();
    openApp();
    return true;
  };

  const ingest = (text, live = true) => {
    const lines = (partial + text).split("\n");
    partial = lines.pop();
    const evs = [];
    for (const l of lines) { if (!l.trim()) continue; try { evs.push(JSON.parse(l)); } catch {} }
    if (!evs.length) return;
    history.push(...evs);
    if (history.length > MAX_HISTORY) history.splice(0, history.length - MAX_HISTORY);
    const payload = `data: ${JSON.stringify(evs)}\n\n`;
    for (const c of clients) c.write(payload);
    if (live && evs.some((e) => e.type === "question")) openWindow(); // a question needs a window
  };

  const poll = () => {
    let size = 0;
    try { size = statSync(LOG_FILE).size; } catch { return; }
    if (size < offset) { offset = 0; partial = ""; } // rotated
    if (size > offset) { ingest(readRange(offset, size)); offset = size; }
  };
  // Start from the tail of the file so a huge log doesn't load everything.
  try { const size = statSync(LOG_FILE).size; offset = Math.max(0, size - 4 * 1024 * 1024); if (offset) { const t = readRange(offset, size); offset = size; ingest(t.slice(t.indexOf("\n") + 1), false); } else { ingest(size ? readRange(0, size) : "", false); offset = size; } } catch {}
  watchFile(LOG_FILE, { interval: 400 }, poll);
  setInterval(poll, 2000).unref?.();

  // Keep the CRM session alive while the Monitor runs (renews the ~30-min JWT before it expires),
  // so a long idle gap doesn't force a manual cookie paste. Silent; a failure just waits for crm_login.
  const keepCrm = () => crmKeepAlive().catch(() => {});
  keepCrm();
  setInterval(keepCrm, 5 * 60_000).unref?.();
  refreshCli(true).catch(() => {});
  setInterval(() => tick(crmOpen).catch(() => {}), 30_000).unref?.(); // does nothing unless the watcher is on

  const json = (res, code, v) => res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }).end(JSON.stringify(v));

  const server = createServer(async (req, res) => {
    // DNS rebinding: a web page that points its own name at 127.0.0.1 still sends its own Host. Only this machine's names pass.
    const host = String(req.headers.host || "").toLowerCase();
    if (host !== `127.0.0.1:${PORT}` && host !== `localhost:${PORT}`) return res.writeHead(403).end();
    const u = new URL(req.url, URL_);
    const path = u.pathname;
    // Only this machine's own pages may call the write endpoints.
    const sameOrigin = !req.headers.origin || req.headers.origin === URL_;
    if (path === "/ping") return res.end("newzensite-monitor");
    if (path === "/version") return res.end(VERSION);
    if (path === "/quit" && req.method === "POST") {
      if (!sameOrigin) return json(res, 403, { ok: false });
      json(res, 200, { ok: true });
      return setTimeout(() => process.exit(0), 100);
    }
    if (path === "/") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      return res.end(readFileSync(join(HERE, "monitor.html")));
    }
    if (path === "/events") {
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store", Connection: "keep-alive" });
      res.write(`data: ${JSON.stringify(history)}\n\n`);
      clients.add(res);
      const ka = setInterval(() => res.write(": ka\n\n"), 15000);
      req.on("close", () => { clearInterval(ka); clients.delete(res); });
      return;
    }
    if (path === "/questions") return json(res, 200, listQuestions());
    if (path === "/config") return json(res, 200, { report_tz: REPORT_TZ, today: localDay(), mcp_version: MCP_VERSION });
    if (path === "/crm-open") {
      try { return json(res, 200, await crmOpen(u.searchParams.get("refresh") === "1")); }
      catch (e) { return json(res, 200, { error: e.message, items: [] }); }
    }
    if (path === "/ticket-flag" && req.method === "POST") {
      if (!sameOrigin) return json(res, 403, { ok: false });
      let body = "";
      for await (const c of req) { body += c; if (body.length > 5000) break; }
      let b = {};
      try { b = JSON.parse(body); } catch {}
      const r = setTicketFlags(String(b.day || ""), String(b.ticket_id || ""), b, b.round);
      return json(res, 200, { ok: !!r });
    }
    // What the AE asks for right now (messages after my last note, else the ticket itself). Read only, no AI.
    if (path === "/ticket-view") {
      try {
        const { ticket: t, conversations } = await getTicket(Number(ticketIdFrom(u.searchParams.get("id"))), { conversations: 20 });
        const me = crmMe()?.name, all = conversations.map((c) => ({ mine: !!me && c.user?.name === me && !c.isIncoming, from: c.user?.name || "-", at: c.createdAt, text: htmlToText(c.body), att: attachmentList(c.attachments) }));
        const cut = all.map((m) => m.mine).lastIndexOf(true), cur = all.slice(cut + 1), first = { from: t.creator?.name || "-", at: t.createdAt, text: htmlToText(t.description), att: attachmentList(t.attachments) };
        const msgs = cut < 0 || !cur.length ? [first, ...cur] : cur;
        const inline = (s) => [...s.matchAll(/\[ảnh: (https?:[^\]\s]+)\]/g)].map((m) => ({ name: m[1].split("/").pop(), url: m[1], type: "image/*" }));
        const files = msgs.flatMap((m) => [...m.att, ...inline(m.text)]).filter((f, i, a) => a.findIndex((x) => x.url === f.url) === i);
        const img = (f) => /^image\//.test(f.type || "") || /\.(png|jpe?g|webp|gif)$/i.test(f.name || "");
        return json(res, 200, { ok: true, kind: classifyText(t.subject, msgs.map((m) => m.text).join("\n"), files.some(img)), answered: cut >= 0 && !cur.length, msgs: msgs.map((m) => ({ from: m.from, at: m.at, text: redact(m.text.replace(/\[ảnh: [^\]]+\]/g, "").trim()) })), images: files.filter(img).map(({ name, url }) => ({ name, url })), files: files.filter((f) => !img(f)).map(({ name, url }) => ({ name, url })) });
      } catch (e) { return json(res, 200, { ok: false, error: e.message }); }
    }
    // ----- 🖼 Popup nhanh (popup-auto.mjs) -----
    const readJson = async (limit) => { let body = ""; for await (const c of req) { body += c; if (body.length > limit) throw new Error("Dữ liệu quá lớn."); } try { return JSON.parse(body || "{}"); } catch { return {}; } };
    if (path === "/ai") {
      if (req.method !== "POST") { await refreshCli(u.searchParams.get("fresh") === "1"); return json(res, 200, aiStatus()); }
      if (!sameOrigin) return json(res, 403, { ok: false });
      try { return json(res, 200, { ok: true, ...(await saveAi(await readJson(3000))) }); } catch (e) { return json(res, 200, { ok: false, error: e.message }); }
    }
    if (path === "/ai/models") {
      try { return json(res, 200, { ok: true, models: await listModels(u.searchParams.get("p")) }); } catch (e) { return json(res, 200, { ok: false, error: e.message }); }
    }
    // ----- ✏ Sửa nhanh (quickfix.mjs) -----
    if (path === "/fix/projects") { try { return json(res, 200, { ok: true, items: await findProjects(u.searchParams.get("q")) }); } catch (e) { return json(res, 200, { ok: false, error: e.message }); } }
    if (path === "/fix/scan" && req.method === "POST") {
      if (!sameOrigin) return json(res, 403, { ok: false });
      try { const b = await readJson(5000); return json(res, 200, { ok: true, ...(await scan(b.project_id, b.find)) }); } catch (e) { return json(res, 200, { ok: false, error: e.message }); }
    }
    if (path === "/fix/run" && req.method === "POST") {
      if (!sameOrigin) return json(res, 403, { ok: false });
      try { return json(res, 200, { ok: true, job: startFix(await readJson(100000)).id }); } catch (e) { return json(res, 200, { ok: false, error: e.message }); }
    }
    if (path === "/fix/job") { const j = getFixJob(u.searchParams.get("id")); return j ? json(res, 200, j) : json(res, 404, { error: "không có job" }); }
    // ----- 💲 Service, 🖼 Gallery -----
    const api = {
      "/svc/load": (b) => svc.load(b.project_id), "/svc/ai": (b) => svc.aiRead(b.ticket, b.project_id), "/svc/preview": (b) => svc.preview(b), "/svc/run": (b) => ({ job: svc.startService(b).id }),
      "/svc/menu/preview": (b) => svc.previewMenu(b), "/svc/ticket-text": (b) => svc.ticketText(b.ticket), "/svc/menu/run": (b) => ({ job: svc.startMenu(b).id }),
      "/gal/load": (b) => gal.load(b.project_id), "/gal/ticket": (b) => gal.ticketImages(b.ticket), "/gal/upload": (b) => gal.upload(b), "/gal/run": (b) => ({ job: gal.startGallery(b).id }),
      "/site/info": (b) => site.info(b.project_id), "/site/run": (b) => ({ job: site.startSite(b).id }),
      "/snow/info": (b) => snow.info(b.project_id), "/snow/run": (b) => ({ job: snow.startSnow(b).id }),
      "/run/handoff": (b) => ({ text: handoff(b) }),
      "/vision/install": () => ({ job: startSetup().id }),
    }[path];
    // ----- 👁 Picture add-on (vision.mjs, optional) -----
    if (path === "/vision") return json(res, 200, { ok: true, ...vision.status() });
    if (path === "/vision/job") { const j = getSetupJob(u.searchParams.get("id")); return j ? json(res, 200, j) : json(res, 404, { error: "không có job" }); }
    if (api && req.method === "POST") {
      if (!sameOrigin) return json(res, 403, { ok: false });
      try { return json(res, 200, { ok: true, ...(await api(await readJson(6 * 1024 * 1024))) }); } catch (e) { return json(res, 200, { ok: false, error: e.message }); }
    }
    if (path === "/svc/job" || path === "/gal/job" || path === "/site/job" || path === "/snow/job") { const j = ({ "/svc/job": svc.getServiceJob, "/gal/job": gal.getGalleryJob, "/site/job": site.getSiteJob, "/snow/job": snow.getSnowJob })[path](u.searchParams.get("id")); return j ? json(res, 200, j) : json(res, 404, { error: "không có job" }); }
    // ----- 👀 Tự canh ticket (watcher.mjs) -----
    if (path === "/watch") {
      if (req.method !== "POST") return json(res, 200, watcherStatus());
      if (!sameOrigin) return json(res, 403, { ok: false });
      return json(res, 200, { ok: true, ...setWatcher(await readJson(3000)) });
    }
    if (path === "/watch/now" && req.method === "POST") {
      if (!sameOrigin) return json(res, 403, { ok: false });
      if (watcherStatus().enabled) await tick(crmOpen, { force: true });
      return json(res, 200, { ok: true });
    }
    if (path === "/watch/preview" && req.method === "POST") {
      if (!sameOrigin) return json(res, 403, { ok: false });
      if (watcherStatus().enabled) return json(res, 200, { ok: false, error: "Đang bật tự canh." });
      const items = await tick(crmOpen, { force: true });
      return json(res, 200, { ok: !watcherStatus().last_error, error: watcherStatus().last_error, items });
    }
    if (path === "/auto/plan" && req.method === "POST") {
      if (!sameOrigin) return json(res, 403, { ok: false });
      try { const b = await readJson(2000); return json(res, 200, { ok: true, plan: await popupPlan(b.ticket) }); }
      catch (e) { return json(res, 200, { ok: false, error: e.message }); }
    }
    if (path === "/auto/img") {
      // CRM attachments proxied so the page can draw them on a canvas (compress before upload).
      let src;
      try { src = new URL(u.searchParams.get("u") || ""); } catch { return res.writeHead(400).end(); }
      if (src.protocol !== "https:" || src.hostname !== "storage.fastboy.dev") return res.writeHead(403).end();
      try {
        const r = await fetch(src, { redirect: "error" });
        if (!r.ok) return res.writeHead(r.status).end();
        const buf = Buffer.from(await r.arrayBuffer());
        if (buf.length > 40 * 1024 * 1024) return res.writeHead(413).end();
        res.writeHead(200, { "Content-Type": /^image\//.test(r.headers.get("content-type") || "") ? r.headers.get("content-type") : "application/octet-stream", "X-Content-Type-Options": "nosniff", "Cache-Control": "max-age=3600" });
        return res.end(buf);
      } catch { return res.writeHead(502).end(); }
    }
    if (path === "/auto/run" && req.method === "POST") {
      if (!sameOrigin) return json(res, 403, { ok: false });
      try { const b = await readJson(25 * 1024 * 1024); const job = popupRun(b); return json(res, 200, { ok: true, job: job.id }); }
      catch (e) { return json(res, 200, { ok: false, error: e.message }); }
    }
    if (path === "/auto/job") {
      const j = popupJob(u.searchParams.get("id"));
      return j ? json(res, 200, j) : json(res, 404, { error: "không có job" });
    }
    // ----- sổ báo cáo: sửa / xóa / thêm dòng -----
    if (path === "/ticket-edit" && req.method === "POST") {
      if (!sameOrigin) return json(res, 403, { ok: false });
      const b = await readJson(20000);
      const r = editTicket(String(b.day || ""), String(b.ticket_id || ""), b.round, b);
      return json(res, 200, { ok: !!r });
    }
    if (path === "/ticket-delete" && req.method === "POST") {
      if (!sameOrigin) return json(res, 403, { ok: false });
      const b = await readJson(2000);
      return json(res, 200, { ok: deleteTicket(String(b.day || ""), String(b.ticket_id || ""), b.round) });
    }
    if (path === "/ticket-add" && req.method === "POST") {
      // Add a row for a ticket done outside the agents ("Tự làm tay"), from a CRM link or id.
      if (!sameOrigin) return json(res, 403, { ok: false });
      try {
        const b = await readJson(5000);
        const id = String(ticketIdFrom(b.ticket));
        const { ticket: t } = await getTicket(Number(id), { conversations: 0 });
        let timeline;
        try { const me = crmMe()?.name; timeline = (await ticketAssignHistory(Number(id))).map((e) => ({ at: e.at, toMe: e.to === me, awayFromMe: e.from === me && e.to !== me })); } catch {}
        const r = recordTicket({
          ticket_id: id, link: `${CRM_WEB}/tickets/detail/${id}`, subject: t.subject,
          store: t.company ? `${t.company.name} #${t.company.whmcsId}` : undefined,
          store_id: t.company?.whmcsId != null ? String(t.company.whmcsId) : (String(t.subject).match(/(\d{3,})/) || [])[1],
          sender: t.creator?.name, content: htmlToText(t.description).slice(0, 1500),
          work_done: b.work || "Tự làm tay", note: b.note || undefined, status: b.status || "xong", reply: NOTE_TEMPLATE,
          timeline, new_round: b.new_round === true,
        });
        return json(res, 200, { ok: true, day: r.day, round: r.round || 1, subject: r.subject });
      } catch (e) { return json(res, 200, { ok: false, error: e.message }); }
    }
    // ----- gửi Internal note lên CRM (chỉ khi người dùng bấm xác nhận trên Monitor) -----
    if (path === "/crm-note" && req.method === "POST") {
      if (!sameOrigin) return json(res, 403, { ok: false });
      try {
        const b = await readJson(20000);
        const id = Number(ticketIdFrom(b.ticket_id));
        const text = String(b.text || "").trim() || NOTE_TEMPLATE;
        const r = await createConversation(id, text, { isPrivate: true });
        if (b.day) setTicketFlags(String(b.day), String(id), { replied: true }, b.round);
        return json(res, 200, { ok: true, duplicate: !!r.duplicate, subject: r.subject });
      } catch (e) { return json(res, 200, { ok: false, error: e.message }); }
    }
    // ----- trạng thái CRM / Newzen -----
    if (path === "/health") {
      const out = { checked_at: new Date().toISOString() };
      const st = crmStatus();
      const exp = st.token_expires ? Date.parse(st.token_expires) : 0;
      out.crm = { user: st.user || null, expires: st.token_expires || null, can_refresh: !!st.can_refresh, bridge_at: st.bridge_at || null, minutes_left: exp ? Math.round((exp - Date.now()) / 60000) : null };
      // Both checks at once, each capped, so one slow side never leaves the header on "…".
      const cap = (p, s, what) => Promise.race([p, new Promise((_, no) => setTimeout(() => no(new Error(`${what} không phản hồi (quá ${s} giây). Kiểm tra mạng / VPN.`)), s * 1000))]);
      const t0 = Date.now();
      await Promise.all([
        cap(listTickets({ limit: 1 }), 40, "CRM").then(() => { out.crm.ok = true; out.crm.ms = Date.now() - t0; }, (e) => { out.crm.ok = false; out.crm.error = String(e.message).slice(0, 200); }),
        cap(projectApi("/site", { params: { organization_id: 74, name: "1" }, timeoutMs: 20_000 }), 25, "Newzen").then(() => { out.newzen = { ok: true, ms: Date.now() - t0 }; }, (e) => { out.newzen = { ok: false, error: String(e.message).replace(/\s+/g, " ").slice(0, 200) }; }),
      ]);
      return json(res, 200, out);
    }
    // Token from the "Newzen CRM bridge" Chrome extension (crm-bridge/). Only extension origins;
    // the token is checked against the CRM before it is saved.
    if (path === "/crm-token" && req.method === "POST") {
      if (!/^chrome-extension:\/\/[a-p]{32}$/.test(String(req.headers.origin || ""))) return json(res, 403, { ok: false });
      let b = {};
      try { let s = ""; for await (const c of req) { s += c; if (s.length > 20000) break; } b = JSON.parse(s || "{}"); } catch {}
      try { return json(res, 200, await crmSetToken(b.token)); } catch (e) { return json(res, 500, { ok: false, error: String(e.message).slice(0, 200) }); }
    }
    if (path === "/newzen-login" && req.method === "POST") {
      if (!sameOrigin) return json(res, 403, { ok: false });
      newzenLogin().catch(() => {}); // opens the local token page
      return json(res, 200, { ok: true });
    }
    if (path === "/crm-login" && req.method === "POST") {
      if (!sameOrigin) return json(res, 403, { ok: false });
      crmLogin().catch(() => {}); // opens the local connect page; the user pastes the cookie there
      return json(res, 200, { ok: true });
    }

    // ----- 🤖 Tự làm ticket (runner.mjs) -----
    if (path === "/run/agents") { await refreshCli(u.searchParams.get("fresh") === "1"); return json(res, 200, agentsStatus()); }
    if (path === "/run/engine" && req.method === "POST") { if (!sameOrigin) return json(res, 403, { ok: false }); setEngine((await readJson(500)).engine); return json(res, 200, { ok: true, ...agentsStatus() }); }
    if (path === "/run/jobs") return json(res, 200, listJobs());
    if (path === "/run/job") { const j = getRunJob(u.searchParams.get("id")); return j ? json(res, 200, j) : json(res, 404, { error: "không có job" }); }
    if (path === "/run/start" && req.method === "POST") {
      if (!sameOrigin) return json(res, 403, { ok: false });
      try { const b = await readJson(20000); return json(res, 200, { ok: true, started: startTickets({ tickets: b.tickets || [] }) }); }
      catch (e) { return json(res, 200, { ok: false, error: e.message }); }
    }
    if (path === "/run/stop" && req.method === "POST") {
      if (!sameOrigin) return json(res, 403, { ok: false });
      return json(res, 200, { ok: stopJob(u.searchParams.get("id")) });
    }
    if (path === "/ticket-days") {
      const counts = {};
      for (const r of loadTickets()) counts[r.day] = (counts[r.day] || 0) + 1;
      return json(res, 200, Object.entries(counts).sort((a, b) => b[0].localeCompare(a[0])).slice(0, 60).map(([day, n]) => ({ day, n })));
    }
    if (path === "/tickets") return json(res, 200, ticketsOn(u.searchParams.get("day") || localDay()).map((r) => ({ ...r, kind: statusKind(r.status), sheet: sheetRow(r) })));
    if (path === "/tickets.tsv") {
      res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
      return res.end(ticketsTsv(ticketsOn((u.searchParams.get("day") || localDay()).replace(/[^\d-]/g, ""))));
    }
    if (path === "/tickets.csv") {
      const day = (u.searchParams.get("day") || localDay()).replace(/[^\d-]/g, "");
      res.writeHead(200, { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="tickets-${day}.csv"`, "Cache-Control": "no-store" });
      return res.end(ticketsCsv(ticketsOn(day)));
    }
    if (path === "/status") return json(res, 200, { windows: clients.size });
    if (path === "/open" && req.method === "POST") {
      if (!sameOrigin) return json(res, 403, { ok: false });
      return json(res, 200, { opened: openWindow(u.searchParams.get("force") === "1") });
    }
    if (path === "/answer" && req.method === "POST") {
      if (!sameOrigin) return json(res, 403, { ok: false, error: "forbidden" });
      let body = "";
      for await (const c of req) { body += c; if (body.length > 20000) break; }
      let b = {};
      try { b = JSON.parse(body); } catch {}
      return json(res, 200, answerQuestion(b.id, b.answer));
    }
    const shot = path.match(/^\/shots\/([\w.-]+\.(jpeg|jpg|png|webp|gif))$/);
    if (shot && existsSync(join(SHOTS_DIR, shot[1]))) {
      res.writeHead(200, { "Content-Type": `image/${shot[2] === "jpg" ? "jpeg" : shot[2]}`, "Cache-Control": "max-age=86400" });
      return res.end(readFileSync(join(SHOTS_DIR, shot[1])));
    }
    res.writeHead(404).end();
  });
  server.listen(PORT, "127.0.0.1", () => console.log(`Monitor: ${URL_}`));
  server.on("error", (e) => { console.error(e.message); process.exit(1); });
  return { openWindow };
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  if (process.argv.includes("--serve")) serve();
  else if (process.argv.includes("--launch")) { await ensureMonitor({ open: "force" }); process.exit(0); } // desktop icon: start in background, open the window, exit
  else if (await running()) { console.log(`Monitor đang chạy: ${URL_}`); try { await fetch(`${URL_}/open?force=1`, { method: "POST" }); } catch {} }
  else { const s = serve(); s.openWindow(true); }
}
