// "Tuyết rơi": add or remove the snow effect in layouts/default.vue. No AI.
// Same code as the hand-made snow on 11528 / 11532 / 8966. What the tool adds sits between
// "newzen-snow" markers, so it can take exactly that out again after the season.
// The Newzen Effect plugin (old leaves, hearts…) is a CMS switch the API does not offer:
// the tool only checks whether it is running and tells the person to turn it off.
import { readRemote, remoteTextFiles, removalReport, pushChanges, projectView, domains, invalidateCache } from "./lib.mjs";
import { getTicket, htmlToText, ticketIdFrom, crmMe, ticketAssignHistory, CRM_WEB, NOTE_TEMPLATE } from "./crm.mjs";
import { recordTicket } from "./tickets.mjs";

const LAYOUT = "layouts/default.vue";
const M_OPEN = "<!-- newzen-snow -->", M_CLOSE = "<!-- /newzen-snow -->";
const FLAKES = ["❄️", "❅", "❆", "❄️", "❅", "❆", "❄️", "✨"];
export const MARKUP = [
  M_OPEN,
  '<div class="winter-falling" aria-hidden="true">',
  ...FLAKES.map((f) => `  <div class="snow">${f}</div>`),
  "</div>",
  '<div class="winter-bg-elements" aria-hidden="true">',
  '  <div class="big-snow">❄️</div>',
  '  <div class="big-snow">❄️</div>',
  "</div>",
  M_CLOSE,
];
export const STYLE = `<style>
/* newzen-snow */
.winter-falling, .winter-bg-elements { position: fixed; top: 0; left: 0; width: 100%; height: 100%; pointer-events: none; z-index: 9999; }
.snow { position: fixed; top: -10%; color: #ffffff; user-select: none; text-shadow: 0 0 5px #ade8f4, 0 0 10px #ffffff; animation: snow-fall 10s linear infinite, snow-shake 3s ease-in-out infinite; }
.snow:nth-of-type(1) { left: 10%; animation-delay: 0s, 0s; font-size: 20px; }
.snow:nth-of-type(2) { left: 25%; animation-delay: 2s, 1s; font-size: 28px; opacity: 0.8; }
.snow:nth-of-type(3) { left: 40%; animation-delay: 4s, 0.5s; font-size: 18px; }
.snow:nth-of-type(4) { left: 55%; animation-delay: 1s, 2s; font-size: 32px; }
.snow:nth-of-type(5) { left: 70%; animation-delay: 6s, 1.5s; font-size: 22px; opacity: 0.7; }
.snow:nth-of-type(6) { left: 85%; animation-delay: 3s, 0s; font-size: 26px; }
.snow:nth-of-type(7) { left: 95%; animation-delay: 5s, 2s; font-size: 15px; }
.snow:nth-of-type(8) { left: 33%; animation: snow-sparkle 1.5s infinite alternate; color: #caf0f8; }
@keyframes snow-fall { 0% { top: -10%; transform: rotate(0deg); } 100% { top: 110%; transform: rotate(360deg); } }
@keyframes snow-shake { 0%, 100% { transform: translateX(0); } 50% { transform: translateX(80px); } }
.big-snow { position: absolute; font-size: 150px; color: rgba(255, 255, 255, 0.16); filter: blur(1px); animation: rotate-slow 20s linear infinite; text-shadow: 0 0 15px rgba(255, 255, 255, 0.32), 0 0 35px #caf0f8; }
.big-snow:nth-child(1) { top: 10%; left: -50px; }
.big-snow:nth-child(2) { bottom: 10%; right: -50px; }
@keyframes rotate-slow { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }
@keyframes snow-sparkle { 0% { opacity: 0.2; transform: scale(0.5); filter: blur(1px); } 100% { opacity: 1; transform: scale(1.2); filter: blur(0px); } }
/* /newzen-snow */
</style>`;

const OTHER_FX = /(🍁|🍂|🎃|🌸|💕|❤️|\bleaf\b|\bleaves\b|\bautumn\b|\bmaple\b|\bpetals?\b|\bsakura\b|\bhalloween\b|\bpumpkin\b|\bconfetti\b|\bfalling-?(leaf|leaves|heart|petal)s?\b)/i;

// Where the root element of <template> closes; null when the layout is not a plain one-root template.
export function rootClose(text) {
  const open = text.match(/^\s*<template[^>]*>\s*<([a-z][\w-]*)\b/i);
  if (!open) return null;
  const tag = open[1];
  if (!/^(div|main|section|body|article)$/i.test(tag)) return null;
  const end = text.search(/\n<\/template>\s*(\n|$)/);
  if (end < 0) return null;
  const before = text.slice(0, end);
  const i = before.lastIndexOf(`</${tag}>`);
  if (i < 0 || before.slice(i + tag.length + 3).trim()) return null; // something after the root
  return i;
}

