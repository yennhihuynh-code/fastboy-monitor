// "Gallery": add pictures to the top of one category in content/gallery.yml. No AI. Only adds, never removes.
import { createHash } from "node:crypto";
import { readRemote, removalReport, blocking, pushChanges, projectView, domains } from "./lib.mjs";
import { getTicket, htmlToText, attachmentList, ticketIdFrom, crmMe, ticketAssignHistory, CRM_WEB, NOTE_TEMPLATE } from "./crm.mjs";
import { recordTicket } from "./tickets.mjs";
import { screenshots } from "./browser.mjs";
import { uploadJpeg } from "./popup-auto.mjs";
import { scalar } from "./service.mjs";

const FILE = "content/gallery.yml";
const LIST = /^(\s*)(- )?(item|items|items_gallery|list_gallery|listImg|list_image|images):\s*(\[\])?\s*$/;
const ind = (l) => l.match(/^ */)[0].length;
const lf = (s) => String(s ?? "").replace(/\r\n/g, "\n");
const hash = (s) => createHash("sha1").update(s).digest("hex");

export function parse(text) {
  const L = lf(text).split("\n"), cats = [];
  for (let i = 0; i < L.length; i++) {
    const m = L[i].match(LIST);
    if (!m) continue;
    const col = m[1].length + (m[2] ? 2 : 0);
    let z = i + 1;
    while (z < L.length && !(L[z].trim() && (ind(L[z]) < col || (ind(L[z]) === col && !/^\s*- /.test(L[z]))))) z++;
    const first = L.slice(i + 1, z).find((l) => l.trim());
    const ic = first && /^\s*- /.test(first) ? ind(first) : col;
    const starts = []; if (!m[4]) for (let k = i + 1; k < z; k++) if (ind(L[k]) === ic && /^\s*- /.test(L[k])) starts.push(k);
    const items = starts.map((s, n) => {
      const e = n + 1 < starts.length ? starts[n + 1] : z, f = {}; let cur = null;
      for (let k = s; k < e; k++) {
        const body = k === s ? " ".repeat(ic + 2) + L[k].slice(ic + 2) : L[k];
        const km = ind(body) === ic + 2 && body.slice(ic + 2).match(/^([\w-]+):(?:\s(.*)|)$/);
        if (km) cur = f[km[1]] = { first: km[2] || "", rest: [] }; else if (cur) cur.rest.push(L[k]);
      }
      return Object.fromEntries(Object.entries(f).map(([k, v]) => [k, v.first === "" && v.rest.some((l) => l.trim()) ? { nested: true } : scalar(v.first, v.rest)]));
    });
    if (items.length && !("image" in items[0])) continue;
    let a = i; while (a > 0 && !(L[a].slice(0, col).trim() === "-" && L[a][col] !== " ")) a--;
    let title = "", hidden = false;
    for (let k = a; k < L.length && (k === a || !L[k].trim() || ind(L[k]) >= col); k++) {
      const body = k === a ? " ".repeat(col) + L[k].slice(col) : L[k];
      const t = ind(body) === col && body.slice(col).match(/^(label|title):\s*(.*)$/);
      if (t && !title) title = scalar(t[2], []).replace(/<[^>]+>/g, "");
      if (/^\s+is_hidden:\s*true/.test(L[k]) && ind(L[k]) === col + 2) hidden = true;
    }
    cats.push({ id: `c${cats.length}`, title: title || "(không tên)", hidden, line: i, col: ic, empty: !!m[4] || !items.length, bracket: !!m[4], key: m[3], items });
  }
  return { lines: L, cats };
}

