// Shared Newzensite API helpers, used by server.mjs, pull.mjs and push.mjs.
// Zero dependencies (Node 18+).
//
// Env:
//   Token: %APPDATA%\newzensite-mcp\token (written by the login page, see auth.mjs),
//          falling back to NEWZEN_TOKEN
//   NEWZEN_API    (optional) default https://api.newzensite.com/api/v1/web_portal

import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { getToken, login } from "./auth.mjs";

export { getToken };
export const PORTAL = (process.env.NEWZEN_API || "https://api.newzensite.com/api/v1/web_portal")
  .replace(/\/$/, "")
  .replace(/\/project$/, ""); // older configs pointed NEWZEN_API at .../web_portal/project

// When the token is missing/expired: open the token page and wait for it (MCP + CLI).
// Set NEWZEN_NO_LOGIN=1 to just fail instead.
const autoLogin = () => process.env.NEWZEN_NO_LOGIN !== "1"; // read at call time: the Monitor sets it after this file is loaded
async function relogin(why) {
  if (!autoLogin()) throw new Error(`${why.split(" — ")[0]} Bấm Đăng nhập Newzen trên Monitor (hoặc gọi tool login).`);
  const r = await login();
  if (!r.ok) throw new Error(`${why} ${r.message} Gọi tool login để thử lại.`);
}

// Source files worth reading / diffing as text.
export const TEXT_EXT = /\.(vue|astro|ya?ml|scss|css|json|ts|js|mjs|md|html|svg|txt)$/i;
const SKIP_DIR = /(^|\/)(node_modules|\.output|\.nuxt|\.git)\//;
// Rewritten by the server's own install step; never pushed unless named explicitly.
const NEVER_AUTO_PUSH = /(^|\/)(package\.json|pnpm-lock\.yaml|package-lock\.json|yarn\.lock)$/;
export const MAX_FILES_PER_BUILD = 20; // PHP max_file_uploads on the server

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- HTTP ----------
// path is relative to PORTAL, e.g. "/project/project-log/list" or "/project-domain/site".
export async function api(path, opts = {}, retried = false) {
  const { method = "GET", params, body, raw = false, timeoutMs = method === "GET" ? 60_000 : 300_000 } = opts;
  if (!getToken()) {
    if (retried) throw new Error("Chưa có token.");
    await relogin("Chưa có token Newzensite — đã mở trang nhập token trên trình duyệt.");
    return api(path, opts, true);
  }
  const url = new URL(PORTAL + path);
  for (const [k, v] of Object.entries(params || {})) if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, String(v));
  const res = await fetch(url, {
    method,
    body,
    headers: {
      Accept: "application/json, */*",
      Authorization: `Bearer ${getToken()}`,
      Origin: "https://apps.newzensite.com",
      Referer: "https://apps.newzensite.com/",
    },
    signal: AbortSignal.timeout(timeoutMs),
  }).catch((e) => {
    if (e?.name === "TimeoutError" || e?.name === "AbortError") throw new Error(`Newzen không phản hồi (quá ${Math.round(timeoutMs / 1000)} giây) ${method} ${url.pathname}. Kiểm tra mạng / VPN rồi thử lại.`);
    throw new Error(`Không kết nối được Newzen (${e?.cause?.code || e?.message || "lỗi mạng"}). Kiểm tra mạng / VPN rồi thử lại.`);
  });
  if (res.status === 401 && !retried) {
    await relogin("Token hết hạn (HTTP 401) — đã mở trang nhập token trên trình duyệt.");
    return api(path, opts, true);
  }
  const text = await res.text();
  if (raw) {
    if (!res.ok) throw new Error(`HTTP ${res.status} ${method} ${url.pathname}: ${text.slice(0, 1000)}`);
    return text;
  }
  let data;
  try { data = JSON.parse(text); } catch { data = text; }
  if (!res.ok) {
    const msg = typeof data === "string" ? data.slice(0, 2000) : JSON.stringify(data).slice(0, 2000);
    if (res.status === 401) throw new Error("Token vẫn bị từ chối (HTTP 401). Gọi tool login để nhập token khác.");
    throw new Error(`HTTP ${res.status} ${method} ${url.pathname}: ${msg}`);
  }
  return data;
}
export const projectApi = (path, opts) => api("/project" + path, opts);

// ---------- Files ----------
export async function listAllPaths(projectId) {
  const tree = await projectApi("/project-path", { params: { project_id: projectId } });
  return (tree?.data?.data || []).map((x) => x.path).filter((p) => p && !SKIP_DIR.test(p));
}

