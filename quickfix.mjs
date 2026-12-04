// "Sửa nhanh": find the old text on a site, tick the places, replace, build, check the live site. No AI, no token.
// Works for phone numbers (any format), links, e-mails, prices, hours, names: anything that is plain text.
import { projectApi, remoteTextFiles, readRemote, removalReport, pushChanges, domains, projectView } from "./lib.mjs";
import { getTicket, htmlToText, ticketIdFrom, crmMe, ticketAssignHistory, CRM_WEB, NOTE_TEMPLATE } from "./crm.mjs";
import { recordTicket } from "./tickets.mjs";
import { screenshots } from "./browser.mjs";

const ORGS = (process.env.NEWZEN_ORG_IDS || "74,103").split(/[,\s]+/).filter(Boolean);
const digits = (s) => String(s).replace(/\D/g, "");
const isPhone = (s) => /^[\d\s().+-]+$/.test(s.trim()) && /^1?\d{10}$/.test(digits(s));
const phone10 = (s) => digits(s).slice(-10);
const rx = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// A phone matches in every way it can be written; other text matches exactly.
export function matcher(find) {
  const f = String(find || "").trim();
  if (f.length < 2) throw new Error("Nhập ít nhất 2 ký tự cần tìm.");
  if (!isPhone(f)) return { phone: false, re: () => new RegExp(rx(f), "g") };
  const d = phone10(f);
  return { phone: true, re: () => new RegExp(`(?<!\\d)(?:\\+?1[\\s.-]?)?\\(?${d.slice(0, 3)}\\)?[\\s.-]*${d.slice(3, 6)}[\\s.-]*${d.slice(6)}(?!\\d)`, "g") };
}
// tel:/sms: links and +1… stay machine numbers, visible text gets the team's (123) 456-7890.
export function replacement(m, before, hit, next) {
  if (!m.phone) return next;
  const d = phone10(next);
  if (/(tel|sms):\s*$/i.test(before) || /^\+1\d{10}$/.test(hit)) return `+1${d}`;
  if (/^\d{10,11}$/.test(hit) && /[=/]$/.test(before)) return d;
  return `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}`;
}

export async function findProjects(q) {
  const s = String(q || "").trim();
  if (!/^\d{2,7}$/.test(s)) throw new Error("Nhập số tiệm (vd 6817).");
  const out = [];
  for (const org of ORGS) {
    const d = await projectApi("/site", { params: { organization_id: org, name: s } });
    for (const x of d?.data?.items || []) out.push({ id: String(x.id), code: x.code, domain: x.domain_stable, template: x.template_name, org });
  }
  return out;
}

export async function scan(projectId, find) {
  const m = matcher(find);
  const files = await remoteTextFiles(String(projectId), { refresh: true });
  const hits = [];
  for (const [path, text] of files) {
    if (/package\.json$/.test(path)) continue;
    let n = 0;
    for (const x of text.matchAll(m.re())) {
      const a = Math.max(0, x.index - 60), b = x.index + x[0].length;
      hits.push({ id: `${path}#${n++}`, path, line: text.slice(0, x.index).split("\n").length, before: text.slice(a, x.index).replace(/\s+/g, " "), hit: x[0], after: text.slice(b, b + 60).replace(/\s+/g, " ") });
      if (hits.length > 300) throw new Error("Hơn 300 chỗ khớp, nhập chữ cụ thể hơn.");
    }
  }
  return { phone: m.phone, hits };
}

// Pure: replace only the ticked occurrences in one file.
export function applyTo(text, path, find, next, chosen) {
  const m = matcher(find);
  let n = 0, done = 0;
  const out = text.replace(m.re(), (hit, offset) => {
    if (!chosen.has(`${path}#${n++}`)) return hit;
    done++;
    return replacement(m, text.slice(Math.max(0, offset - 12), offset), hit, next);
  });
  return { text: out, done };
}

const jobs = new Map();
export const getFixJob = (id) => jobs.get(String(id)) || null;
// { project_id, find, replace, ids[], ticket?, note? }
export function startFix(o) {
  const id = Math.random().toString(36).slice(2, 10);
  const job = { id, state: "running", log: [], result: null, error: null };
  jobs.set(id, job);
  const log = (t) => job.log.push(`${new Date().toLocaleTimeString("en-GB")} ${t}`);
  run(o, log).then((r) => { job.state = "done"; job.result = r; }).catch((e) => { job.state = "error"; job.error = e.message; });
  return job;
}