// Pure. urls: [{ url, alt }] -> new text with the pictures first in the category.
export function addImages(text, catId, pics, now = Date.now()) {
  const { lines: L, cats } = parse(text), c = cats.find((x) => x.id === catId);
  if (!c) throw new Error("Không thấy danh mục.");
  if (!pics.length) throw new Error("Chưa có ảnh.");
  const like = c.items[0] || cats.find((x) => x.items.length)?.items[0] || { image: "", image_alt: "", created_at: "" };
  const pool = c.items.length ? c.items : cats.flatMap((x) => x.items);
  const rows = pics.flatMap((p) => Object.keys(like).map((k, n) => {
    let v = '""';
    if (k === "image") v = JSON.stringify(p.url);
    else if (k === "image_alt" || k === "alt") v = JSON.stringify(p.alt || "");
    else if (k === "created_at") v = String(now);
    else if (k === "priority") v = "0";
    else if (k === "is_hot") v = pool.length && pool.every((x) => String(x.is_hot) === "true") ? "true" : "false"; // "hot" also shows on the home page
    else if (/^(true|false)$/.test(String(like[k]))) v = "false";
    else if (k === "image_source") v = JSON.stringify(like[k]);
    return `${" ".repeat(c.col)}${n ? "  " : "- "}${k}: ${v}`;
  }));
  const out = [...L];
  out.splice(c.line, 1, c.bracket ? L[c.line].replace(/\s*\[\]\s*$/, "") : L[c.line], ...rows);
  const next = out.join("\n"), after = parse(next).cats;
  // Proof: same categories, same old pictures in the same order, new ones in front.
  const img = (x) => x.items.map((i) => i.image);
  const good = after.length === cats.length && cats.every((x, n) => JSON.stringify(img(after[n])) === JSON.stringify(x.id === catId ? [...pics.map((p) => p.url), ...img(x)] : img(x)));
  if (!good) throw new Error("Tự kiểm không khớp, chưa gửi gì. Giao AI làm ticket này.");
  return next;
}

export async function load(projectId) {
  const text = await readRemote(String(projectId), FILE);
  if (text == null) throw new Error("Web này không có content/gallery.yml.");
  const { cats } = parse(text);
  if (!cats.length) throw new Error("Không đọc được gallery của template này. Giao AI làm từng bước.");
  return { version: hash(lf(text)), cats: cats.map((c) => ({ id: c.id, title: c.title, hidden: c.hidden, n: c.items.length, sample: c.items.slice(0, 4).map((x) => x.image).filter((u) => /^https:/.test(u)) })) };
}
export async function ticketImages(ticket) {
  const { ticket: t, conversations } = await getTicket(Number(ticketIdFrom(ticket)), { conversations: 20 });
  const me = crmMe()?.name, inline = (s) => [...String(s).matchAll(/\[ảnh: (https?:[^\]\s]+)\]/g)].map((m) => ({ name: m[1].split("/").pop(), url: m[1], type: "image/*" }));
  const cur = conversations.slice(conversations.map((c) => c.user?.name === me && !c.isIncoming).lastIndexOf(true) + 1);
  let a = cur.flatMap((c) => [...attachmentList(c.attachments), ...inline(htmlToText(c.body))]);
  if (!a.length) a = [...attachmentList(t.attachments), ...inline(htmlToText(t.description))];
  const isImg = (x) => /^image\//.test(x.type || "") || /\.(png|jpe?g|webp)$/i.test(x.name || "");
  return { subject: t.subject, text: [htmlToText(t.description), ...cur.map((c) => htmlToText(c.body))].join("\n---\n"), images: a.filter(isImg), others: a.filter((x) => !isImg(x)).map((x) => x.name) };
}
export async function upload(o) {
  if (!/^\d+$/.test(String(o.project_id))) throw new Error("Chưa chọn project.");
  const buf = Buffer.from(String(o.data || ""), "base64");
  if (buf.length < 100 || buf[0] !== 0xff || buf[1] !== 0xd8) throw new Error("Ảnh không hợp lệ.");
  return { url: await uploadJpeg(String(o.project_id), buf, String(o.name || "anh").replace(/\.\w+$/, ""), "gallery") };
}