// read-file returns the raw file body. null = not found.
export async function readRemote(projectId, path) {
  try {
    return await projectApi("/project-path/read-file", { params: { project_id: projectId, path_file: path }, raw: true });
  } catch (e) {
    if (/HTTP 404|HTTP 400/.test(e.message)) return null;
    throw e;
  }
}

async function pool(items, n, fn) {
  const q = [...items];
  await Promise.all(Array.from({ length: Math.min(n, q.length) }, async () => { while (q.length) await fn(q.shift()); }));
}

// Download every text source file. Returns { ok, total, failed[] }.
export async function pullProject(projectId, root, { only } = {}) {
  let paths = (await listAllPaths(projectId)).filter((p) => TEXT_EXT.test(p));
  if (only) paths = paths.filter((p) => only.test(p));
  let ok = 0;
  const failed = [];
  await pool(paths, 8, async (p) => {
    const body = await readRemote(projectId, p).catch(() => null);
    if (body === null) { failed.push(p); return; }
    const out = join(root, p);
    await mkdir(dirname(out), { recursive: true });
    await writeFile(out, body, "utf8");
    ok++;
  });
  return { ok, total: paths.length, failed };
}

// In-memory cache of remote text files for search_files (per project, 5 min).
const textCache = new Map();
export async function remoteTextFiles(projectId, { refresh = false } = {}) {
  const hit = textCache.get(projectId);
  if (hit && !refresh && Date.now() - hit.at < 5 * 60 * 1000) return hit.files;
  const paths = (await listAllPaths(projectId)).filter((p) => TEXT_EXT.test(p) && !/(^|\/)(pnpm-lock\.yaml|package-lock\.json|yarn\.lock)$/.test(p));
  const files = new Map();
  await pool(paths, 8, async (p) => {
    const body = await readRemote(projectId, p).catch(() => null);
    if (body !== null) files.set(p, body);
  });
  textCache.set(projectId, { at: Date.now(), files });
  return files;
}
export const invalidateCache = (projectId) => textCache.delete(String(projectId));

async function walk(root, dir = root) {
  const out = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    const rel = relative(root, p).split(sep).join("/");
    if (e.isDirectory()) { if (!SKIP_DIR.test(rel + "/")) out.push(...(await walk(root, p))); }
    else if (TEXT_EXT.test(e.name) && !NEVER_AUTO_PUSH.test(rel)) out.push(rel);
  }
  return out;
}

const norm = (s) => s.replace(/\r\n/g, "\n");

