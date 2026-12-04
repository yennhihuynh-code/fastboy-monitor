// "Tự canh ticket": looks at my own CRM tickets every few minutes (no AI, no token) and starts the ticked kinds.
// Off by default. A ticket is started once per AE message; my own notes never start anything.
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { DATA_DIR } from "./activity.mjs";
import { getTicket, crmMe } from "./crm.mjs";
import { localDay } from "./tickets.mjs";
import { startTickets, isBusy, classifyTicket, ZERO_TOKEN, REMOVE_MSG } from "./runner.mjs";
import { engine, refreshCli } from "./ai.mjs";

const FILE = join(DATA_DIR, "watcher.json");
const KINDS = ["popup", "gallery", "service", "info", "design", "effect", "other"];
const DEF = { enabled: false, every_min: 3, kinds: ["popup", "gallery", "service", "info", "other"], seen: {}, held: {}, day: "" };
let cfg = { ...DEF, kinds_v: 2 };
try { cfg = { ...DEF, ...JSON.parse(readFileSync(FILE, "utf8")) }; } catch {}
if (cfg.kinds_v !== 2) { if (!cfg.kinds.includes("gallery")) cfg.kinds.push("gallery"); cfg.kinds_v = 2; } // gallery is new: on unless switched off later
// a popup ticket that also brings shop photos needs both switches on
const allowed = (kind) => (kind === "mixed" ? ["popup", "gallery"] : [kind]).every((k) => cfg.kinds.includes(k));
const save = () => { mkdirSync(DATA_DIR, { recursive: true }); writeFileSync(FILE, JSON.stringify(cfg, null, 1)); };
const state = { last_check: null, last_error: null, log: [] };
const say = (t) => { state.log.unshift({ at: new Date().toISOString(), text: t }); state.log.length = Math.min(state.log.length, 50); };

export const watcherStatus = () => { const { seen, ...c } = cfg; return { ...c, ...state }; };
export function setWatcher(b) {
  const was = cfg.enabled;
  if (typeof b.enabled === "boolean") cfg.enabled = b.enabled;
  if (Number(b.every_min)) cfg.every_min = Math.min(60, Math.max(2, Number(b.every_min)));
  if (Array.isArray(b.kinds)) cfg.kinds = b.kinds.filter((k) => KINDS.includes(k));
  save();
  if (cfg.enabled !== was) say(cfg.enabled ? "Bật tự canh ticket" : "Tắt tự canh ticket");
  return watcherStatus();
}

// Key of the request that is waiting for me: the newest message, or null when that message is mine.
export function requestKey(conversations, meName) {
  const last = conversations[conversations.length - 1];
  if (!last) return "ticket";
  return !last.isIncoming && last.user?.name === meName ? null : String(last.createdAt);
}

let busy = false, nextAt = 0;
export async function tick(loadOpen, { force = false } = {}) {
  if (busy || (!force && (!cfg.enabled || Date.now() < nextAt))) return [];
  busy = true; nextAt = Date.now() + cfg.every_min * 60000;
  const started = [];
  let waiting = false;
  try {
    const me = crmMe()?.name;
    if (!me) throw new Error("Chưa đăng nhập CRM.");
    await refreshCli();
    const d = await loadOpen(true);
    if (d.error) throw new Error(d.error);
    for (const x of d.items.filter((i) => i.mine && (!i.worked_day || i.updated_after_work))) {
      if (isBusy(x.id)) continue;
      const { conversations } = await getTicket(Number(x.id), { conversations: 5 });
      const key = requestKey(conversations, me);
      if (!key || cfg.seen[x.id] === key) continue;
      const name = `id${x.store_id || "?"} (ticket ${x.id})`;
      x.kind = await classifyTicket(x.id, x.subject);
      const why = x.kind === "account" ? "ticket account, để người làm"
        : x.kind === "close" ? "ticket đóng web, bấm nút Đóng web"
        : x.kind === "popup-remove" ? REMOVE_MSG
        : !allowed(x.kind) ? `loại ${x.kind} đang để người làm`
        : !engine() && !ZERO_TOKEN.includes(x.kind) ? "chưa có AI, dùng công cụ bằng tay" : null;
      if (!cfg.enabled) { started.push({ id: x.id, name, kind: x.kind, would: why || (engine() ? "sẽ tự làm" : "sẽ tự làm (0 token)") }); continue; } // dry run
      cfg.seen[x.id] = key; delete cfg.held[x.id]; if (why) cfg.held[x.id] = why; save();
      if (why) { say(`${name}: có yêu cầu mới, ${why}`); continue; }
      startTickets({ tickets: [x], by: "tự canh" });
      say(`${name}: bắt đầu tự làm (${x.kind}${engine() ? "" : ", 0 token"})`);
      started.push({ id: x.id, name, kind: x.kind });
    }
    if (!waiting) state.last_error = null;
    const open = new Set(d.items.filter((i) => i.mine).map((i) => String(i.id)));
    for (const id of Object.keys(cfg.held)) if (!open.has(id)) delete cfg.held[id];
    if (cfg.enabled && cfg.day !== localDay()) { // first check of the report day
      cfg.day = localDay(); save();
      say(`Đầu ngày: ${open.size} ticket của bạn, tự làm ${started.length}, cần bạn ${Object.keys(cfg.held).length}`);
    }
  } catch (e) { state.last_error = e.message; }
  finally { busy = false; state.last_check = new Date().toISOString(); }
  return started;
}