const jobs = new Map();
export const getGalleryJob = (id) => jobs.get(String(id)) || null;
export function startGallery(o) {
  const id = Math.random().toString(36).slice(2, 10), job = { id, state: "running", log: [], result: null, error: null };
  jobs.set(id, job);
  run(o, (t) => job.log.push(`${new Date().toLocaleTimeString("en-GB")} ${t}`)).then((r) => { job.state = "done"; job.result = r; }).catch((e) => { job.state = "error"; job.error = e.message; });
  return job;
}
async function run(o, log) {
  const p = String(o.project_id || ""), old = await readRemote(p, FILE);
  if (old == null) throw new Error("Không đọc được content/gallery.yml.");
  if (hash(lf(old)) !== o.version) throw new Error("Gallery vừa bị người khác sửa. Bấm Tải lại rồi làm lại.");
  const pics = (o.pics || []).filter((x) => /^https:\/\//.test(x.url || ""));
  const title = parse(old).cats.find((c) => c.id === o.cat)?.title;
  const next = addImages(old, o.cat, pics), change = [{ path: FILE, action: "edit", content: next }];
  const bad = blocking(await removalReport(p, change));
  if (bad.length) throw new Error("Đã chặn, chưa gửi gì:\n" + bad.flatMap((r) => r.removed).join("\n"));
  const view = await projectView(p);
  if (Number(view?.is_processing) === 1) throw new Error("Project đang build, chờ xong rồi thử lại.");
  log(`Thêm ${pics.length} ảnh vào "${title}", đang build…`);
  const b = (await pushChanges(p, change, { wait: true, log })).at(-1)?.build;
  if (!b?.ok) throw new Error(`Build chưa xong hoặc lỗi (log ${b?.log_id ?? "?"}).`);
  const dom = await domains(p).catch(() => []);
  const host = view?.domain_stable || dom.find((d) => d.type !== "test")?.value || dom.find((d) => d.type === "test")?.value, url = `https://${host}/gallery`;
  let seen = 0;
  for (let i = 0; i < 4; i++) {
    try { const h = decodeURIComponent((await (await fetch(`${url}?v=${Date.now()}`)).text()).replace(/%(?![0-9a-f]{2})/gi, "%25")); seen = pics.filter((x) => h.includes(decodeURIComponent(x.url.split("/").pop()))).length; } catch {}
    if (seen === pics.length) break;
    log(`Web thấy ${seen}/${pics.length} ảnh, chờ 15 giây…`); await new Promise((r) => setTimeout(r, 15000));
  }
  const ok = seen === pics.length;
  log(ok ? `✅ Web thật có đủ ${seen} ảnh mới.` : `⚠ Web mới thấy ${seen}/${pics.length} ảnh (có thể do phân trang). Mở ${url} xem lại.`);
  let shots = [];
  try { shots = (await screenshots(url, [1366, 375], { fullPage: true, maxHeight: 3000 })).map((s) => ({ width: s.width, data: Buffer.isBuffer(s.data) ? s.data.toString("base64") : s.data })); } catch (e) { log("Không chụp được web: " + e.message); }
  if (o.ticket) {
    const id = String(ticketIdFrom(o.ticket)), { ticket: t } = await getTicket(Number(id), { conversations: 0 });
    let timeline;
    try { const me = crmMe()?.name; timeline = (await ticketAssignHistory(Number(id))).map((e) => ({ at: e.at, toMe: e.to === me, awayFromMe: e.from === me && e.to !== me })); } catch {}
    const rec = recordTicket({
      ticket_id: id, link: `${CRM_WEB}/tickets/detail/${id}`, subject: t.subject, sender: t.creator?.name, content: htmlToText(t.description).slice(0, 1500),
      store: t.company ? `${t.company.name} #${t.company.whmcsId}` : undefined, store_id: t.company?.whmcsId != null ? String(t.company.whmcsId) : undefined,
      project_id: p, builds: [String(b.log_id)], files: [FILE], note: "update gallery", reply: NOTE_TEMPLATE, timeline, work_done: `Thêm ${pics.length} ảnh lên đầu danh mục "${title}"`, status: ok ? "xong" : "đang làm",
    });
    log(`Đã ghi sổ ${rec.day}: ${rec.status}.`);
  }
  return { build: b, url, ok, shots };
}