// Compare local files with the server. files = explicit list (relative paths) or all text files.
export async function diffLocal(projectId, root, files) {
  const candidates = files?.length ? files.map((f) => f.replace(/\\/g, "/").replace(/^\.\//, "")) : await walk(root);
  const changed = [];
  await pool(candidates, 8, async (path) => {
    const local = await readFile(join(root, path), "utf8");
    const server = await readRemote(projectId, path);
    if (server === null) changed.push({ path, action: "create", content: local });
    else if (norm(server) !== norm(local)) changed.push({ path, action: "edit", content: local });
  });
  return changed.sort((a, b) => a.path.localeCompare(b.path));
}

// ---------- Removal guard ----------
// Finds existing content that a change would take away: deleted files, links/images that disappear,
// fewer list items (YAML "- …" / JSON array elements), or a file that shrinks a lot.
// push_files / build refuse such changes unless the caller passes allow_remove after asking the user.
const URL_RE_RAW = /https?:\/\/[^\s"'<>\]]+/g;
// Keep "(…)" that belongs to the URL (e.g. index-8606(5)-16395.webp), drop a closing ")" from "(url)".
const urlsIn = (s) => (s.match(URL_RE_RAW) || []).map((u) => {
  while (u.endsWith(")") && (u.match(/\(/g) || []).length < (u.match(/\)/g) || []).length) u = u.slice(0, -1);
  return u.replace(/[.,;]+$/, "");
});
function jsonArrayItems(v) {
  if (Array.isArray(v)) return v.length + v.reduce((n, x) => n + jsonArrayItems(x), 0);
  if (v && typeof v === "object") return Object.values(v).reduce((n, x) => n + jsonArrayItems(x), 0);
  return 0;
}
// YAML list item (popup slide…) that holds `url`, with its time_end if any.
function yamlItemOf(text, url) {
  const lines = norm(text).split("\n");
  const at = lines.findIndex((l) => l.includes(url));
  if (at < 0) return null;
  let s = at;
  while (s > 0 && !/^\s*-\s/.test(lines[s])) s--;
  if (!/^\s*-\s/.test(lines[s])) return null;
  const ind = lines[s].match(/^\s*/)[0].length;
  let e = s + 1;
  while (e < lines.length && !(lines[e].trim() && lines[e].match(/^\s*/)[0].length <= ind)) e++;
  const block = lines.slice(s, e).join("\n");
  const m = block.match(/time_end:\s*["']?([0-9]{4}-[0-9]{2}-[0-9]{2}[^"'\n]*)/);
  return { lines: e - s, timeEnd: m ? m[1].trim() : null };
}
const isExpired = (t) => { const d = Date.parse(t); return !Number.isNaN(d) && d < Date.now(); };

export async function removalReport(projectId, changes) {
  const out = [];
  await pool(changes, 8, async (c) => {
    if (c.action === "delete") { out.push({ path: c.path, removed: ["XÓA CẢ FILE"] }); return; }
    if (c.action !== "edit") return;
    const old = await readRemote(projectId, c.path);
    if (old === null) return;
    const now = c.content ?? "";
    const removed = [], expired = [];
    const nowUrls = new Set(urlsIn(now));
    const gone = [...new Set(urlsIn(old))].filter((u) => !nowUrls.has(u));
    // Popup slides whose time_end has passed may be dropped (team rule): report, don't block.
    let expiredItems = 0, expiredLines = 0;
    for (const u of gone) {
      const it = /\.(ya?ml|md)$/i.test(c.path) ? yamlItemOf(old, u) : null;
      if (it?.timeEnd && isExpired(it.timeEnd)) { expired.push(`slide hết hạn ${it.timeEnd.slice(0, 10)}: ${u}`); expiredItems++; expiredLines += it.lines; }
      else removed.push(`link/ảnh bị bỏ: ${u}`);
    }
    if (/\.(ya?ml|md)$/i.test(c.path)) {
      const items = (s) => (s.match(/^\s*-\s/gm) || []).length;
      if (items(now) < items(old) - expiredItems) removed.push(`số mục danh sách (- …) giảm ${items(old)} → ${items(now)}${expiredItems ? ` (đã trừ ${expiredItems} slide hết hạn)` : ""}`);
    }
    if (/\.json$/i.test(c.path)) {
      try { const a = jsonArrayItems(JSON.parse(old)), b = jsonArrayItems(JSON.parse(now)); if (b < a) removed.push(`số phần tử mảng JSON giảm ${a} → ${b}`); } catch {}
    }
    const lines = (s) => norm(s).split("\n").filter((l) => l.trim()).length;
    const drop = lines(old) - lines(now) - expiredLines;
    if (drop > 5) removed.push(`file ngắn đi ${drop} dòng (${lines(old)} → ${lines(now)}${expiredLines ? `, đã trừ ${expiredLines} dòng slide hết hạn` : ""})`);
    if (removed.length || expired.length) out.push({ path: c.path, removed, expired });
  });
  return out.sort((a, b) => a.path.localeCompare(b.path));
}
// Only real removals block; dropping expired slides is allowed.
export const blocking = (report) => report.filter((r) => r.removed.length);

export function removalBlockedMessage(report) {
  return "ĐÃ CHẶN, CHƯA GỬI GÌ LÊN SERVER. Thay đổi này bỏ đi nội dung đang có:\n" +
    blocking(report).map((r) => `• ${r.path}\n    - ${r.removed.join("\n    - ")}`).join("\n") +
    "\n\nQuy tắc: chỉ THÊM/SỬA đúng phần được yêu cầu, giữ nguyên nội dung cũ. " +
    "Nếu ticket không ghi rõ là xóa/thay thế thì sửa lại để giữ nội dung cũ. " +
    "Nếu thật sự cần bỏ, HỎI NGƯỜI DÙNG trước bằng tool ask_user (liệt kê đúng các mục trên), được đồng ý rồi mới gọi lại với allow_remove=true. " +
    "Không được báo với người dùng là 'không xóa gì'.";
}

// ---------- Popup slides in content yml ----------
// Every `list_items:` under a `popup_setting:` block -> [{ block, items: [{image, image_alt, time_start, time_end, status}] }]
// status: "hết hạn" | "đặt lịch" | "còn hạn" | "chưa đặt ngày" (team rule: delete expired, keep the rest).
const yv = (s) => { const v = String(s ?? "").trim().replace(/^["']|["']$/g, ""); return v === "~" || v === "null" ? "" : v; };
export function popupSlides(text, now = Date.now()) {
  const L = norm(text).split("\n");
  const out = [];
  for (let i = 0; i < L.length; i++) {
    if (!/^\s*popup_setting:\s*$/.test(L[i])) continue;
    const base = L[i].match(/^\s*/)[0].length;
    let j = i + 1;
    while (j < L.length && !/^\s*list_items:\s*$/.test(L[j]) && !(L[j].trim() && L[j].match(/^\s*/)[0].length <= base)) j++;
    if (j >= L.length || !/^\s*list_items:/.test(L[j])) continue;
    const items = [];
    let cur = null;
    for (let k = j + 1; k < L.length; k++) {
      const line = L[k];
      if (line.trim() && line.match(/^\s*/)[0].length <= base) break;
      const m = line.match(/^\s*(-\s+)?([a-z_]+):\s*(.*)$/);
      if (!m) continue;
      if (m[1]) { cur = {}; items.push(cur); }
      if (cur && ["image", "image_alt", "time_start", "time_end", "link"].includes(m[2])) cur[m[2]] = yv(m[3]);
    }
    for (const it of items) {
      const s = Date.parse(it.time_start || ""), e = Date.parse(it.time_end || "");
      it.status = !Number.isNaN(e) && e < now ? "hết hạn" : !Number.isNaN(s) && s > now ? "đặt lịch" : it.time_start || it.time_end ? "còn hạn" : "chưa đặt ngày";
    }
    out.push({ line: i + 1, items });
  }
  return out;
}

// ---------- Build ----------
export async function latestBuildId(projectId) {
  const j = await projectApi("/project-log/list", { params: { project_id: projectId } }).catch(() => null);
  return Number(j?.data?.items?.[0]?.id) || 0;
}

// Builds are tracked through project-log/list (status 0 = running, 1 = success, else failed).
// project-log/show alone is not enough: right after a POST it can still return the PREVIOUS log.
export async function waitForBuild(projectId, prevId, { maxMs = 15 * 60 * 1000, onTick } = {}) {
  const start = Date.now();
  while (Date.now() - start < maxMs) {
    await sleep(10000);
    const j = await projectApi("/project-log/list", { params: { project_id: projectId } }).catch(() => null);
    const build = (j?.data?.items || []).find((b) => Number(b.id) > prevId);
    onTick?.(build);
    if (!build) continue;
    const status = Number(build.status);
    if (status === 0) continue;
    return { ok: status === 1, log_id: build.id, status, seconds: Math.round((Date.now() - start) / 1000) };
  }
  return { ok: false, timeout: true, seconds: Math.round((Date.now() - start) / 1000) };
}

export async function buildTail(projectId, logId, chars = 1500) {
  const d = await projectApi("/project-log/show", { params: { project_id: projectId, id: logId } }).catch(() => "");
  const s = (typeof d === "string" ? d : JSON.stringify(d)).replace(/<\/?br\s*\/?>/gi, "").replace(/\x1b\[[0-9;]*m/g, "");
  return s.length > chars ? "…" + s.slice(-chars) : s;
}

// Send up to 20 files in one change-batch request (each request starts a build).
export async function sendBatch(projectId, changes) {
  if (changes.length > MAX_FILES_PER_BUILD) throw new Error(`Tối đa ${MAX_FILES_PER_BUILD} file mỗi lần.`);
  const fd = new FormData();
  for (const c of changes) fd.append("file[]", new Blob([c.action === "delete" ? "" : c.content], { type: "text/plain" }), "data.txt");
  fd.append("project_id", String(projectId));
  changes.forEach((c, i) => {
    fd.append(`path_file[${i}][src]`, c.path);
    fd.append(`path_file[${i}][type]`, "file");
    fd.append(`path_file[${i}][action]`, c.action);
  });
  fd.append("only_generate_static", "0");
  const res = await projectApi("/project-path-upload/change-batch", { method: "POST", body: fd, raw: true });
  if (!/successfully/i.test(res)) throw new Error("Server không xác nhận: " + res.slice(0, 300));
  return res;
}

// Send all changes in chunks of 20, waiting for each build before the next chunk.
export async function pushChanges(projectId, changes, { wait = true, log = () => {} } = {}) {
  const results = [];
  for (let i = 0; i < changes.length; i += MAX_FILES_PER_BUILD) {
    const chunk = changes.slice(i, i + MAX_FILES_PER_BUILD);
    const prevId = await latestBuildId(projectId);
    log(`Đợt ${i / MAX_FILES_PER_BUILD + 1}: gửi ${chunk.length} file…`);
    await sendBatch(projectId, chunk);
    invalidateCache(projectId);
    const more = i + MAX_FILES_PER_BUILD < changes.length;
    if (!wait && !more) { results.push({ files: chunk.map((c) => c.path), build: "đã gửi, không chờ" }); break; }
    const b = await waitForBuild(projectId, prevId);
    const r = { files: chunk.map((c) => `${c.action} ${c.path}`), build: b };
    if (!b.ok && b.log_id) r.log_tail = await buildTail(projectId, b.log_id);
    results.push(r);
    log(`Build: ${b.ok ? "xong" : "LỖI"} (log ${b.log_id ?? "?"}, ${b.seconds}s)`);
    if (!b.ok) break;
  }
  return results;
}

// ---------- Project info ----------
export async function domains(projectId) {
  const d = await api("/project-domain/site", { params: { project_id: projectId } });
  return d?.data || [];
}
export async function testDomain(projectId) {
  const list = await domains(projectId);
  return list.find((x) => x.type === "test")?.value || list[0]?.value || null;
}
export async function projectView(projectId) {
  const d = await projectApi("/site/view", { params: { id: projectId } });
  return d?.data?.project;
}

// ---------- Plugins / project settings (same endpoints the CMS uses) ----------
const form = (obj) => { const fd = new FormData(); for (const [k, v] of Object.entries(obj)) if (v !== undefined && v !== null) fd.append(k, String(v)); return fd; };

export async function projectPlugins(projectId) {
  const d = await projectApi("/project-plugin", { params: { project_id: projectId } });
  return d?.data || [];
}

// Find an installed plugin by identity ("com.newzen.announcement") or loose name ("announcement", "Announcement").
export async function findPlugin(projectId, key) {
  const k = String(key || "announcement").toLowerCase().trim();
  const list = await projectPlugins(projectId);
  return list.find((p) => p.plugin_identity?.toLowerCase() === k) ||
    list.find((p) => p.name?.toLowerCase() === k) ||
    list.find((p) => p.plugin_identity?.toLowerCase().endsWith("." + k.replace(/\s+/g, "-"))) || null;
}

// Install a plugin from the store (CMS "Add Plugin"), e.g. "com.newzen.announcement". No-op if already installed.
export async function installPlugin(projectId, identity = "com.newzen.announcement") {
  const id = identity.includes(".") ? identity : `com.newzen.${identity.toLowerCase().replace(/\s+/g, "-")}`;
  const have = await findPlugin(projectId, id);
  if (have) return { installed: false, already: true, name: have.name, version: have.version, block: have.path_component?.match(/plugin\/([^/]+)\//)?.[1] };
  await projectApi("/project-plugin/install", { method: "POST", params: { project_id: projectId }, body: form({ plugin_identity: id }) });
  const now = await findPlugin(projectId, id);
  return { installed: !!now, name: now?.name, version: now?.version, block: now?.path_component?.match(/plugin\/([^/]+)\//)?.[1] };
}

// Upgrade one installed plugin to the latest version (CMS "↑" button). Returns {before, after, upgraded}.
export async function upgradePlugin(projectId, key) {
  const p = await findPlugin(projectId, key);
  if (!p) throw new Error(`Project ${projectId} chưa cài plugin "${key}".`);
  if (!p.can_upgrade) return { name: p.name, plugin_identity: p.plugin_identity, before: p.version, after: p.version, upgraded: false };
  await projectApi("/project-plugin/upgrade", { method: "POST", params: { project_id: projectId }, body: form({ plugin_identity: p.plugin_identity }) });
  const now = await findPlugin(projectId, p.plugin_identity);
  return { name: p.name, plugin_identity: p.plugin_identity, before: p.version, after: now?.version, upgraded: now?.version !== p.version, can_upgrade_still: !!now?.can_upgrade };
}

// Set the project time zone (Project settings / Announcement "Timezone"). Keeps name, template, org, status as they are.
export async function setProjectTimeZone(projectId, timeZone) {
  const v = await projectView(projectId);
  if (!v) throw new Error(`Không đọc được project ${projectId}.`);
  await projectApi("/form/update", {
    method: "POST",
    params: { id: projectId },
    body: form({ name: v.name, template_id: v.template?.id ?? v.template_id, organization_id: v.organization?.id ?? v.organization_id, time_zone: timeZone, status: v.status }),
  });
  const after = await projectView(projectId);
  return { before: v.time_zone ?? null, after: after?.time_zone ?? null };
}
