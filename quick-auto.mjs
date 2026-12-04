// "Làm luôn" (0 token) for small tickets the AE spells out in words:
//   autoInfo -> new booking link / new phone number, when the site has exactly ONE old value to replace
//   autoSnow -> add / remove the tool's snow effect
// Anything unsure throws { useAgent: true } with the reason, and the board shows it under "Cần bạn".
import { remoteTextFiles, projectView, domains } from "./lib.mjs";
import { getTicket } from "./crm.mjs";
import { findProjects, scan, startFix, getFixJob } from "./quickfix.mjs";
import * as snow from "./snow.mjs";
import { ticketText } from "./service.mjs";

import * as gal from "./gallery.mjs";
import * as vision from "./vision.mjs";
import { autoPopup, compressImage } from "./popup-auto.mjs";
import { getTicket as crmTicket, htmlToText, attachmentList, crmMe } from "./crm.mjs";
import { loadTickets, recordTicket } from "./tickets.mjs";

const agent = (m) => Object.assign(new Error(m), { useAgent: true });
const digits = (s) => String(s).replace(/\D/g, "");

// ---------- pictures of the current request (attachments, inline images, and images inside .zip files) ----------
const IMG_MAGIC = (b) => (b[0] === 0xff && b[1] === 0xd8 ? "image/jpeg" : b[0] === 0x89 && b[1] === 0x50 ? "image/png" : b.slice(0, 4).toString() === "RIFF" && b.slice(8, 12).toString() === "WEBP" ? "image/webp" : null);
const MAX_ZIP = 300 * 1024 * 1024, MAX_IMG = 30 * 1024 * 1024, MAX_PICS = 100;
async function unzipImages(url, name, log) {
  const r = await fetch(url, { redirect: "error" });
  if (!r.ok) throw agent(`không tải được file ${name} (${r.status})`);
  if (Number(r.headers.get("content-length") || 0) > MAX_ZIP) throw agent(`file ${name} quá lớn, cần người làm`);
  const buf = new Uint8Array(await r.arrayBuffer());
  if (buf.length > MAX_ZIP) throw agent(`file ${name} quá lớn, cần người làm`);
  const { unzipSync } = await import("fflate");
  let heic = 0, skipped = 0;
  // Only picture files are read out; nothing in the zip is ever run or written to disk.
  const files = unzipSync(buf, { filter: (f) => {
    const n = f.name.replace(/\\/g, "/"), base = n.split("/").pop();
    if (/(^|\/)(__MACOSX|\.)/.test(n) || !base) return false;
    if (/\.(heic|heif)$/i.test(base)) { heic++; return false; }
    if (!/\.(jpe?g|png|webp)$/i.test(base)) { skipped++; return false; }
    return f.originalSize <= MAX_IMG;
  } });
  const out = [];
  for (const [n, data] of Object.entries(files)) {
    const b = Buffer.from(data), type = IMG_MAGIC(b);
    if (!type) { skipped++; continue; }
    out.push({ name: n.split("/").pop(), buf: b, type, from: name });
    if (out.length >= MAX_PICS) break;
  }
  log(`Giải nén ${name}: ${out.length} ảnh${heic ? `, ${heic} ảnh HEIC (iPhone) chưa đọc được` : ""}${skipped ? `, bỏ ${skipped} file không phải ảnh` : ""}`);
  return { pics: out, heic };
}
// Current round = after my last reply; none = the ticket itself.
export async function ticketPictures(ticketId, log = () => {}) {
  const { ticket: t, conversations } = await crmTicket(Number(ticketId), { conversations: 20 });
  const me = crmMe()?.name, inline = (s) => [...String(s).matchAll(/\[ảnh: (https?:[^\]\s]+)\]/g)].map((m) => ({ name: m[1].split("/").pop(), url: m[1], type: "image/*" }));
  const cur = conversations.slice(conversations.map((c) => c.user?.name === me && !c.isIncoming).lastIndexOf(true) + 1);
  let a = cur.flatMap((c) => [...attachmentList(c.attachments), ...inline(htmlToText(c.body))]);
  if (!a.length) a = [...attachmentList(t.attachments), ...inline(htmlToText(t.description))];
  a = a.filter((x, i) => a.findIndex((y) => y.url === x.url) === i);
  const pics = [], notes = [];
  for (const x of a) {
    if (/\.zip$/i.test(x.name || "") || /zip/.test(x.type || "")) { const z = await unzipImages(x.url, x.name, log); pics.push(...z.pics); if (z.heic) notes.push(`${z.heic} ảnh HEIC trong ${x.name} chưa đọc được`); continue; }
    if (/\.(heic|heif)$/i.test(x.name || "")) { notes.push(`ảnh HEIC ${x.name} chưa đọc được`); continue; }
    if (!(/^image\//.test(x.type || "") || /\.(png|jpe?g|webp)$/i.test(x.name || ""))) { notes.push(`file ${x.name} không phải ảnh`); continue; }
    const r = await fetch(x.url, { redirect: "error" }); if (!r.ok) { notes.push(`không tải được ${x.name}`); continue; }
    const b = Buffer.from(await r.arrayBuffer()), type = IMG_MAGIC(b);
    if (!type) { notes.push(`${x.name} không phải ảnh jpg/png/webp`); continue; }
    pics.push({ name: x.name, url: x.url, buf: b, type });
  }
  const text = [htmlToText(t.description), ...cur.map((c) => htmlToText(c.body))].join("\n");
  const links = [...text.matchAll(/https?:\/\/(drive\.google|photos\.app|photos\.google|www\.dropbox|dropbox|icloud|onedrive|1drv)\S*/gi)].map((m) => m[0]);
  if (links.length) notes.push(`có link ảnh ngoài (${links.slice(0, 2).join(", ")}), tool không tải được`);
  return { ticket: t, text: cur.length ? cur.map((c) => htmlToText(c.body)).join("\n") : htmlToText(t.description), pics, notes };
}

// Which kind of picture each one is (needs the picture add-on). Unsure -> "other".
async function sortPictures(pics, log) {
  if (!(await vision.ready())) throw agent("ticket có ảnh cần nhận diện (nail / tiệm / poster), máy chưa cài bộ nhận diện ảnh");
  for (const p of pics) { const k = await vision.kindOf(p.buf); p.kind = k.kind; p.guess = k.guess; p.score = k.score; }
  log("Nhận diện ảnh: " + pics.map((p) => `${p.name.slice(0, 24)} → ${p.kind}${p.kind === "other" ? ` (gần giống ${p.guess})` : ""}`).join("; "));
  return pics;
}

// ---------- gallery ----------
const NAIL_CAT = /nail|design|art|manicure|pedicure|work|móng|polish|gel|acrylic/i, SALON_CAT = /salon|shop|store|interior|space|spa\b|our (place|salon|shop)|tiệm|ambien|facilit|studio|lounge|inside|decor/i;
export function pickCategory(cats, kind, text) {
  const vis = cats.filter((c) => !c.hidden);
  const low = String(text).toLowerCase();
  // 1. the AE named a category
  const named = vis.filter((c) => c.title && c.title !== "(không tên)" && low.includes(c.title.toLowerCase()));
  if (named.length === 1) return { cat: named[0], why: "AE ghi mục" };
  if (vis.length === 1) return { cat: vis[0], why: "gallery chỉ có 1 mục" };
  // 2. by what the picture shows
  const re = kind === "nail" ? NAIL_CAT : kind === "salon" ? SALON_CAT : null;
  if (!re) return null;
  const hit = vis.filter((c) => re.test(c.title) && !(kind === "nail" ? SALON_CAT : NAIL_CAT).test(c.title));
  return hit.length === 1 ? { cat: hit[0], why: kind === "nail" ? "ảnh nail" : "ảnh tiệm" } : null;
}
async function jpegOf(p) {
  const src = p.url && p.buf.length < 400 * 1024 && p.type === "image/jpeg" ? null : p.url || `data:${p.type};base64,${p.buf.toString("base64")}`;
  if (!src) return p.buf.toString("base64");
  return (await compressImage(src)).data; // ≤ 500 KB jpeg, longest side 1254 px
}
export async function autoGallery(ticketId, log, stopped = () => false, opts = {}) {
  const src = opts.src || await ticketPictures(ticketId, log);
  if (src.notes.length && !opts.src) throw agent(src.notes.join(" · "));
  let photos = opts.photos || src.pics;
  if (!photos.length) throw agent("không thấy ảnh nào trong ticket");
  const { store, project } = await oneProject(ticketId);
  const g = await gal.load(project);
  // photos need a kind only when the AE named no category and there are several
  const named = pickCategory(g.cats, "?", src.text);
  if (!named) { if (!photos[0].kind) await sortPictures(photos, log); }
  const plan = new Map();
  for (const p of photos) {
    const c = named || pickCategory(g.cats, p.kind, src.text);
    if (!c) throw agent(`không biết đưa ảnh ${p.name} (${p.kind === "other" ? "chưa nhận ra là ảnh gì" : p.kind}) vào mục nào: gallery có ${g.cats.filter((x) => !x.hidden).map((x) => x.title).join(", ")}`);
    if (!plan.has(c.cat.id)) plan.set(c.cat.id, { cat: c.cat, why: c.why, pics: [] });
    plan.get(c.cat.id).pics.push(p);
  }
  const name = src.ticket.company?.name || `id${store}`, lines = [];
  let ok = true;
  for (const { cat, why, pics } of plan.values()) {
    if (stopped()) throw new Error("Đã dừng.");
    log(`Mục "${cat.title}" (${why}): nén và up ${pics.length} ảnh…`);
    const up = [];
    for (const p of pics) { const data = await jpegOf(p); up.push({ url: (await gal.upload({ project_id: project, data, name: `${store}-${p.name}` })).url, alt: `${name} ${p.kind === "salon" ? "salon" : "nails"}` }); }
    const cur = await gal.load(project); // version after the previous category's build
    const job = gal.startGallery({ project_id: project, version: cur.version, cat: cat.id, pics: up, ticket: String(ticketId) });
    const r = await waitJob(gal.getGalleryJob, job, log, stopped);
    ok &&= !!r.ok;
    lines.push(`• Gallery "${cat.title}": thêm ${pics.length} ảnh lên đầu (${why}), build ${r.build?.log_id ?? "?"}`);
  }
  return { ok, usage: null, report: [`id${store}: gallery ${ok ? "xong" : "đã build, CHƯA thấy đủ trên web"} (project ${project}).`, ...lines].join("\n") };
}

// ---------- popup + photos in one ticket ----------
export async function autoMixed(ticketId, log, stopped = () => false, opts = {}) {
  const src = await ticketPictures(ticketId, log);
  if (src.notes.length) throw agent(src.notes.join(" · "));
  await sortPictures(src.pics, log);
  const odd = src.pics.filter((p) => p.kind === "other");
  if (odd.length) throw agent(`chưa nhận ra ${odd.length} ảnh (${odd.map((p) => p.name.slice(0, 30)).join(", ")}) là poster hay ảnh tiệm`);
  const posters = src.pics.filter((p) => p.kind === "poster"), photos = src.pics.filter((p) => p.kind !== "poster");
  if (posters.some((p) => !p.url)) throw agent("có poster nằm trong file zip, popup cần ảnh đính kèm trực tiếp");
  const out = [];
  let ok = true;
  // Popup first: it has the most reasons to stop, and its "already in the book" check must run before this job writes the book.
  // A part this ticket already finished (book entry newer than the AE's last message) is not done twice.
  const done = await partsDone(ticketId);
  if (posters.length && done.has("popup")) log("Popup của ticket này đã làm trước đó, AE chưa nhắn gì mới: bỏ qua phần popup.");
  else if (posters.length) { const r = await autoPopup(ticketId, log, stopped, { ...opts, images: posters.map((p) => p.url).filter(Boolean), photos_done: true, gallery_part: done.has("gallery") }); ok &&= r.ok; out.push(r.report); }
  if (photos.length && done.has("gallery")) log("Gallery của ticket này đã làm trước đó, AE chưa nhắn gì mới: bỏ qua phần gallery.");
  else if (photos.length) { const r = await autoGallery(ticketId, log, stopped, { src, photos }); ok &&= r.ok; out.push(r.report); }
  if (!out.length) throw Object.assign(new Error("Popup và gallery của ticket này đều đã làm, AE chưa nhắn gì mới."), { needHuman: true });
  try { recordTicket({ ticket_id: String(ticketId), note: [posters.length && "popup", photos.length && "update gallery"].filter(Boolean).join(" + ") }); } catch {}
  return { ok, usage: null, report: out.join("\n") };
}
// Parts of a mixed ticket the book says are finished since the AE's last message: "popup" / "gallery".
async function partsDone(ticketId) {
  const out = new Set(), rec = loadTickets().filter((r) => String(r.ticket_id) === String(ticketId)).sort((a, b) => String(a.last_at).localeCompare(String(b.last_at))).pop();
  if (!rec) return out;
  const { conversations } = await crmTicket(Number(ticketId), { conversations: 10 }), me = crmMe()?.name;
  const lastAe = conversations.filter((c) => !(!c.isIncoming && c.user?.name === me)).map((c) => c.createdAt).sort().pop();
  if (lastAe && Date.parse(lastAe) > Date.parse(rec.last_at)) return out;
  const work = [].concat(rec.work_done || []).join("\n") + "\n" + (rec.note || "");
  if (/popup/i.test(work)) out.add("popup");
  if (/gallery|danh mục/i.test(work)) out.add("gallery");
  return out;
}

async function oneProject(ticketId) {
  const { ticket: t } = await getTicket(Number(ticketId), { conversations: 0 });
  const store = t.company?.whmcsId;
  const found = store ? await findProjects(String(store)) : [];
  const live = found.filter((x) => x.domain && !/\.newzensite\.online$/i.test(x.domain)), one = found.length === 1 ? found[0] : live.length === 1 ? live[0] : null; // the store's own domain = the live project
  if (!one) throw agent(`có ${found.length} project khớp id${store ?? "?"}`);
  return { store, project: String(one.id) };
}
async function waitJob(get, job, log, stopped) {
  let seen = 0;
  for (;;) {
    const j = get(job.id);
    for (; seen < j.log.length; seen++) log(j.log[seen].replace(/^\d\d:\d\d:\d\d /, ""));
    if (j.state !== "running") { if (j.state === "error") throw new Error(j.error); return j.result; }
    if (stopped()) throw new Error("Đã dừng.");
    await new Promise((r) => setTimeout(r, 2000));
  }
}

// ---------- booking link / phone ----------
// a booking page, not a picture on the media CDN (nz-website-media-r2-pub.gocheckin.net)
export const isBooking = (u) => { try { const x = new URL(u); return !/media|cdn|storage|static/i.test(x.host) && !/\.(jpe?g|png|webp|gif|svg|mp4|pdf)$/i.test(x.pathname) && (/^(book|booking|appointments?)[.-]/i.test(x.host) || /(vagaro|setmore|fresha|booksy|styleseat|glossgenius|mangomint|schedulicity|square\.site)\./i.test(x.host + ".") || /\/(book|booking|appointments?)(\/|$)/i.test(x.pathname)); } catch { return false; } };
const URL_RE = /https?:\/\/[^\s"'<>)\]]+/g;
const PHONE_RE = /(?<!\d)(?:\+?1[\s.-]?)?\(?\d{3}\)?[\s.-]*\d{3}[\s.-]*\d{4}(?!\d)/g;
// AE often glue the next word on: ".../choose-serviceNhờ team" -> ".../choose-service"
export function cleanUrl(u) {
  let s = String(u);
  const i = s.search(/[^\x21-\x7e]/);
  if (i > 0) { s = s.slice(0, i); s = s.replace(/([a-z0-9])[A-Z][A-Za-z]*$/, "$1"); }
  return s.replace(/[.,;:!?]+$/, "");
}
export function readInfoRequest(text) {
  const t = String(text), low = t.toLowerCase(), out = [];
  if (/booking|book|đặt lịch|link/.test(low)) {
    const urls = [...new Set((t.match(URL_RE) || []).map(cleanUrl))].filter(isBooking);
    if (urls.length === 1) out.push({ kind: "booking", next: urls[0] });
    else if (urls.length > 1) throw agent(`ticket có ${urls.length} link booking, không biết dùng link nào`);
  }
  if (/phone|sđt|số điện thoại|so dien thoai|\bsdt\b|số phone|hotline/.test(low)) {
    const nums = [...new Set((t.replace(URL_RE, " ").match(PHONE_RE) || []).map((p) => digits(p).slice(-10)))];
    if (nums.length === 2 && /(từ|from)[\s\S]*(sang|thành|to|→|->)/i.test(t)) out.push({ kind: "phone", next: nums[1], old: nums[0] });
    else if (nums.length === 1) out.push({ kind: "phone", next: nums[0] });
    else if (nums.length > 1) throw agent(`ticket có ${nums.length} số điện thoại (số cũ/số mới?), cần người chọn`);
  }
  if (!out.length) throw agent("không đọc ra link booking hay số điện thoại mới trong chữ AE");
  if (/giờ|hours|logo|email|địa chỉ|address|gallery|ảnh|image|coupon|popup|poster|giá|price|service/i.test(low.replace(URL_RE, " "))) throw agent("ticket còn việc khác ngoài link/SĐT");
  return out;
}
async function oldValues(project, kind) {
  const files = await remoteTextFiles(project, { refresh: true }), seen = new Map();
  for (const [path, text] of files) {
    if (/package\.json$|component-library\//.test(path)) continue;
    const hits = kind === "booking" ? (text.match(URL_RE) || []).map((u) => u.replace(/[\\.,;:]+$/, "")).filter(isBooking) : (text.match(PHONE_RE) || []).map((p) => digits(p).slice(-10));
    for (const h of hits) seen.set(h, (seen.get(h) || 0) + 1);
  }
  return seen;
}
export async function autoInfo(ticketId, log, stopped = () => false) {
  const req = await ticketText(ticketId);
  if (req.images.length) throw agent("ticket có ảnh, cần người xem");
  const asks = readInfoRequest(req.text);
  const { store, project } = await oneProject(ticketId);
  const lines = [];
  let ok = true;
  for (const a of asks) {
    const seen = await oldValues(project, a.kind);
    let olds = [...seen.keys()].filter((v) => v !== a.next);
    if (a.old) { if (!olds.includes(a.old)) throw agent(`web không có số cũ ${a.old} AE ghi`); olds = [a.old]; }
    if (!olds.length && !seen.has(a.next) && a.kind === "booking") { // new site: the Book button still points at the template's "/#"
      const s = await scan(project, "/#");
      const ids = s.hits.filter((h) => /^data\/(header|footer|setting)\.json$/.test(h.path) && (/"link_booking"\s*:\s*"$/.test(h.before) || (/"link"\s*:\s*"$/.test(h.before) && /"booking"\s*:\s*\{[^{}]*$/.test(h.before)))).map((h) => h.id);
      if (!ids.length) throw agent("web chưa có link booking nào để thay, cần người gắn link vào nút Book");
      log(`Web chưa có link booking (nút Book đang để "/#"): điền link mới vào ${ids.length} chỗ (${[...new Set(ids.map((x) => x.split("#")[0]))].join(", ")})…`);
      if (stopped()) throw new Error("Đã dừng.");
      const job = startFix({ project_id: project, find: "/#", replace: a.next, ids, ticket: String(ticketId), note: "update booking link", placeholder: true });
      const r = await waitJob(getFixJob, job, log, stopped);
      ok &&= !!r.ok;
      lines.push(`• Link booking: nút Book đang "/#" → ${a.next}, ${r.total} chỗ, build ${r.build?.log_id ?? "?"}`);
      continue;
    }
    if (!olds.length && !seen.has(a.next)) throw agent("web chưa có số điện thoại nào để thay");
    if (!olds.length) { log(`Web đã có ${a.kind === "booking" ? "link" : "số"} mới rồi, không đổi.`); lines.push(`• ${a.kind}: web đã đúng`); continue; }
    if (olds.length > 1) throw agent(`web có ${olds.length} ${a.kind === "booking" ? "link booking" : "số điện thoại"} khác nhau (${olds.slice(0, 3).join(", ")}), cần người chọn chỗ đổi`);
    const find = a.kind === "phone" ? olds[0] : olds[0];
    const s = await scan(project, find);
    if (!s.hits.length) throw agent(`không tìm lại được ${find} trên web`);
    log(`Đổi ${find} → ${a.next} (${s.hits.length} chỗ)…`);
    if (stopped()) throw new Error("Đã dừng.");
    const job = startFix({ project_id: project, find, replace: a.next, ids: s.hits.map((h) => h.id), ticket: String(ticketId), note: a.kind === "booking" ? "update booking link" : "update phone" });
    const r = await waitJob(getFixJob, job, log, stopped);
    ok &&= !!r.ok;
    lines.push(`• ${a.kind === "booking" ? "Link booking" : "SĐT"}: ${find} → ${a.next}, ${r.total} chỗ, build ${r.build?.log_id ?? "?"}`);
  }
  return { ok, usage: null, report: [`id${store}: ${ok ? "xong" : "đã build, CHƯA thấy đủ trên web"} (project ${project}).`, ...lines].join("\n") };
}

// ---------- snow ----------
export async function autoSnow(ticketId, log, stopped = () => false) {
  const req = await ticketText(ticketId), low = req.text.toLowerCase();
  if (!/tuyết|snow/.test(low)) throw agent("ticket hiệu ứng nhưng không phải tuyết rơi");
  const off = /(gỡ|tắt|bỏ|xóa|xoá|remove|turn\s*off|take\s*(off|down)|stop)/.test(low), on = /(thêm|bật|add|gắn|làm|cho|turn\s*on|update)/.test(low);
  if (off === on) throw agent("không rõ AE muốn thêm hay gỡ tuyết");
  const { store, project } = await oneProject(ticketId);
  const i = await snow.info(project);
  if (!off && i.snow !== "none") throw agent(i.snow === "tool" || i.snow === "hand" ? "web đã có tuyết rồi, xem lại web" : "không có layouts/default.vue");
  if (!off && !i.can_add) throw agent("không chèn được tuyết vào layout, cần người làm");
  if (off && i.snow !== "tool") throw agent(i.snow === "hand" ? "tuyết do người khác gắn tay, gỡ tay" : "web không có tuyết của tool để gỡ");
  if (!off && i.newzen_effect?.length) throw agent(`plugin Newzen Effect đang có sự kiện (${i.newzen_effect.join(", ")}), tắt trong CMS trước`);
  if (stopped()) throw new Error("Đã dừng.");
  const job = snow.startSnow({ project_id: project, host: i.host, on: !off, ticket: String(ticketId) });
  const r = await waitJob(snow.getSnowJob, job, log, stopped);
  return { ok: !!r.ok, usage: null, report: `id${store}: ${off ? "gỡ" : "thêm"} tuyết rơi ${r.ok ? "xong" : "đã build, CHƯA thấy trên web"} (build ${r.build}). ${r.url}` };
}