// Pure: add the snow to a layout. Throws with a person-readable reason.
export function addSnow(text) {
  if (text.includes(M_OPEN)) throw new Error("Web đã có tuyết do tool thêm rồi.");
  if (/winter-falling/.test(text)) throw new Error("Web đã có tuyết (thêm tay từ trước), không thêm nữa.");
  const i = rootClose(text);
  if (i == null) throw new Error(`${LAYOUT} không theo khuôn thường (1 thẻ gốc div), tool không chèn. Giao AI hoặc làm tay.`);
  const lineStart = text.lastIndexOf("\n", i) + 1;
  const indent = text.slice(lineStart, i).match(/^\s*/)[0] + "  ";
  const block = MARKUP.map((l) => indent + l).join("\n") + "\n";
  const out = text.slice(0, lineStart) + block + text.slice(lineStart);
  return out.replace(/\s*$/, "") + "\n" + STYLE + "\n";
}

// Pure: take out exactly what addSnow put in.
export function removeSnow(text) {
  const a = text.indexOf(M_OPEN), b = text.indexOf(M_CLOSE);
  if (a < 0 || b < a) {
    if (/winter-falling/.test(text)) throw new Error("Tuyết trên web này là thêm tay, tool không tự gỡ. Giao AI hoặc làm tay.");
    throw new Error("Web không có tuyết.");
  }
  const lineA = text.lastIndexOf("\n", a) + 1, lineB = text.indexOf("\n", b);
  let out = text.slice(0, lineA) + text.slice(lineB < 0 ? text.length : lineB + 1);
  out = out.replace(/\n?<style>\s*\/\* newzen-snow \*\/[\s\S]*?\/\* \/newzen-snow \*\/\s*<\/style>\n?/, "\n");
  return out.replace(/\s*$/, "") + "\n";
}

const usDate = () => { const p = new Intl.DateTimeFormat("en-US", { timeZone: "America/Chicago", month: "numeric", day: "numeric", year: "numeric" }).format(new Date()); return p; };
// Newzen Effect events running today ([] when none). null when the check failed.
export async function effectEvents(projectId) {
  try {
    const r = await fetch(`https://effect-core-api.newzensite.com/cdn/v1/effect?tenant_id=${encodeURIComponent(projectId)}&time_start=${encodeURIComponent(usDate())}`, { signal: AbortSignal.timeout(15000) });
    if (!r.ok) return null;
    const d = await r.json();
    const list = Array.isArray(d) ? d : Array.isArray(d?.data) ? d.data : [];
    return list.map((x) => String(x?.name || x?.title || x?.event_name || x?.effect?.name || x?.type || "sự kiện"));
  } catch { return null; }
}

const hostOf = async (p, v) => { const d = await domains(p).catch(() => []); return v.domain_stable || d.find((x) => x.type !== "test")?.value || d.find((x) => x.type === "test")?.value || null; };

export async function info(projectId) {
  const p = String(projectId || ""); if (!/^\d+$/.test(p)) throw new Error("Chưa chọn project.");
  const v = await projectView(p); if (!v) throw new Error("Không đọc được project.");
  const [layout, files, fx] = await Promise.all([readRemote(p, LAYOUT), remoteTextFiles(p, { refresh: true }).catch(() => new Map()), effectEvents(p)]);
  const other = [];
  for (const [path, text] of files) {
    if (!/^(layouts|components|app\.vue|assets)/.test(path) || !/\.(vue|s?css)$/.test(path)) continue;
    text.split("\n").forEach((l, i) => { if (OTHER_FX.test(l) && other.length < 8) other.push(`${path}:${i + 1}  ${l.trim().slice(0, 90)}`); });
  }
  const snow = layout == null ? "no-layout" : layout.includes(M_OPEN) ? "tool" : /winter-falling/.test(layout) ? "hand" : "none";
  return {
    project_id: p, name: v.name, host: await hostOf(p, v), snow,
    can_add: snow === "none" && layout != null && rootClose(layout) != null,
    newzen_effect: fx, other_effects: other,
  };
}