async function run(o, log) {
  const p = String(o.project_id || ""), next = String(o.replace ?? "").trim(), find = String(o.find || "").trim();
  if (!/^\d+$/.test(p)) throw new Error("Chưa chọn project.");
  if (!next) throw new Error("Chưa nhập nội dung mới.");
  if (/[\r\n"\\]/.test(next)) throw new Error('Nội dung mới không được có xuống dòng, dấu " hoặc \\ (dễ hỏng file). Trường hợp này sửa trong CMS.');
  const m = matcher(find);
  if (m.phone && !isPhone(next)) throw new Error("Số cũ là số điện thoại nhưng nội dung mới không phải số 10 chữ số.");
  const chosen = new Set(o.ids || []);
  if (!chosen.size) throw new Error("Chưa chọn chỗ nào.");
  const changes = [];
  let total = 0;
  for (const path of new Set([...chosen].map((x) => x.slice(0, x.lastIndexOf("#"))))) {
    const old = await readRemote(p, path); // fresh copy: someone may have saved since the search
    if (old == null) throw new Error(`Không đọc được ${path}.`);
    const r = applyTo(old, path, find, next, chosen);
    const want = [...chosen].filter((x) => x.slice(0, x.lastIndexOf("#")) === path).length;
    if (r.done !== want) throw new Error(`${path} vừa bị người khác sửa. Bấm Tìm lại.`);
    if (/\.json$/i.test(path)) { try { JSON.parse(r.text); } catch { throw new Error(`Thay xong ${path} bị hỏng JSON, chưa gửi gì.`); } }
    if (/\.ya?ml$/i.test(path) && !m.phone && /: |\s#|^[\s&*!|>%@`'{}[\]-]/.test(next) && !/: |\s#/.test(find)) throw new Error(`Nội dung mới có ký tự dễ hỏng file YAML (${path}), chưa gửi gì. Sửa trong CMS hoặc giao AI.`);
    total += r.done;
    changes.push({ path, action: "edit", content: r.text });
  }
  const bad = [];
  for (const r of await removalReport(p, changes)) for (const x of r.removed) if (!(x.startsWith("link/ảnh bị bỏ:") && [...x.matchAll(m.re())].length)) bad.push(`${r.path}: ${x}`);
  if (bad.length) throw new Error("Đã chặn, chưa gửi gì:\n" + bad.join("\n"));
  const view = await projectView(p);
  if (Number(view?.is_processing) === 1) throw new Error("Project đang build, chờ xong rồi thử lại.");
  log(`Thay ${total} chỗ trong ${changes.length} file, đang build…`);
  const res = await pushChanges(p, changes, { wait: true, log });
  const b = res[res.length - 1]?.build;
  if (!b?.ok) throw new Error(`Build chưa xong hoặc lỗi (log ${b?.log_id ?? "?"}).`);

  const dom = await domains(p).catch(() => []);
  const host = view?.domain_stable || dom.find((d) => d.type !== "test")?.value || dom.find((d) => d.type === "test")?.value;
  const pages = ["/", "/contact", "/about", "/service", "/services"];
  const seen = { new_on: [], old_on: [] };
  const nm = matcher(next);
  for (let i = 0; i < 3; i++) {
    seen.new_on = []; seen.old_on = [];
    for (const pg of pages) {
      try {
        const r = await fetch(`https://${host}${pg}?v=${Date.now()}`);
        if (!r.ok) continue;
        const h = (await r.text()).replace(/&amp;/g, "&");
        if (nm.re().test(h)) seen.new_on.push(pg);
        if (!(next.includes(find)) && !o.placeholder && m.re().test(h)) seen.old_on.push(pg); // a placeholder like "/#" also lives in other links
      } catch {}
    }
    if (seen.new_on.length) break;
    log("Web chưa thấy nội dung mới, chờ 15 giây…");
    await new Promise((r) => setTimeout(r, 15000));
  }
  const ok = seen.new_on.length > 0;
  log(ok ? `✅ Web đã có nội dung mới ở: ${seen.new_on.join(", ")}` : "⚠ Chưa thấy nội dung mới trên các trang chính, mở web xem lại.");
  if (seen.old_on.length) log(`⚠ Nội dung cũ vẫn còn ở: ${seen.old_on.join(", ")}`);
  let shots = [];
  try { shots = (await screenshots(`https://${host}${seen.new_on[0] || "/"}`, [1366, 375], {})).map((s) => ({ width: s.width, data: Buffer.isBuffer(s.data) ? s.data.toString("base64") : s.data })); } catch (e) { log("Không chụp được web: " + e.message); }

  if (o.ticket) {
    const id = String(ticketIdFrom(o.ticket));
    const { ticket: t } = await getTicket(Number(id), { conversations: 0 });
    let timeline;
    try { const me = crmMe()?.name; timeline = (await ticketAssignHistory(Number(id))).map((e) => ({ at: e.at, toMe: e.to === me, awayFromMe: e.from === me && e.to !== me })); } catch {}
    const rec = recordTicket({
      ticket_id: id, link: `${CRM_WEB}/tickets/detail/${id}`, subject: t.subject, sender: t.creator?.name, content: htmlToText(t.description).slice(0, 1500),
      store: t.company ? `${t.company.name} #${t.company.whmcsId}` : undefined, store_id: t.company?.whmcsId != null ? String(t.company.whmcsId) : undefined,
      project_id: p, builds: [String(b.log_id)], files: changes.map((c) => c.path), note: o.note || undefined, reply: NOTE_TEMPLATE, timeline,
      work_done: `Sửa nhanh: "${find}" → "${next}", ${total} chỗ (${changes.map((c) => c.path).join(", ")})`, status: ok && !seen.old_on.length ? "xong" : "đang làm",
    });
    log(`Đã ghi sổ ${rec.day}: ${rec.status}.`);
  }
  return { build: b, total, files: changes.map((c) => c.path), url: `https://${host}`, ok, ...seen, shots };
}
