// Daily log of CRM tickets worked on through this MCP, exported as a sheet (CSV, opens in Excel /
// Google Sheets) at the end of the day.
//
// Records live in %APPDATA%\newzensite-mcp\tickets_log.json, one per (day, ticket):
//   recorded automatically when a build succeeds on the project of a ticket read in the same
//   session, and/or explicitly with the tool ticket_done (which adds what was done).

import { mkdirSync, readFileSync, writeFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { DATA_DIR, logEvent, sessionMeta } from "./activity.mjs";

export const TICKETS_FILE = join(DATA_DIR, "tickets_log.json");
export const EXPORT_DIR = join(homedir(), "Documents", "Newzensite tickets");

// The team reports on US time: a ticket done at 2:30 AM Nov 26 in Vietnam belongs to Nov 25.
// CRM due dates end at 05:59 UTC = midnight US Central, so Central is the reporting clock.
export const REPORT_TZ = process.env.NEWZEN_REPORT_TZ || "America/Chicago";
const dayFmt = new Intl.DateTimeFormat("en-CA", { timeZone: REPORT_TZ, year: "numeric", month: "2-digit", day: "2-digit" });
const timeFmt = new Intl.DateTimeFormat("en-GB", { timeZone: REPORT_TZ, hour: "2-digit", minute: "2-digit", hour12: false });
export const localDay = (d = new Date()) => dayFmt.format(d); // YYYY-MM-DD in REPORT_TZ
const localTime = (d = new Date()) => timeFmt.format(d);

export function loadTickets() {
  try { return JSON.parse(readFileSync(TICKETS_FILE, "utf8")) || []; } catch { return []; }
}
function save(list) {
  mkdirSync(DATA_DIR, { recursive: true });
  const tmp = TICKETS_FILE + ".tmp";
  writeFileSync(tmp, JSON.stringify(list, null, 1));
  renameSync(tmp, TICKETS_FILE);
}

// Canonical statuses (the sheet only cares whether Done Date is filled):
//   xong · chờ AE (done for now, AE may send more — Done Date filled, e.g. design tickets)
//   chờ duyệt (blocked on the user's OK) · Tự làm tay · đang làm   → Done Date empty
export const STATUSES = ["xong", "chờ AE", "chờ duyệt", "Tự làm tay", "đang làm"];
export function statusKind(s) {
  const t = String(s || "").trim().toLowerCase();
  if (!t || /^(xong|done|đã build|ok)$/.test(t)) return "xong";
  if (/tự làm/.test(t) /* also the old '<name> tự làm' */) return "Tự làm tay";
  if (/đang làm|chưa làm|đang chạy/.test(t)) return "đang làm";
  if (/duyệt|allow_remove|đồng ý/.test(t)) return "chờ duyệt";
  if (/chờ|cần ae|xác nhận/.test(t)) return "chờ AE";
  return "xong";
}
export const isDoneForSheet = (r) => !["chờ duyệt", "Tự làm tay", "đang làm"].includes(statusKind(r.status));

// A ticket can come back to us many times. Team rule: we finish, assign it back to the AE; the AE
// assigns it to us again with a new request; we finish that = one more row in the sheet ("lượt").
// So the current round is closed when, after it started, the ticket was assigned away from us AND
// later assigned to us again. AE notes alone ("khách check done") do NOT start a round.
// `timeline` = CRM assignment history [{ at: ISO, toMe, awayFromMe }].
export function roundClosed(r, timeline) {
  if (!r || !Array.isArray(timeline) || !timeline.length) return false;
  const start = String(r.first_at || "");
  const away = timeline.filter((e) => e.awayFromMe && e.at > start).map((e) => e.at).sort()[0];
  if (!away) return false;
  return timeline.some((e) => e.toMe && e.at > away);
}

// Insert or update the current round's record for a ticket. Fields given as undefined keep their
// old value; work_done lines and changed files are accumulated (no duplicates).
// Start Date = the day this round was first worked here (= the day it was received / reassigned).
// rec.timeline (CRM conversations) or rec.new_round=true starts a new round when the last one is closed.
export function recordTicket(rec) {
  const list = loadTickets();
  const day = rec.day || localDay();
  const key = String(rec.ticket_id);
  const mine = list.filter((x) => String(x.ticket_id) === key)
    .sort((a, b) => String(a.first_at || a.day).localeCompare(String(b.first_at || b.day)));
  const latest = mine[mine.length - 1];
  const newRound = !!latest && (rec.new_round === true || roundClosed(latest, rec.timeline));
  const now = new Date();
  let r = !newRound && latest && latest.day === day ? latest : null;
  if (!r) {
    const round = latest ? (Number(latest.round) || 1) + (newRound ? 1 : 0) : 1;
    // Same round continued on a later day keeps its start date; a new round starts today.
    const start = !latest || newRound ? day : latest.start_date || latest.day;
    r = { day, round, start_date: start, first_time: localTime(now), first_at: now.toISOString(), ticket_id: key, work_done: [], builds: [], files: [] };
    list.push(r);
  }
  for (const [k, v] of Object.entries(rec)) {
    if (v === undefined || v === null || v === "" || ["start_date", "day", "timeline", "new_round", "round"].includes(k)) continue;
    if (k === "work_done") { for (const w of [].concat(v)) if (w && !r.work_done.includes(w)) r.work_done.push(w); }
    else if (k === "builds") { for (const b of [].concat(v)) if (b && !(r.builds ||= []).includes(b)) r.builds.push(b); }
    else if (k === "files") { for (const f of [].concat(v)) if (f && !(r.files ||= []).includes(f)) r.files.push(f); }
    else r[k] = v;
  }
  r.last_time = localTime(now);
  r.last_at = now.toISOString();
  r.agent = rec.agent || r.agent || sessionMeta().client;
  save(list);
  logEvent({ type: "ticket", ticket_id: key, status: r.status, project_id: r.project_id });
  return r;
}

export const ticketsOn = (day = localDay()) => loadTickets().filter((r) => r.day === day).sort((a, b) => String(a.first_at || a.first_time).localeCompare(String(b.first_at || b.first_time)));

// Checkboxes from the Monitor: reply sent on CRM / ticket closed on CRM.
// round omitted → the latest round of that ticket on that day.
export function setTicketFlags(day, ticketId, flags, round) {
  const list = loadTickets();
  const r = list.filter((x) => x.day === day && String(x.ticket_id) === String(ticketId) && (round == null || (Number(x.round) || 1) === Number(round)))
    .sort((a, b) => String(b.first_at || "").localeCompare(String(a.first_at || "")))[0];
  if (!r) return null;
  for (const k of ["replied", "closed"]) if (typeof flags?.[k] === "boolean") r[k] = flags[k];
  // Status picked in the Monitor (one of STATUSES); decides whether Done Date is filled.
  if (typeof flags?.status === "string" && STATUSES.includes(flags.status)) r.status = flags.status;
  save(list);
  logEvent({ type: "ticket", ticket_id: String(ticketId), flags: true });
  return r;
}
// ---------- edits from the Monitor ----------
const pick = (list, day, ticketId, round) => list.find((x) => x.day === day && String(x.ticket_id) === String(ticketId) && (Number(x.round) || 1) === (Number(round) || 1));
// Change the sheet note / status / summary of one row.
export function editTicket(day, ticketId, round, fields = {}) {
  const list = loadTickets();
  const r = pick(list, day, ticketId, round);
  if (!r) return null;
  if (typeof fields.note === "string") r.note = fields.note.trim();
  if (typeof fields.status === "string" && STATUSES.includes(fields.status)) r.status = fields.status;
  if (typeof fields.reply === "string") r.reply = fields.reply;
  if (typeof fields.work === "string" && fields.work.trim()) { r.work_done ||= []; if (!r.work_done.includes(fields.work.trim())) r.work_done.push(fields.work.trim()); }
  r.last_at = new Date().toISOString();
  save(list);
  logEvent({ type: "ticket", ticket_id: String(ticketId), edited: true });
  return r;
}
// Remove one row (e.g. a ticket that isn't finished after all).
export function deleteTicket(day, ticketId, round) {
  const list = loadTickets();
  const i = list.findIndex((x) => x.day === day && String(x.ticket_id) === String(ticketId) && (Number(x.round) || 1) === (Number(round) || 1));
  if (i < 0) return false;
  list.splice(i, 1);
  save(list);
  logEvent({ type: "ticket", ticket_id: String(ticketId), deleted: true });
  return true;
}

// ticket id -> latest record { day, last_at } (to tell "done" from "AE wrote again after we worked it")
export const workedTicketIds = () => {
  const m = new Map();
  for (const r of loadTickets()) {
    const k = String(r.ticket_id), cur = m.get(k);
    if (!cur || String(r.last_at || r.day) > String(cur.last_at || cur.day)) m.set(k, { day: r.day, last_at: r.last_at || null });
  }
  return m;
};

// "2026-11-23" -> "11/23/2026" (format of the team sheet)
const us = (day) => { const m = String(day || "").match(/^(\d{4})-(\d{2})-(\d{2})/); return m ? `${m[2]}/${m[3]}/${m[1]}` : ""; };
// Short note like the team sheet ("popup", "update service"): agent's note, else the subject after "ID#… - ".
// Team rule: any service change (name, price, image, add/edit/remove) is noted "update service".
const touchedService = (r) => (r.files || []).some((f) => /content\/service[^/]*\.ya?ml|(^|\s)service\.ya?ml/i.test(typeof f === "string" ? f : f?.path || ""));
export const shortNote = (r) => r.note || (touchedService(r) ? "update service" : "") || String(r.subject || "").replace(/^\s*(ID\s*#?\s*)?\d+\s*[-–:]\s*/i, "").trim();

// Same columns, same order as the team's Google Sheet (Table2).
const COLS = [
  ["ID", (r) => r.store_id || ""],
  ["Link Ticket", (r) => r.link],
  ["Start Date", (r) => us(r.start_date || r.day)],
  ["Done Date", (r) => (isDoneForSheet(r) ? us(r.day) : "")],
  ["AE", (r) => r.sender],
  ["Note", (r) => shortNote(r)],
];
export const sheetRow = (r) => COLS.map(([, f]) => String(f(r) ?? ""));

// CSV with BOM + CRLF so Excel opens Vietnamese text correctly.
export function ticketsCsv(rows) {
  const cell = (v) => { const s = String(v ?? ""); return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  return "﻿" + [COLS.map((c) => c[0]), ...rows.map(sheetRow)].map((row) => row.map(cell).join(",")).join("\r\n") + "\r\n";
}
// Tab-separated rows without header: paste straight into the sheet's next empty row.
export const ticketsTsv = (rows) => rows.map((r) => sheetRow(r).map((v) => v.replace(/[\t\r\n]+/g, " ")).join("\t")).join("\n");

export function exportDay(day = localDay(), dir = EXPORT_DIR) {
  const rows = ticketsOn(day);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `tickets-${day}.csv`);
  writeFileSync(file, ticketsCsv(rows));
  return { file, count: rows.length };
}
