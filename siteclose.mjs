// "Đóng / mở web": the Project Status switch of the CMS (Site Settings). No AI, no build.
// Closed = status 3 (maintenance): the live site answers 503. Never delete, never status 0 (that keeps the site up).
import { projectApi, projectView, domains } from "./lib.mjs";
import { getTicket, htmlToText, ticketIdFrom, crmMe, ticketAssignHistory, CRM_WEB, NOTE_TEMPLATE } from "./crm.mjs";
import { recordTicket } from "./tickets.mjs";

const WAIT_MS = Number(process.env.NEWZEN_CLOSE_WAIT_MS || 120000);
const NAMES = { 1: "đang mở", 3: "đã đóng (Maintenance)", 2: "Suspended", 0: "Inactive" };
const keep = (v) => ({ name: v.name, template_id: v.template?.id ?? v.template_id, organization_id: v.organization?.id ?? v.organization_id, time_zone: v.time_zone ?? null });
const hostOf = async (p, v) => { const d = await domains(p).catch(() => []); return v.domain_stable || d.find((x) => x.type !== "test")?.value || d.find((x) => x.type === "test")?.value || null; };
const code = async (host) => { try { return (await fetch(`https://${host}/?v=${Date.now()}`, { redirect: "follow", signal: AbortSignal.timeout(15000) })).status; } catch { return 0; } };

export async function info(projectId) {
  const p = String(projectId || ""); if (!/^\d+$/.test(p)) throw new Error("Chưa chọn project.");
  const v = await projectView(p); if (!v) throw new Error("Không đọc được project.");
  const host = await hostOf(p, v), st = Number(v.status);
  return { project_id: p, name: v.name, host, status: st, status_name: NAMES[st] || String(st), http: host ? await code(host) : null };
}

const jobs = new Map();
export const getSiteJob = (id) => jobs.get(String(id)) || null;
// { project_id, to: 3 | 1, host (what the person saw and confirmed), ticket? }
export function startSite(o) {
  const id = Math.random().toString(36).slice(2, 10), job = { id, state: "running", log: [], result: null, error: null };
  jobs.set(id, job);
  run(o, (t) => job.log.push(`${new Date().toLocaleTimeString("en-GB")} ${t}`)).then((r) => { job.state = "done"; job.result = r; }).catch((e) => { job.state = "error"; job.error = e.message; });
  return job;
}
async function run(o, log) {
  const p = String(o.project_id || ""), to = Number(o.to);
  if (!/^\d+$/.test(p) || ![1, 3].includes(to)) throw new Error("Thiếu project hoặc trạng thái.");
  const v = await projectView(p); if (!v) throw new Error("Không đọc được project.");
  const host = await hostOf(p, v), from = Number(v.status);
  if (!host || host !== o.host) throw new Error("Tên miền khác với lúc bạn xem. Bấm Xem trạng thái lại.");
  if (Number(v.is_processing) === 1) throw new Error("Project đang build, chờ xong rồi thử lại.");
  const k = keep(v);
  if (!k.name || !k.template_id || !k.organization_id) throw new Error("Không đọc đủ thông tin project, chưa đổi gì. Đổi trong CMS.");
  // the ticket is checked before anything changes
  let t = null, tid = null;
  if (o.ticket) {
    tid = String(ticketIdFrom(o.ticket)); t = (await getTicket(Number(tid), { conversations: 0 })).ticket;
    const store = t.company?.whmcsId;
    if (store != null && !String(v.name).match(/\d+/g)?.includes(String(store))) throw new Error(`Ticket là của id${store} nhưng project tên "${v.name}". Chưa đổi gì, kiểm tra lại.`);
  }
  if (from === to) log(`CMS đã ở trạng thái ${NAMES[to]}.`);
  else if (![1, 3].includes(from)) throw new Error(`Project đang ở trạng thái ${NAMES[from] || from}, tool không đụng. Xem trong CMS.`);
  else {
    const fd = new FormData(); for (const [a, b] of Object.entries({ ...k, status: to })) if (b != null) fd.append(a, String(b));
    await projectApi("/form/update", { method: "POST", params: { id: p }, body: fd });
    const now = await projectView(p);
    if (Number(now?.status) !== to) throw new Error("CMS chưa nhận trạng thái mới.");
    if (JSON.stringify(keep(now)) !== JSON.stringify(k)) throw new Error("Trạng thái đã đổi nhưng thông tin project khác trước, mở CMS xem ngay.");
    log(`CMS: ${NAMES[from]} → ${NAMES[to]}. Các thông tin khác giữ nguyên.`);
  }
  const want = (c) => (to === 3 ? c === 503 : c >= 200 && c < 400), t0 = Date.now(); let http = await code(host);
  while (!want(http) && Date.now() - t0 < WAIT_MS) { await new Promise((r) => setTimeout(r, 10000)); http = await code(host); }
  const ok = want(http);
  // Team rule: the CMS status counts; after 2 minutes a web that has not followed yet is only mentioned.
  log(ok ? `✅ Web trả về ${http}.` : `CMS đã đổi, web còn trả về ${http || "không vào được"} sau 2 phút. Báo xong, lát mở web xem lại.`);
  if (t) {
    let timeline; try { const me = crmMe()?.name; timeline = (await ticketAssignHistory(Number(tid))).map((e) => ({ at: e.at, toMe: e.to === me, awayFromMe: e.from === me && e.to !== me })); } catch {}
    const rec = recordTicket({
      ticket_id: tid, link: `${CRM_WEB}/tickets/detail/${tid}`, subject: t.subject, sender: t.creator?.name, content: htmlToText(t.description).slice(0, 1500),
      store: t.company ? `${t.company.name} #${t.company.whmcsId}` : undefined, store_id: t.company?.whmcsId != null ? String(t.company.whmcsId) : undefined,
      project_id: p, note: to === 3 ? "closed web" : "reopen web", reply: NOTE_TEMPLATE, timeline, work_done: `Project Status: ${NAMES[from]} → ${NAMES[to]}; ${host} trả về ${http}`, status: "xong",
    });
    log(`Đã ghi sổ ${rec.day}: ${rec.status}.`);
  }
  return { ok, url: `https://${host}`, http, status: to, shots: [] };
}