const jobs = new Map();
export const getSnowJob = (id) => jobs.get(String(id)) || null;
// { project_id, on: true | false, host (what the person saw), ticket? }
export function startSnow(o) {
  const id = Math.random().toString(36).slice(2, 10), job = { id, state: "running", log: [], result: null, error: null };
  jobs.set(id, job);
  run(o, (t) => job.log.push(`${new Date().toLocaleTimeString("en-GB")} ${t}`)).then((r) => { job.state = "done"; job.result = r; }).catch((e) => { job.state = "error"; job.error = e.message; });
  return job;
}

async function run(o, log) {
  const p = String(o.project_id || ""), on = o.on !== false;
  if (!/^\d+$/.test(p)) throw new Error("Chưa chọn project.");
  const v = await projectView(p); if (!v) throw new Error("Không đọc được project.");
  const host = await hostOf(p, v);
  if (!host || host !== o.host) throw new Error("Tên miền khác với lúc bạn xem. Bấm Xem lại.");
  if (Number(v.is_processing) === 1) throw new Error("Project đang build, chờ xong rồi thử lại.");
  let t = null, tid = null;
  if (o.ticket) {
    tid = String(ticketIdFrom(o.ticket)); t = (await getTicket(Number(tid), { conversations: 0 })).ticket;
    const store = t.company?.whmcsId;
    if (store != null && !String(v.name).match(/\d+/g)?.includes(String(store))) throw new Error(`Ticket là của id${store} nhưng project tên "${v.name}". Chưa đổi gì, kiểm tra lại.`);
  }
  const old = await readRemote(p, LAYOUT); if (old == null) throw new Error(`Project không có ${LAYOUT}.`);
  const next = on ? addSnow(old) : removeSnow(old);
  const changes = [{ path: LAYOUT, action: "edit", content: next }];
  if (on) {
    const rep = await removalReport(p, changes);
    const lost = rep.flatMap((r) => r.removed);
    if (lost.length) throw new Error("Đã chặn, chưa gửi gì (thêm tuyết mà lại mất nội dung cũ):\n" + lost.join("\n"));
  }
  log(on ? "Thêm tuyết vào layouts/default.vue, đang build…" : "Gỡ tuyết (phần tool đã thêm), đang build…");
  const res = await pushChanges(p, changes, { wait: true, log });
  invalidateCache(p);
  const b = res[res.length - 1]?.build;
  if (!b?.ok) throw new Error(`Build chưa xong hoặc lỗi (log ${b?.log_id ?? "?"}).`);
  let seen = null;
  for (let i = 0; i < 3; i++) {
    try { const h = await (await fetch(`https://${host}/?v=${Date.now()}`)).text(); seen = /winter-falling/.test(h); } catch {}
    if (seen === on) break;
    log("Web chưa đổi, chờ 15 giây…"); await new Promise((r) => setTimeout(r, 15000));
  }
  const ok = seen === on;
  log(ok ? `✅ Web ${on ? "đã có" : "đã hết"} tuyết.` : "⚠ Chưa thấy thay đổi trên trang chủ, mở web xem lại.");
  const fx = await effectEvents(p);
  if (fx?.length) log(`⚠ Newzen Effect còn đang chạy (${fx.join(", ")}). Vào CMS → Manage Plugin → Newzen Effect → Event Manager, tắt sự kiện đó (không xóa).`);
  if (t) {
    let timeline; try { const me = crmMe()?.name; timeline = (await ticketAssignHistory(Number(tid))).map((e) => ({ at: e.at, toMe: e.to === me, awayFromMe: e.from === me && e.to !== me })); } catch {}
    const rec = recordTicket({
      ticket_id: tid, link: `${CRM_WEB}/tickets/detail/${tid}`, subject: t.subject, sender: t.creator?.name, content: htmlToText(t.description).slice(0, 1500),
      store: t.company ? `${t.company.name} #${t.company.whmcsId}` : undefined, store_id: t.company?.whmcsId != null ? String(t.company.whmcsId) : undefined,
      project_id: p, note: "effect", reply: NOTE_TEMPLATE, timeline,
      work_done: on ? `Thêm hiệu ứng tuyết rơi (build ${b.log_id})${fx?.length ? "; Newzen Effect còn chạy, cần tắt trong CMS" : ""}` : `Gỡ hiệu ứng tuyết (build ${b.log_id})`,
      // not finished = not in the sheet: Newzen Effect still on needs a person in the CMS
      status: fx?.length ? "Tự làm tay" : ok ? "xong" : "chờ duyệt",
    });
    log(`Đã ghi sổ ${rec.day}: ${rec.status}.`);
  }
  return { ok, url: `https://${host}`, build: b.log_id, newzen_effect: fx };
}
