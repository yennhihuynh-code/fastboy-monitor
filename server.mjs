#!/usr/bin/env node
// Newzensite MCP server — zero dependencies (Node 22+ for screenshot tools, 18+ for the rest).
// Speaks MCP over stdio (newline-delimited JSON-RPC 2.0).
//
// Env:
//   Token: entered on the local login page (tool `login`, saved to %APPDATA%\newzensite-mcp\token);
//          NEWZEN_TOKEN env is the fallback.
//   NEWZEN_PROJECT_ID  (optional) default project id, e.g. 9337
//   NEWZEN_API         (optional) default https://api.newzensite.com/api/v1/web_portal
//   NEWZEN_BROWSER     (optional) path to msedge.exe / chrome.exe for screenshot tools

import { readFile } from "node:fs/promises";
import { basename, extname } from "node:path";
import {
  api, projectApi, readRemote, listAllPaths, remoteTextFiles, pullProject, diffLocal, pushChanges,
  domains, testDomain, projectView, latestBuildId, waitForBuild, MAX_FILES_PER_BUILD,
  removalReport, removalBlockedMessage, blocking, popupSlides,
  projectPlugins, upgradePlugin, setProjectTimeZone, installPlugin,
} from "./lib.mjs";

// Auto-run mode (Monitor runner): these tools are refused outright.
const RUNNER = process.env.NEWZEN_RUNNER === "1";
const RUNNER_STORE = String(process.env.NEWZEN_RUNNER_STORE || "").trim();
const RUNNER_WRITES = new Set(["edit_file", "build", "stage_file", "stage_files", "unstage", "upload_media", "set_timezone", "upgrade_plugin", "install_plugin", "push_files"]);
const redactSecrets =(s) => String(s).replace(/((?:pass(?:word)?|pw|mật khẩu|mat khau|mk|otp|api[ _-]?key|token)\s*[:=]\s*)\S+/gi, "$1[đã ẩn]");
const RUNNER_BLOCK = new Set(["crm_note", "rollback", "login", "crm_login", "pull_project", "push_files", "open_monitor"]);

// What the build result says was taken away (real removals + expired popup slides dropped).
const removedSummary = (rem) => rem.length
  ? rem.map((r) => ({ path: r.path, ...(r.removed.length ? { removed: r.removed } : {}), ...(r.expired?.length ? { expired_dropped: r.expired } : {}) }))
  : "không bỏ nội dung cũ nào";

const allowRemoveProp = {
  allow_remove: {
    type: "boolean",
    description: "Chỉ đặt true SAU KHI người dùng đã đồng ý bỏ đúng những nội dung mà lần gọi trước liệt kê. Không tự đặt.",
  },
};

// Same rules for every client (Claude Code, Antigravity…): sent in initialize.instructions.
const RULES = `Quy tắc khi sửa site Newzensite:
1. Chỉ làm đúng yêu cầu (ticket / lời người dùng). Không tự xóa, thay thế hay "dọn dẹp" nội dung có sẵn (slide, ảnh, section, dịch vụ, giờ, link…) nếu yêu cầu không ghi rõ. "Thêm popup 3 hình" nghĩa là THÊM, không phải thay hình cũ.
2. POPUP (announcement, list_items): mỗi slide có 4 trạng thái theo time_start/time_end — Hết hạn (time_end đã qua), Còn hạn, Chưa đặt ngày (~), Đặt lịch (time_start sau hôm nay).
   - Slide HẾT HẠN: xóa (không cần hỏi).
   - Còn hạn / chưa đặt ngày / đặt lịch: giữ nguyên, không sửa gì.
   - Slide ticket yêu cầu: làm đúng ticket (thứ tự, ngày…), xếp LÊN ĐẦU danh sách, trước các slide cũ. Không cần hỏi thứ tự.
   - Project chưa có plugin Announcement: install_plugin luôn (không hỏi), rồi thêm block popup vào content/index.yml.
   - Trước khi sửa popup: upgrade_plugin (Announcement lên bản mới nhất) + set_timezone theo địa chỉ tiệm nếu project chưa có/sai múi giờ. Nâng xong thì đổi block sang tên mới và chuyển slide còn hạn của popup cũ sang.
   - time_end theo thứ tự: exp AE ghi trong ticket/note → ngày in trên ảnh → không có thì để trống (không thời hạn).
   - Poster quá dọc (cao hơn tỉ lệ 3:4) sẽ bị cắt trên laptop: BÁO người dùng trước để họ tự cắt lại poster; chỉ sửa CSS popup khi người dùng bảo không cắt được.
3. Ngoài quy tắc popup, chỗ nào mơ hồ (thêm hay thay, giữ hay bỏ) thì HỎI người dùng trước khi build.
   HỎI BẰNG TOOL ask_user (hiện nút chọn trên cửa sổ Fastboy Monitor), không hỏi trong chat. Chỉ hỏi khi thật sự cần; việc làm được thì làm hết luôn.
4. push_files / build / edit_file tự chặn thay đổi làm mất nội dung cũ (riêng slide popup hết hạn thì cho qua). Gặp chặn thì sửa lại để giữ nội dung, hoặc hỏi người dùng; chỉ dùng allow_remove=true khi người dùng đồng ý.
5. Báo cáo trung thực: nói rõ đã thêm gì, sửa gì, BỎ gì (dựa trên removed_content và diff thật). Không nói "không xóa gì" khi diff có dòng bị bỏ.
6. Làm xong 1 ticket thì gọi ticket_done (tóm tắt đã làm + trạng thái + reply) để vào sheet cuối ngày và hiện reply trên Monitor. reply mặc định = văn mẫu Internal note "Hi team,\nĐã update theo yêu cầu\nThanks"; trường hợp đặc biệt (cần báo AE điều gì, chưa làm được, hỏi lại) thì soạn riêng bằng tiếng Việt.
   Gửi reply lên CRM bằng crm_note CHỈ sau khi người dùng duyệt trong chat (liệt kê ticket + nội dung, chờ đồng ý). Không tự gửi.
7. rollback chỉ chạy khi người dùng xác nhận.
8. Ticket yêu cầu TẠO ACCOUNT / ADD ACCOUNT / add tiệm vào Newzen của AE / cấp quyền: KHÔNG làm, để người dùng tự làm — kể cả khi được bảo "làm hết". Bỏ qua ticket đó (không hỏi), làm các ticket khác, cuối cùng báo lại danh sách ticket account đã chừa lại. read_ticket / my_tickets đánh dấu ⛔ các ticket này.`;

// Tickets about creating / adding accounts are left to the user (team rule).
const ACCOUNT_RE = /(tạo|tao|create|mở|mo|lập|cấp|cap)\s*(giúp\s*)?(lại\s*)?(tài khoản|tai khoan|account|acc\b|acount|user|login)|\badd\b.{0,40}(account|acount|tài khoản|newzen|\buser\b)|(account|tài khoản)\s*newzen|\binvite\b.{0,30}(user|account)|cấp quyền|phân quyền|reset\s*(mật khẩu|password)/i;
const isAccountTicket = (...texts) => ACCOUNT_RE.test(texts.filter(Boolean).join("\n"));
const ACCOUNT_NOTE = "⛔ TICKET TẠO / ADD ACCOUNT — KHÔNG LÀM. Để người dùng tự làm (kể cả khi được bảo làm hết). Bỏ qua, làm ticket khác, cuối cùng báo lại ticket này đã chừa lại.";
import { screenshots, contrastCheck, popupCheck } from "./browser.mjs";
import { login, checkToken, tokenSource } from "./auth.mjs";
import { setClient, callStart, callEnd, note, logEvent, MCP_VERSION } from "./activity.mjs";
import { ensureMonitor, ensureQuestionVisible } from "./monitor.mjs";
import { askUser } from "./questions.mjs";
import { compressToFile } from "./popup-auto.mjs";
import { recordTicket, ticketsOn, exportDay, localDay, ticketsTsv, setTicketFlags, workedTicketIds } from "./tickets.mjs";

// Ticket read in this session, per Newzensite project id -> fields for the daily ticket sheet.
const ticketByProject = new Map();
const ticketInfo = new Map(); // ticket id -> same fields

// Start Date is NOT the CRM creation date: tickets.mjs sets it to the day the ticket is first worked.
function ticketFields(t, desc, store) {
  return {
    ticket_id: String(t.id),
    store_id: t.company?.whmcsId != null ? String(t.company.whmcsId) : (String(t.subject || "").match(/(\d{3,})/) || [])[1],
    link: `${CRM_WEB}/tickets/detail/${t.id}`,
    subject: t.subject,
    store,
    sender: t.creator?.name,
    content: desc.length > 1500 ? desc.slice(0, 1500) + "…" : desc,
  };
}

// Assignment history of a ticket as [{ at: ISO UTC, toMe, awayFromMe }] so tickets.mjs can tell a new
// round (we assigned it back to the AE, then it was assigned to us again). undefined if CRM is unreachable.
async function crmTimeline(id) {
  try {
    const me = crmMe()?.name;
    if (!me) return undefined;
    return (await ticketAssignHistory(Number(id))).map((e) => ({ at: e.at, toMe: e.to === me, awayFromMe: e.from === me && e.to !== me }));
  } catch { return undefined; }
}

// After a successful build on a project whose ticket was read here, log it for the daily sheet.
async function afterBuild(projectId, results, what) {
  const info = ticketByProject.get(String(projectId));
  if (!info) return;
  const ok = (results || []).filter((r) => r.build?.ok);
  if (!ok.length) return;
  const timeline = await crmTimeline(info.ticket_id);
  recordTicket({
    ...info, project_id: String(projectId), timeline,
    builds: ok.map((r) => String(r.build.log_id)),
    files: ok.flatMap((r) => r.files).map((f) => f.replace(/^edit |^create |^delete /, "")),
    work_done: what || undefined, // changed files go to `files`, the summary comes from ticket_done
  });
}

// Guard blocked a change: shown in the Monitor as "chờ duyệt" until the next build of that project.
function logBlocked(projectId, rem) {
  const items = rem.flatMap((r) => (r.removed || []).map((x) => `${r.path}: ${x}`)).slice(0, 20);
  logEvent({ type: "blocked", project_id: String(projectId), items, ticket_id: ticketByProject.get(String(projectId))?.ticket_id });
}
import { crmLogin, crmStatus, crmMe, crmMyId, listViews, listTickets, getTicket, ticketIdFrom, htmlToText, attachmentList, CRM_WEB, createConversation, NOTE_TEMPLATE, ticketAssignHistory } from "./crm.mjs";

// Orgs searched when matching a CRM ticket's store number to a project (74 = fastboy, 103 = fastboy-test).
const DEFAULT_ORG = process.env.NEWZEN_ORG_IDS || "74,103";

// Image block for a URL (png/jpeg/gif/webp under 4.5MB), else null.
async function imageBlock(url) {
  try {
    const r = await fetch(url);
    if (!r.ok) return null;
    const type = (r.headers.get("content-type") || "").split(";")[0] || MIME[extname(new URL(url).pathname).toLowerCase()] || "";
    if (!/^image\/(png|jpeg|gif|webp)$/.test(type)) return null;
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length > 4.5 * 1024 * 1024) return null;
    return { type: "image", data: buf.toString("base64"), mimeType: type };
  } catch { return null; }
}

const fmtTime = (s) => (s ? String(s).replace("T", " ").replace(/:\d\d(\.\d+)?(\+0000|Z)?$/, "") : "-");

const MIME = {
  ".webp": "image/webp", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif",
  ".svg": "image/svg+xml", ".avif": "image/avif", ".ico": "image/x-icon", ".mp4": "video/mp4", ".webm": "video/webm",
  ".pdf": "application/pdf",
};
const DEFAULT_PROJECT = process.env.NEWZEN_PROJECT_ID || "";
const MAX_OUT = 60000;

// Pending changes, per project: Map<projectId, Map<path, {action, content}>>
const staged = new Map();

function pid(args) {
  const p = args?.project_id ?? DEFAULT_PROJECT;
  if (!p) throw new Error("Thiếu project_id (truyền vào tool hoặc set NEWZEN_PROJECT_ID).");
  return String(p);
}

function out(v) {
  let s = typeof v === "string" ? v : JSON.stringify(v, null, 2);
  if (s.length > MAX_OUT) s = s.slice(0, MAX_OUT) + `\n…[cắt bớt, tổng ${s.length} ký tự]`;
  return s;
}

// "/about" or "about" -> https://<test domain>/about ; full URLs pass through.
async function resolveUrl(a) {
  const u = a.url || a.path || "/";
  if (/^https?:\/\//i.test(u)) return u;
  const host = await testDomain(pid(a));
  if (!host) throw new Error("Project chưa có domain, truyền url đầy đủ.");
  return `https://${host}${u.startsWith("/") ? u : "/" + u}`;
}

const who = (u) => [u?.user_profile?.firstname, u?.user_profile?.lastname].filter(Boolean).join(" ") || u?.username || "-";

function summarizeActivity(x) {
  const base = `#${x.id}  ${x.created_at}  ${who(x.user)}`;
  if (Array.isArray(x.data)) {
    const files = x.data.map((f) => `${f.action} ${f.path}`).join(", ");
    return `${base}  [file] ${files}${x.deployment_uuid ? `\n      deployment_uuid=${x.deployment_uuid}` : ""}`;
  }
  const d = x.data || {};
  const items = (d.items || []).map((i) => i.name).filter(Boolean).join(", ");
  return `${base}  [${d.feature || x.type}] ${d.action || ""}${items ? " · " + items : ""}`;
}

// ---------- Tools ----------
const projectIdProp = { project_id: { type: ["string", "number"], description: "Project id (mặc định NEWZEN_PROJECT_ID)" } };
const urlProps = {
  url: { type: "string", description: "URL đầy đủ, hoặc đường dẫn như '/about' (tự ghép với domain demo của project)" },
  widths: { type: "array", items: { type: "number" }, description: "Các khổ màn hình, mặc định [375, 820, 1366]" },
};

const tools = {
  // ----- auth -----
  login: {
    description:
      "Mở trang nhập token Newzensite trên trình duyệt của người dùng (ô nhập chạy trên máy, token KHÔNG đi qua chat) và chờ tới khi lưu xong (tối đa 5 phút). " +
      "Dùng khi token hết hạn. Các tool khác cũng tự mở trang này khi gặp lỗi 401. Không bao giờ hỏi token trong chat.",
    inputSchema: { type: "object", properties: {} },
    run: async () => {
      const r = await login();
      return r.message;
    },
  },

  open_monitor: {
    description: "Mở cửa sổ Fastboy Monitor (theo dõi mọi thao tác của Claude/Antigravity qua MCP này, và trả lời câu hỏi của agent). Thường đã tự mở khi MCP khởi động.",
    inputSchema: { type: "object", properties: {} },
    run: async () => `Đã mở cửa sổ theo dõi (${await ensureMonitor({ open: "force" })}).`,
  },

  ask_user: {
    description:
      "Hỏi người dùng 1 câu và CHỜ trả lời. Câu hỏi hiện trên cửa sổ Fastboy Monitor kèm nút chọn (và thông báo Windows), người dùng bấm là xong — không cần nhìn chat. " +
      "Dùng khi thật sự cần người dùng quyết (thêm hay thay, xác nhận bỏ nội dung, thông tin ticket thiếu…). Việc làm được theo quy tắc thì cứ làm, đừng hỏi. " +
      "options = các lựa chọn ngắn gọn (2–6), đặt lựa chọn nên chọn lên đầu. Trả về câu trả lời của người dùng.",
    inputSchema: {
      type: "object",
      properties: {
        question: { type: "string", description: "Câu hỏi ngắn, tự đủ ý (người dùng có thể không xem chat): nêu tiệm/ticket và điều cần quyết" },
        options: { type: "array", items: { type: "string" }, description: "Các nút chọn, vd ['Giữ cả 4 hình', 'Chỉ 3 hình mới']" },
        allow_text: { type: "boolean", description: "Cho gõ câu trả lời khác (mặc định true)" },
        context: { type: "string", description: "Chi tiết thêm hiện dưới câu hỏi (tuỳ chọn), vd danh sách slide hiện có" },
        project_id: { type: ["string", "number"] },
        timeout_minutes: { type: "number", description: "Chờ tối đa bao lâu (mặc định 15, tối đa 60)" },
      },
      required: ["question"],
    },
    run: async (a, ctx) => {
      await ensureMonitor({ open: true });
      const r = await askUser({
        question: a.question, options: a.options || [], allowText: a.allow_text, context: a.context, projectId: a.project_id,
        timeoutMs: Math.min(Math.max(Number(a.timeout_minutes) || 15, 1), 60) * 60000,
        onTick: (s) => ctx?.progress?.(s, `Đang chờ người dùng trả lời (${s}s)…`),
        onCreated: (id) => ensureQuestionVisible(id),
      });
      if (r.status === "answered") return `Người dùng trả lời: ${r.answer}`;
      if (r.status === "timeout") return "Người dùng chưa trả lời trong thời gian chờ. Đừng tự quyết phần cần hỏi: làm các phần khác (nếu có) rồi hỏi lại, hoặc báo người dùng.";
      return "Câu hỏi đã bị huỷ.";
    },
  },

  token_status: {
    description: "Kiểm tra token hiện tại còn dùng được không và đang lấy từ đâu (không in token).",
    inputSchema: { type: "object", properties: {} },
    run: async () => out({ ...(await checkToken()), ...tokenSource() }),
  },

  // ----- CRM (read-only) -----
  crm_login: {
    description:
      "Mở trang kết nối Fastboy CRM (crm.fastboy.dev) trên máy người dùng: dán dòng cookie từ DevTools, MCP tự làm mới phiên sau đó. " +
      "Các tool CRM cũng tự mở trang này khi phiên hết hạn. Không bao giờ hỏi cookie/token trong chat.",
    inputSchema: { type: "object", properties: {} },
    run: async () => (await crmLogin()).message,
  },

  crm_note: {
    description:
      "GỬI 1 trả lời lên ticket Fastboy CRM (mặc định Internal note, như nút 'Send note'). " +
      "CHỈ gọi sau khi người dùng đã duyệt trong chat đúng ticket + nội dung này (duyệt từng cái hoặc duyệt cả danh sách đã liệt kê). " +
      `text mặc định = văn mẫu "${NOTE_TEMPLATE.replace(/\n/g, " / ")}" (dùng cho ~90% ticket); trường hợp đặc biệt thì soạn riêng (tiếng Việt, xuống dòng bằng \\n). ` +
      "public=true để gửi Public reply (chỉ khi người dùng yêu cầu). Tự bỏ qua nếu note mới nhất đã trùng nội dung.",
    inputSchema: {
      type: "object",
      properties: {
        ticket: { type: ["string", "number"], description: "Id hoặc link ticket" },
        text: { type: "string", description: "Nội dung; bỏ trống = văn mẫu" },
        public: { type: "boolean", description: "Public reply thay vì Internal note (mặc định false)" },
      },
      required: ["ticket"],
    },
    run: async (a) => {
      const id = ticketIdFrom(a.ticket);
      const text = a.text?.trim() ? a.text : NOTE_TEMPLATE;
      const r = await createConversation(id, text, { isPrivate: !a.public });
      if (r.duplicate) return `Bỏ qua ticket ${id} (${r.subject}): note mới nhất đã đúng nội dung này.`;
      try { const w = workedTicketIds().get(String(id)); if (w) setTicketFlags(w.day, String(id), { replied: true }); } catch {}
      return `Đã gửi ${a.public ? "Public reply" : "Internal note"} lên ticket ${id} (${r.subject}):\n${text}\n${CRM_WEB}/tickets/detail/${id}`;
    },
  },

  crm_status: {
    description: "Phiên CRM hiện tại: đã lưu chưa, của ai, hạn token, có tự làm mới được không (không in token).",
    inputSchema: { type: "object", properties: {} },
    run: async () => out(crmStatus()),
  },

  my_tickets: {
    description:
      "Danh sách ticket trên Fastboy CRM theo view (mặc định 'Your unsolved tasks/ticket' = task đang giao cho mình). " +
      "Hàng đợi của team là view 'technical' (người dùng nhận ticket từ đây): khi kiểm tra ticket mới thì xem cả 'technical'. " +
      "view = slug hoặc tên view, vd 'technical', 'Website (New + SP)'. list_views=true để xem các view và số ticket. Chỉ đọc.",
    inputSchema: {
      type: "object",
      properties: {
        view: { type: "string" },
        page: { type: "number" },
        limit: { type: "number", description: "Mặc định 30" },
        status: { type: "string", description: "Lọc theo trạng thái, vd 'new', 'open', 'pending'" },
        list_views: { type: "boolean" },
      },
    },
    run: async (a) => {
      if (a.list_views) {
        const v = await listViews();
        return `name\tslug\ttickets\n${v.map((x) => `${x.name}\t${x.slug}\t${x.totalTicket}`).join("\n")}`;
      }
      const r = await listTickets({ view: a.view, page: a.page || 1, limit: a.limit || 30 });
      const me = await crmMyId();
      const items = a.status ? r.items.filter((x) => x.status === a.status.toLowerCase()) : r.items;
      // Flag account tickets (left to the user) from subject + description.
      const acct = new Set();
      await Promise.all(items.map(async (x) => {
        try {
          if (isAccountTicket(x.subject)) return acct.add(x.id);
          const { ticket: t } = await getTicket(Number(x.id), { conversations: 0 });
          if (isAccountTicket(t.subject, htmlToText(t.description))) acct.add(x.id);
        } catch {}
      }));
      const rows = items.map((x) =>
        [x.id, x.status, x.priority, (acct.has(x.id) ? "⛔ACCOUNT (để người dùng làm) " : "") + x.subject, x.company ? `${x.company.name} #${x.company.whmcs_id}` : "-", x.contact || "-",
          `hạn ${fmtTime(x.dueDate)}`, `cập nhật ${fmtTime(x.lastUpdatedComment || x.updatedAt)}`, x.assignee === me ? "của bạn" : x.assignee ? "người khác" : "chưa giao"].join("\t"));
      return `${r.view}: ${r.total} ticket${a.status ? ` (lọc ${a.status}: ${items.length})` : ""}\n` +
        `id\tstatus\tpriority\tsubject\ttiệm #số\tcontact\thạn\tcập nhật\tgiao\n${rows.join("\n")}` +
        `\nLink: ${CRM_WEB}/tickets/detail/<id>. Đọc chi tiết bằng read_ticket.` +
        (acct.size ? `\n⛔ ${acct.size} ticket tạo/add account (${[...acct].join(", ")}): KHÔNG làm, để người dùng tự làm.` : "");
    },
  },

  read_ticket: {
    description:
      "Đọc 1 ticket Fastboy CRM: nội dung yêu cầu (đã chuyển sang chữ), file đính kèm, các trao đổi (kể cả note nội bộ), " +
      "và project Newzensite khớp (theo số tiệm / link demo). Mặc định trả luôn ảnh đính kèm (logo, bảng giá…) để xem trực tiếp. " +
      "Chỉ đọc, không reply. ticket = id (vd 1605834) hoặc link crm.fastboy.dev/tickets/detail/….",
    inputSchema: {
      type: "object",
      properties: {
        ticket: { type: ["string", "number"] },
        images: { type: "boolean", description: "Trả ảnh đính kèm (mặc định true)" },
        max_images: { type: "number", description: "Tối đa bao nhiêu ảnh (mặc định 8)" },
        conversations: { type: "number", description: "Số trao đổi gần nhất (mặc định 20, 0 = bỏ)" },
        organization_id: { type: ["string", "number"], description: `Org Newzensite để dò project, nhiều org cách nhau dấu phẩy (mặc định ${DEFAULT_ORG})` },
      },
      required: ["ticket"],
    },
    run: async (a) => {
      const id = ticketIdFrom(a.ticket);
      const { ticket: t, conversations, conversations_total } = await getTicket(id, { conversations: a.conversations ?? 20 });
      const desc = htmlToText(t.description);
      const atts = attachmentList(t.attachments);
      const convs = conversations.map((c) => ({
        at: fmtTime(c.createdAt),
        from: c.user?.name || c.incomingName || "-",
        kind: c.isPrivate ? "note nội bộ" : c.isIncoming ? "khách gửi" : "trả lời khách",
        text: htmlToText(c.body),
        attachments: attachmentList(c.attachments),
      }));

      // Newzensite project: demo links like 21796-13977.newzensite.online, else store number (company.whmcsId).
      const projects = new Map();
      const allText = [desc, ...convs.map((c) => c.text)].join("\n");
      for (const m of allText.matchAll(/(\d+)-(\d+)\.newzensite\.online/g)) projects.set(m[2], `project ${m[2]} (link demo https://${m[0]})`);
      const store = t.company?.whmcsId || (t.subject.match(/ID\s*#?\s*(\d+)/i) || [])[1];
      if (store) {
        await Promise.all(String(a.organization_id || DEFAULT_ORG).split(/[,\s]+/).filter(Boolean).map(async (org) => {
          try {
            const d = await projectApi("/site", { params: { organization_id: org, name: store } });
            for (const x of d?.data?.items || []) if (!projects.has(String(x.id))) projects.set(String(x.id), `project ${x.id} (org ${org}, ${x.code}, ${x.template_name}${x.domain_stable ? ", " + x.domain_stable : ""})`);
          } catch {}
        }));
      }

      const fields = ticketFields(t, desc, t.company ? `${t.company.name} #${t.company.whmcsId}` : undefined);
      ticketInfo.set(String(t.id), fields);
      for (const pidKey of projects.keys()) ticketByProject.set(pidKey, fields);

      const me = await crmMyId();
      const head = {
        link: `${CRM_WEB}/tickets/detail/${t.id}`,
        subject: t.subject,
        sender: t.creator?.name,
        status: t.status, priority: t.priority, type: t.type,
        store: t.company ? `${t.company.name} #${t.company.whmcsId}` : undefined,
        contact: [t.contactName, t.contactPhone, t.contactEmail].filter(Boolean).join(" · ") || undefined,
        contact_note: t.contactNote || undefined,
        assignee: t.assignee?.id ? (t.assignee.id === me ? "bạn" : "người khác") : "chưa giao",
        tags: t.tags?.length ? t.tags : undefined,
        macro: t.ticketMacro?.name,
        parent: t.parent ? `${t.parent.id} ${t.parent.subject}` : undefined,
        sub_tasks: t.totalSubTasks || undefined,
        created: fmtTime(t.createdAt), updated: fmtTime(t.updatedAt), due: fmtTime(t.dueDate),
        newzensite: projects.size ? [...projects.values()] : `chưa thấy project nào khớp số tiệm ${store || "?"}`,
      };
      const account = isAccountTicket(t.subject, desc);
      let text = (account ? ACCOUNT_NOTE + "\n\n" : "") + `${out(head)}\n\n=== Nội dung ===\n${desc || "(trống)"}`;
      if (atts.length) text += `\n\n=== Đính kèm ===\n${atts.map((x) => `${x.name}\t${x.type || ""}\t${x.url}`).join("\n")}`;
      if (convs.length) {
        text += `\n\n=== Trao đổi (${convs.length}/${conversations_total}, cũ → mới) ===\n` + convs.map((c) =>
          `--- ${c.at} · ${c.from} · ${c.kind}\n${c.text || "(trống)"}${c.attachments.length ? "\n[đính kèm] " + c.attachments.map((x) => `${x.name} ${x.url}`).join(" | ") : ""}`).join("\n");
      }

      text += "\n\n=== Nhắc khi làm ticket ===\nChỉ thêm/sửa đúng điều ticket ghi; giữ nguyên nội dung cũ (slide, ảnh, section…) trừ khi ticket ghi rõ là xóa/thay. " +
        "Popup: xóa slide HẾT HẠN; slide còn hạn / chưa đặt ngày / đặt lịch giữ nguyên; slide của ticket làm đúng ticket và xếp lên đầu (không cần hỏi thứ tự). " +
        "Ticket tạo/add account: không làm, để người dùng làm. Chỗ khác mơ hồ thì hỏi người dùng trước khi build. Báo cáo đúng theo diff.";
      const blocks = [{ type: "text", text: out(text) }];
      if (a.images !== false) {
        const inline = [...allText.matchAll(/\[ảnh: (\S+)\]/g)].map((m) => ({ name: "ảnh trong nội dung", url: m[1] }));
        const seen = new Set();
        const imgs = [...atts, ...convs.flatMap((c) => c.attachments), ...inline]
          .filter((x) => /^image\//.test(x.type || "") || /\.(png|jpe?g|gif|webp)(\?|$)/i.test(x.url))
          .filter((x) => !seen.has(x.url) && seen.add(x.url));
        const max = a.max_images ?? 8;
        const got = await Promise.all(imgs.slice(0, max).map((x) => imageBlock(x.url)));
        got.forEach((b, i) => { if (b) blocks.push({ type: "text", text: `Ảnh: ${imgs[i].name}` }, b); });
        if (imgs.length > max) blocks.push({ type: "text", text: `…còn ${imgs.length - max} ảnh, xem bằng preview_media hoặc tăng max_images.` });
      }
      return blocks;
    },
  },

  ticket_done: {
    description:
      "Ghi ticket vào sổ 'ticket đã làm' trong ngày (xuất ra sheet cuối ngày: link, người gửi, id, nội dung, đã làm). " +
      "Gọi khi làm xong 1 ticket (kể cả ticket không cần build), work_done = tóm tắt ngắn đã làm gì. Build thành công cũng tự ghi, gọi thêm để bổ sung tóm tắt / trạng thái. " +
      "LUÔN kèm reply = nội dung Internal note (mặc định văn mẫu 'Hi team,\\nĐã update theo yêu cầu\\nThanks'); gửi bằng crm_note sau khi người dùng duyệt.",
    inputSchema: {
      type: "object",
      properties: {
        ticket: { type: ["string", "number"], description: "Id hoặc link ticket" },
        work_done: { type: "string", description: "Chi tiết đã làm, vd 'Thêm 3 slide popup Thanksgiving/Christmas/Lucky Draw lên đầu, xóa 1 slide hết hạn'" },
        note: { type: "string", description: "Cột Note trong sheet: vài chữ kiểu 'popup', 'update service', 'business hour, logo', 'Design Website'. Ticket sửa service (tên, giá, ảnh, thêm/sửa/xóa dịch vụ hay category) → ghi đúng 'update service'." },
        status: { type: "string", description: "Một trong: 'xong' (mặc định), 'chờ AE' (đã làm, AE còn gửi thêm — vẫn ghi Done Date, vd design), 'chờ duyệt' (chờ người dùng đồng ý), 'Tự làm tay', 'đang làm'. 3 loại sau để trống Done Date." },
        reply: { type: "string", description: "Nội dung Internal note sẽ gửi CRM. Mặc định văn mẫu 'Hi team,\\nĐã update theo yêu cầu\\nThanks'; trường hợp đặc biệt soạn riêng (tiếng Việt)." },
        project_id: { type: ["string", "number"] },
        new_round: { type: "boolean", description: "Ép ghi thành lượt mới (1 dòng mới trên sheet). Thường không cần: tự nhận lượt mới theo lịch sử assign trên CRM (mình assign trả AE, rồi AE assign lại cho mình)." },
      },
      required: ["ticket", "work_done"],
    },
    run: async (a) => {
      const id = String(ticketIdFrom(a.ticket));
      let info = ticketInfo.get(id);
      if (!info) {
        const { ticket: t } = await getTicket(Number(id), { conversations: 0 });
        info = ticketFields(t, htmlToText(t.description), t.company ? `${t.company.name} #${t.company.whmcsId}` : undefined);
        ticketInfo.set(id, info);
      }
      const timeline = await crmTimeline(id);
      const r = recordTicket({ ...info, project_id: a.project_id != null ? String(a.project_id) : undefined, work_done: a.work_done, note: a.note, status: a.status || "xong", reply: a.reply, timeline, new_round: a.new_round === true });
      const roundTxt = (Number(r.round) || 1) > 1 ? ` (lượt ${r.round})` : "";
      return `Đã ghi ticket ${r.ticket_id}${roundTxt} (${r.subject}) vào sổ ngày ${r.day}. Hôm nay có ${ticketsOn(r.day).length} dòng.`;
    },
  },

  tickets_today: {
    description: "Xem các ticket đã làm trong ngày (mặc định hôm nay). export=true để xuất file sheet CSV (mở bằng Excel / Google Sheets) vào Documents\\Newzensite tickets.",
    inputSchema: { type: "object", properties: { day: { type: "string", description: "YYYY-MM-DD, mặc định hôm nay" }, export: { type: "boolean" } } },
    run: async (a) => {
      const day = a.day || localDay();
      const rows = ticketsOn(day);
      let s = rows.length
        ? `${rows.length} ticket ngày ${day}:\n` + rows.map((r) => `${r.first_time}  ${r.ticket_id}  ${r.subject || ""}  · ${r.store || ""}  · gửi: ${r.sender || "-"}  · ${r.status || ""}\n    ${(r.work_done || []).join(" | ")}`).join("\n") +
          `\n\nDòng để dán vào sheet (ID | Link | Start | Done | AE | Note):\n${ticketsTsv(rows)}`
        : `Chưa có ticket nào ngày ${day}.`;
      if (a.export) { const e = exportDay(day); s += `\n\nĐã xuất ${e.count} dòng: ${e.file}`; }
      return s;
    },
  },

  // ----- project -----
  project_info: {
    description: "Thông tin 1 project: tên, template, org, domain demo + domain thật, build gần nhất, người sửa gần nhất, plugin đang bật. Gọi đầu tiên khi nhận task mới.",
    inputSchema: { type: "object", properties: { ...projectIdProp } },
    run: async (a) => {
      const p = pid(a);
      const [proj, dom, logs, acts, plugins] = await Promise.all([
        projectView(p),
        domains(p).catch(() => []),
        projectApi("/project-log/list", { params: { project_id: p } }).catch(() => null),
        projectApi("/project-activity", { params: { project_id: p } }).catch(() => null),
        projectApi("/project-plugin", { params: { project_id: p } }).catch(() => null),
      ]);
      const last = logs?.data?.items?.[0];
      return out({
        id: proj?.id,
        name: proj?.name,
        code: proj?.code,
        template: proj?.template?.name || proj?.template_name,
        organization: proj?.organization ? `${proj.organization.name} (id ${proj.organization.id})` : undefined,
        dashboard: proj?.organization ? `https://apps.newzensite.com/organization-${proj.organization.id}/projects/${proj.id}/dashboard` : undefined,
        domains: dom.map((d) => `${d.type === "test" ? "demo" : d.type}: https://${d.value}`),
        primary_domain: proj?.domain_stable,
        time_zone: proj?.time_zone,
        is_processing: proj?.is_processing,
        last_build: last ? { id: last.id, status: Number(last.status) === 1 ? "ok" : Number(last.status) === 0 ? "đang chạy" : `lỗi (${last.status})`, at: last.created_at, by: last.created_by?.username } : null,
        recent_activity: (acts?.data?.items || []).slice(0, 5).map(summarizeActivity),
        plugins: (plugins?.data || []).filter((x) => x.status === 1).map((x) => `${x.name} ${x.version}${x.can_upgrade ? " (có bản mới → upgrade_plugin)" : ""}`),
      });
    },
  },

  upgrade_plugin: {
    description:
      "Nâng 1 plugin đã cài lên bản MỚI NHẤT (giống nút ↑ trong CMS → Plugins). plugin = tên hoặc identity, mặc định 'announcement'. " +
      "Popup: luôn gọi trước khi sửa popup. Sau khi nâng Announcement, block trong content/index.yml phải đổi sang tên block mới (vd announcement-1038, xem path_component) " +
      "và chuyển các slide CÒN HẠN của popup cũ sang list_items mới; slide hết hạn bỏ. Không cần build riêng cho bước nâng plugin.",
    inputSchema: { type: "object", properties: { ...projectIdProp, plugin: { type: "string" } } },
    run: async (a) => {
      const p = pid(a);
      const r = await upgradePlugin(p, a.plugin || "announcement");
      const now = (await projectPlugins(p)).find((x) => x.plugin_identity === r.plugin_identity);
      return out({ ...r, block: now?.path_component?.match(/plugin\/([^/]+)\//)?.[1], note: r.upgraded ? "Đã nâng lên bản mới nhất." : "Đang là bản mới nhất, không cần nâng." });
    },
  },

  install_plugin: {
    description:
      "Cài 1 plugin từ store vào project (giống CMS → Plugins → Add Plugin), mặc định Announcement (popup). " +
      "Popup mà project chưa có plugin Announcement thì CÀI LUÔN, không cần hỏi. Sau khi cài phải tự thêm block (vd '- _block_name: announcement-1038' với popup_setting.slide_direction, list_items) vào content/index.yml.",
    inputSchema: { type: "object", properties: { ...projectIdProp, plugin: { type: "string", description: "identity, vd 'com.newzen.announcement' (mặc định)" } } },
    run: async (a) => out(await installPlugin(pid(a), a.plugin || "com.newzen.announcement")),
  },

  set_timezone: {
    description:
      "Đặt múi giờ (time zone) của project theo địa chỉ tiệm, vd 'America/New_York' (ET), 'America/Chicago' (CT), 'America/Denver' (MT), 'America/Phoenix' (Arizona, không DST), " +
      "'America/Los_Angeles' (PT), 'Pacific/Honolulu', 'America/Anchorage'. Popup tính time_start/time_end theo múi giờ này. Gọi khi project chưa có hoặc sai múi giờ so với địa chỉ.",
    inputSchema: { type: "object", properties: { ...projectIdProp, time_zone: { type: "string" } }, required: ["time_zone"] },
    run: async (a) => {
      const tz = String(a.time_zone).trim();
      try { new Intl.DateTimeFormat("en-US", { timeZone: tz }); } catch { throw new Error(`Múi giờ không hợp lệ: ${tz} (dùng tên IANA, vd America/Chicago).`); }
      return out(await setProjectTimeZone(pid(a), tz));
    },
  },

  find_projects: {
    description:
      "Tìm project trong 1 organization (vd org 74 = fastboy, 103…). keyword = số tiệm (vd '21566'), project id, hoặc 1 phần domain/template (vd 'blossom'). " +
      "Số thì tra thẳng; chữ thì quét toàn bộ danh sách (lần đầu ~10-20s, cache 10 phút).",
    inputSchema: { type: "object", properties: { organization_id: { type: ["string", "number"] }, keyword: { type: "string" } }, required: ["organization_id", "keyword"] },
    run: async (a) => {
      const k = String(a.keyword).trim().toLowerCase();
      const row = (x) => `${x.id}\t${x.code}\t${x.domain_stable || "-"}\t${x.template_name}\tbuild ${x.build_lasted_at}`;
      let items = [];
      if (/^\d+$/.test(k)) {
        // The list endpoint only filters on exact name (store number) or id.
        for (const f of ["name", "id"]) {
          const d = await projectApi("/site", { params: { organization_id: a.organization_id, [f]: k } });
          items.push(...(d?.data?.items || []));
        }
        items = [...new Map(items.map((x) => [x.id, x])).values()];
      } else {
        items = (await allProjects(a.organization_id)).filter((x) => [x.id, x.name, x.code, x.domain_stable, x.template_name].join(" ").toLowerCase().includes(k));
      }
      return items.length ? `id\tcode\tdomain\ttemplate\n${items.slice(0, 50).map(row).join("\n")}${items.length > 50 ? `\n…và ${items.length - 50} project khác` : ""}` : "Không thấy project nào khớp.";
    },
  },

  // ----- files -----
  list_files: {
    description: "Liệt kê file/thư mục. Không truyền folder_id = thư mục gốc. flat=true trả danh sách đường dẫn toàn bộ project.",
    inputSchema: { type: "object", properties: { ...projectIdProp, folder_id: { type: ["string", "number"] }, flat: { type: "boolean" } } },
    run: async (a) => {
      if (a.flat) return out((await listAllPaths(pid(a))).join("\n"));
      return out(await projectApi("/project-path", { params: { project_id: pid(a), id: a.folder_id } }));
    },
  },

  read_file: {
    description: "Đọc nội dung 1 file theo đường dẫn từ gốc project, vd 'content/index.yml'. Nếu file đang được stage thì trả bản đã stage.",
    inputSchema: { type: "object", properties: { ...projectIdProp, path: { type: "string" } }, required: ["path"] },
    run: async (a) => {
      const p = pid(a);
      const s = staged.get(p)?.get(a.path);
      if (s && s.action !== "delete") return `[STAGED — chưa build]\n${s.content}`;
      const c = await readRemote(p, a.path);
      if (c === null) throw new Error(`Không thấy file ${a.path}`);
      return out(c);
    },
  },

  search_files: {
    description: "Tìm chuỗi/regex trong toàn bộ source trên server (như grep), khỏi phải pull về. Lần đầu tải hết file (~10-30s), sau đó cache 5 phút.",
    inputSchema: {
      type: "object",
      properties: {
        ...projectIdProp,
        pattern: { type: "string", description: "Chuỗi hoặc regex (JS), vd 'text-white|#f7ede2'" },
        path_filter: { type: "string", description: "Regex lọc đường dẫn, vd '^content/' hoặc '\\.vue$'" },
        ignore_case: { type: "boolean" },
        context: { type: "number", description: "Số dòng ngữ cảnh mỗi bên (mặc định 0)" },
        max_results: { type: "number", description: "Mặc định 200" },
        refresh: { type: "boolean", description: "Bỏ cache, tải lại" },
      },
      required: ["pattern"],
    },
    run: async (a) => {
      const files = await remoteTextFiles(pid(a), { refresh: a.refresh });
      const re = new RegExp(a.pattern, a.ignore_case ? "i" : "");
      const pf = a.path_filter ? new RegExp(a.path_filter) : null;
      const ctx = a.context || 0, max = a.max_results || 200;
      const hits = [];
      for (const [path, body] of [...files].sort(([x], [y]) => x.localeCompare(y))) {
        if (pf && !pf.test(path)) continue;
        const lines = body.split(/\r?\n/);
        for (let i = 0; i < lines.length && hits.length < max; i++) {
          if (!re.test(lines[i])) continue;
          if (ctx) {
            const from = Math.max(0, i - ctx), to = Math.min(lines.length - 1, i + ctx);
            // "  12| text" — the line number column keeps the file's own indentation intact after "|".
            hits.push(`${path}:${i + 1}\n` + lines.slice(from, to + 1).map((l, j) => `${from + j + 1 === i + 1 ? ">" : " "}${String(from + j + 1).padStart(5)}|${l.slice(0, 300)}`).join("\n"));
          } else hits.push(`${path}:${i + 1}: ${lines[i].trim().slice(0, 300)}`);
        }
      }
      return hits.length ? out(`${hits.length} kết quả (${files.size} file):\n` + hits.join(ctx ? "\n--\n" : "\n")) : `Không thấy '${a.pattern}' trong ${files.size} file.`;
    },
  },

  pull_project: {
    description: "Tải toàn bộ source dạng text (vue, yml, json, scss…) của project về 1 thư mục trên máy để sửa bằng Read/Edit/Grep. Đi cặp với push_files.",
    inputSchema: {
      type: "object",
      properties: { ...projectIdProp, local_dir: { type: "string", description: "Thư mục đích, vd C:\\...\\scratchpad\\p1234" }, path_filter: { type: "string", description: "Regex: chỉ tải file khớp, vd '^(content|data)/'" } },
      required: ["local_dir"],
    },
    run: async (a) => {
      const r = await pullProject(pid(a), a.local_dir, { only: a.path_filter ? new RegExp(a.path_filter) : undefined });
      return `Đã tải ${r.ok}/${r.total} file vào ${a.local_dir}` + (r.failed.length ? `\nLỗi: ${r.failed.join(", ")}` : "");
    },
  },

  push_files: {
    description:
      `So sánh thư mục trên máy với server, gửi các file khác nhau và build (tự chia đợt ${MAX_FILES_PER_BUILD} file, chờ từng build xong, báo lỗi kèm log). ` +
      "Không truyền files = quét hết (bỏ qua package.json/lockfile). dry_run=true chỉ liệt kê. Site build lại thật. " +
      "Thay đổi làm mất nội dung cũ (ảnh/link/slide/mục danh sách/file) sẽ bị chặn cho tới khi người dùng đồng ý (allow_remove).",
    inputSchema: {
      type: "object",
      properties: {
        ...projectIdProp,
        local_dir: { type: "string" },
        files: { type: "array", items: { type: "string" }, description: "Đường dẫn tương đối, vd ['content/index.yml','components/main/MainFooter.vue']" },
        dry_run: { type: "boolean" },
        wait: { type: "boolean", description: "Chờ build xong (mặc định true)" },
        ...allowRemoveProp,
      },
      required: ["local_dir"],
    },
    run: async (a) => {
      const p = pid(a);
      const changed = await diffLocal(p, a.local_dir, a.files);
      if (!changed.length) return "Không có file nào khác server.";
      const list = changed.map((c) => `${c.action}\t${c.path}`).join("\n");
      const rem = await removalReport(p, changed);
      const blk = blocking(rem);
      if (a.dry_run) return `${changed.length} file sẽ gửi:\n${list}` + (blk.length ? `\n\n${removalBlockedMessage(rem).replace(/^ĐÃ CHẶN, CHƯA GỬI GÌ LÊN SERVER\. /, "CẢNH BÁO: ")}` : "") + (rem.some((r) => r.expired?.length) ? `\nSlide hết hạn sẽ bỏ: ${rem.flatMap((r) => r.expired).join("; ")}` : "");
      if (blk.length && a.allow_remove !== true) { logBlocked(p, rem); throw new Error(removalBlockedMessage(rem)); }
      if (blk.length) note(`Người dùng cho phép bỏ nội dung: ${blk.map((r) => r.path).join(", ")}`, { project_id: p });
      const results = await pushChanges(p, changed, { wait: a.wait !== false, log: (m) => note(m, { project_id: p }) });
      afterBuild(p, results).catch(() => {});
      return out({ changed: changed.length, removed_content: removedSummary(rem), results });
    },
  },

  edit_file: {
    description:
      "Sửa 1 file trên server bằng tìm–thay chuỗi chính xác (như Edit), KHÔNG cần pull về hay viết script. " +
      "Mỗi edit: old_string phải có trong file và là duy nhất (thêm vài dòng xung quanh cho chắc), hoặc replace_all=true. Giữ nguyên thụt lề YAML. " +
      "Kết quả được stage (cộng dồn nếu gọi nhiều lần); build=true thì build luôn. Muốn THÊM mục vào danh sách: old_string = 1 đoạn có sẵn, new_string = đoạn đó + mục mới.",
    inputSchema: {
      type: "object",
      properties: {
        ...projectIdProp,
        path: { type: "string", description: "vd 'content/index.yml'" },
        old_string: { type: "string" },
        new_string: { type: "string" },
        replace_all: { type: "boolean" },
        edits: {
          type: "array",
          description: "Nhiều chỗ sửa 1 lần (áp dụng theo thứ tự): [{old_string, new_string, replace_all?}]",
          items: { type: "object", properties: { old_string: { type: "string" }, new_string: { type: "string" }, replace_all: { type: "boolean" } }, required: ["old_string", "new_string"] },
        },
        build: { type: "boolean", description: "Build ngay sau khi sửa (mặc định false = chỉ stage)" },
        ...allowRemoveProp,
      },
      required: ["path"],
    },
    run: async (a) => {
      const p = pid(a);
      const edits = a.edits?.length ? a.edits : a.old_string !== undefined ? [{ old_string: a.old_string, new_string: a.new_string ?? "", replace_all: a.replace_all }] : [];
      if (!edits.length) throw new Error("Cần old_string/new_string hoặc edits.");
      const st = staged.get(p)?.get(a.path);
      let text = st && st.action !== "delete" ? st.content : await readRemote(p, a.path);
      if (text === null) throw new Error(`Không thấy file ${a.path}`);
      const eol = text.includes("\r\n") ? "\r\n" : "\n";
      const fix = (s) => String(s).replace(/\r\n/g, "\n").replace(/\n/g, eol);
      const report = [];
      edits.forEach((e, i) => {
        const o = fix(e.old_string), n = fix(e.new_string ?? "");
        if (!o) throw new Error(`Edit ${i + 1}: old_string rỗng.`);
        const count = text.split(o).length - 1;
        if (!count) throw new Error(`Edit ${i + 1}: không thấy old_string trong ${a.path} (kiểm tra thụt lề / dấu nháy). Chưa sửa gì.`);
        if (count > 1 && !e.replace_all) throw new Error(`Edit ${i + 1}: old_string xuất hiện ${count} lần, thêm ngữ cảnh cho duy nhất hoặc replace_all=true. Chưa sửa gì.`);
        const line = text.slice(0, text.indexOf(o)).split("\n").length;
        text = e.replace_all ? text.split(o).join(n) : text.replace(o, () => n);
        report.push(`Edit ${i + 1}: dòng ${line}${count > 1 ? ` (+${count - 1} chỗ khác)` : ""}, -${o.split("\n").length}/+${n.split("\n").length} dòng`);
      });
      stageMany(p, [{ path: a.path, content: text, action: "edit" }]);
      if (!a.build) return `Đã sửa ${a.path} (đã stage, chưa build):\n${report.join("\n")}\nGọi build để gửi lên (hoặc edit_file với build=true).`;
      return `Đã sửa ${a.path} và build (kết quả build bên dưới):\n${report.join("\n")}\n\n` + (await tools.build.run({ project_id: p, allow_remove: a.allow_remove }));
    },
  },

  stage_file: {
    description: "Ghi nhận thay đổi 1 file (chưa gửi lên). action: edit (mặc định) | create | delete. content = TOÀN BỘ nội dung mới. Gọi build để gửi.",
    inputSchema: {
      type: "object",
      properties: { ...projectIdProp, path: { type: "string" }, content: { type: "string" }, action: { type: "string", enum: ["edit", "create", "delete"] } },
      required: ["path"],
    },
    run: async (a) => stageMany(pid(a), [a]),
  },

  stage_files: {
    description: "Như stage_file nhưng nhiều file 1 lần: files = [{path, content, action?}].",
    inputSchema: {
      type: "object",
      properties: {
        ...projectIdProp,
        files: { type: "array", items: { type: "object", properties: { path: { type: "string" }, content: { type: "string" }, action: { type: "string", enum: ["edit", "create", "delete"] } }, required: ["path"] } },
      },
      required: ["files"],
    },
    run: async (a) => stageMany(pid(a), a.files || []),
  },

  list_staged: {
    description: "Xem các file đã stage, chưa build.",
    inputSchema: { type: "object", properties: { ...projectIdProp } },
    run: async (a) => {
      const m = staged.get(pid(a));
      if (!m?.size) return "Không có thay đổi nào đang chờ.";
      return [...m].map(([k, v]) => `${v.action}\t${k}\t${v.content.length} ký tự`).join("\n");
    },
  },

  unstage: {
    description: "Bỏ 1 file khỏi danh sách chờ (không truyền path = bỏ hết).",
    inputSchema: { type: "object", properties: { ...projectIdProp, path: { type: "string" } } },
    run: async (a) => {
      const m = staged.get(pid(a));
      if (!m) return "Không có gì để bỏ.";
      if (a.path) { m.delete(a.path); return `Đã bỏ ${a.path}. Còn ${m.size}.`; }
      m.clear(); return "Đã bỏ hết.";
    },
  },

  build: {
    description: `Gửi tất cả file đã stage và tạo bản dựng (như nút 'Tạo bản dựng' > Lưu tất cả). Tự chia đợt ${MAX_FILES_PER_BUILD} file. Mặc định chờ build xong và trả kết quả (wait=false để không chờ).`,
    inputSchema: { type: "object", properties: { ...projectIdProp, wait: { type: "boolean" }, ...allowRemoveProp } },
    run: async (a) => {
      const p = pid(a);
      const m = staged.get(p);
      if (!m?.size) throw new Error("Chưa stage file nào.");
      const changes = [...m].map(([path, v]) => ({ path, ...v }));
      const rem = await removalReport(p, changes);
      const blk = blocking(rem);
      if (blk.length && a.allow_remove !== true) { logBlocked(p, rem); throw new Error(removalBlockedMessage(rem) + "\n(Các file vẫn đang được stage.)"); }
      if (blk.length) note(`Người dùng cho phép bỏ nội dung: ${blk.map((r) => r.path).join(", ")}`, { project_id: p });
      m.clear();
      const results = await pushChanges(p, changes, { wait: a.wait !== false, log: (msg) => note(msg, { project_id: p }) });
      afterBuild(p, results).catch(() => {});
      return out({ removed_content: removedSummary(rem), results });
    },
  },

  build_status: {
    description: "Log build đang chạy (hoặc log_id cụ thể). Mặc định 4000 ký tự cuối.",
    inputSchema: {
      type: "object",
      properties: { ...projectIdProp, log_id: { type: ["string", "number"] }, tail: { type: "number", description: "Số ký tự cuối (0 = toàn bộ)" } },
    },
    run: async (a) => {
      const d = await projectApi("/project-log/show", { params: { project_id: pid(a), id: a.log_id, is_pending: a.log_id ? undefined : 1 } });
      let s = (typeof d === "string" ? d : JSON.stringify(d, null, 2)).replace(/<\/?br\s*\/?>/gi, "").replace(/\x1b\[[0-9;]*m/g, "");
      const tail = a.tail ?? 4000;
      if (tail > 0 && s.length > tail) s = `…[bỏ ${s.length - tail} ký tự đầu]\n` + s.slice(-tail);
      return out(s);
    },
  },

  build_logs: {
    description: "Danh sách các lần build gần đây (status 1 = ok, 0 = đang chạy).",
    inputSchema: { type: "object", properties: { ...projectIdProp, page: { type: "number" } } },
    run: async (a) => {
      const d = await projectApi("/project-log/list", { params: { project_id: pid(a), page: a.page } });
      const items = d?.data?.items;
      if (!Array.isArray(items)) return out(d);
      const rows = items.map((x) => `${x.id}\tstatus=${x.status}\t${x.created_at}\t${x.created_by?.username ?? "-"}`);
      const m = d.data._meta;
      return `id\tstatus\tcreated_at\tuser\n${rows.join("\n")}${m ? `\n(trang ${m.currentPage}/${m.pageCount}, tổng ${m.totalCount})` : ""}`;
    },
  },

  // ----- history / rollback -----
  activity: {
    description: "Lịch sử thay đổi của project (ai sửa file nào, upload media…). Mỗi lần sửa file có deployment_uuid để xem diff / rollback.",
    inputSchema: { type: "object", properties: { ...projectIdProp, page: { type: "number" } } },
    run: async (a) => {
      const d = await projectApi("/project-activity", { params: { project_id: pid(a), page: a.page } });
      const items = d?.data?.items || [];
      const m = d?.data?._meta;
      return items.map(summarizeActivity).join("\n") + (m ? `\n(trang ${m.currentPage}/${m.pageCount})` : "");
    },
  },

  activity_diff: {
    description: "Git diff của 1 lần thay đổi (id lấy từ tool activity, vd 276658).",
    inputSchema: { type: "object", properties: { activity_id: { type: ["string", "number"] } }, required: ["activity_id"] },
    run: async (a) => out(await projectApi("/project-activity/diff", { params: { id: a.activity_id }, raw: true })),
  },

  deployment_diff: {
    description: "Diff giữa 1 bản deploy và bản hiện tại (deployment_uuid lấy từ activity).",
    inputSchema: { type: "object", properties: { ...projectIdProp, deployment_uuid: { type: "string" } }, required: ["deployment_uuid"] },
    run: async (a) => out(await projectApi("/project-deployment/diff", { params: { project_id: pid(a), deployment_uuid: a.deployment_uuid }, raw: true })),
  },

  rollback: {
    description:
      "Đưa site về đúng bản deploy có deployment_uuid (như nút Rollback trong Activity Logs). Site build lại thật. " +
      "BẮT BUỘC: xem deployment_diff trước, hỏi người dùng, rồi gọi lại với confirm=true.",
    inputSchema: { type: "object", properties: { ...projectIdProp, deployment_uuid: { type: "string" }, confirm: { type: "boolean" } }, required: ["deployment_uuid"] },
    run: async (a) => {
      const p = pid(a);
      if (a.confirm !== true) return `Chưa rollback. Xem trước bằng deployment_diff, rồi gọi lại với confirm=true để đưa project ${p} về bản ${a.deployment_uuid}.`;
      const prev = await latestBuildId(p);
      const d = await projectApi("/project-activity/rollback", { params: { project_id: p, deployment_uuid: a.deployment_uuid } });
      const b = await waitForBuild(p, prev, { maxMs: 10 * 60 * 1000 });
      return out({ response: d?.message || d, build: b });
    },
  },

  // ----- media -----
  list_media: {
    description: "Liệt kê file trong Thư viện media. folder: '' = gốc, 'page' = ảnh trang. Trả URL công khai + dung lượng.",
    inputSchema: { type: "object", properties: { ...projectIdProp, folder: { type: "string" }, filter: { type: "string", description: "Lọc theo tên (không phân biệt hoa thường)" } } },
    run: async (a) => {
      const p = pid(a);
      const proj = await projectView(p);
      const root = proj?.code || "";
      const folder = (a.folder || "").replace(/^\/+|\/+$/g, "");
      const path = root + "/" + (folder ? folder + "/" : "");
      const rows = [];
      const subs = new Set();
      let token;
      do {
        const d = await api("/project-media/site", { params: { project_id: p, path, continue_token: token } });
        for (const f of d?.data?.files || []) {
          if (a.filter && !f.key.toLowerCase().includes(a.filter.toLowerCase())) continue;
          rows.push(`${f.public_url}\t${Math.round(Number(f.size) / 1024)}KB\t${f.last_modified?.slice(0, 10)}`);
        }
        for (const s of d?.data?.sub_folders || []) subs.add(s.replace(root + "/", ""));
        token = d?.data?.meta?.is_truncated ? d.data.meta.next_continuation_token : null;
      } while (token);
      return out(`${rows.length} file trong '${folder || "/"}'` + (subs.size ? `\nThư mục con: ${[...subs].join(", ")}` : "") + "\n" + rows.join("\n"));
    },
  },

  preview_media: {
    description: "Xem 1 ảnh (URL media, kể cả webp) — trả ảnh để nhìn trực tiếp, kèm kích thước file.",
    inputSchema: { type: "object", properties: { url: { type: "string" } }, required: ["url"] },
    run: async (a) => {
      const r = await fetch(a.url);
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const type = (r.headers.get("content-type") || "").split(";")[0] || MIME[extname(new URL(a.url).pathname).toLowerCase()] || "";
      const buf = Buffer.from(await r.arrayBuffer());
      if (!/^image\/(png|jpeg|gif|webp)$/.test(type)) return `File ${type || "?"}, ${Math.round(buf.length / 1024)}KB — không phải ảnh xem được (png/jpg/gif/webp).`;
      if (buf.length > 4.5 * 1024 * 1024) return `Ảnh ${Math.round(buf.length / 1024)}KB, quá lớn để trả về.`;
      return [
        { type: "text", text: `${a.url}\n${type}, ${Math.round(buf.length / 1024)}KB` },
        { type: "image", data: buf.toString("base64"), mimeType: type },
      ];
    },
  },

  upload_media: {
    description:
      "Upload 1 file (ảnh, video, pdf…) lên Thư viện media, trả URL công khai để dán vào content/*.yml. " +
      "Nguồn: local_path (file trên máy) HOẶC source_url (link trực tiếp, vd ảnh đính kèm CRM từ read_ticket — khỏi tải về máy). " +
      "Mặc định vào thư mục 'page'. Không ghi đè: trùng tên tự thêm -1, -2…",
    inputSchema: {
      type: "object",
      properties: {
        ...projectIdProp,
        local_path: { type: "string" },
        source_url: { type: "string", description: "Link file, vd https://storage.fastboy.dev/crm/storage_objects/…png" },
        folder: { type: "string", description: "Thư mục trong media (mặc định 'page'; '' = gốc)" },
        file_name: { type: "string", description: "Tên file muốn đặt, vd 'thanksgiving.png' (nên đặt khi dùng source_url)" },
        overwrite: { type: "boolean" },
        keep_original: { type: "boolean", description: "true = không nén (logo nền trong suốt). Mặc định ảnh PNG/JPEG trên 500 KB từ source_url được nén JPEG." },
      },
    },
    run: async (a) => {
      const p = pid(a);
      let buf, srcName;
      const small = a.source_url && !a.keep_original ? await compressToFile(a.source_url).catch(() => null) : null;
      if (small) {
        buf = await readFile(small.file);
        srcName = small.name.replace(/\.\w+$/, "") + ".jpg";
        if (a.file_name) a = { ...a, file_name: a.file_name.replace(/\.\w+$/, "") + ".jpg" };
      } else if (a.source_url) {
        const r = await fetch(a.source_url);
        if (!r.ok) throw new Error(`Tải ${a.source_url} lỗi HTTP ${r.status}`);
        buf = Buffer.from(await r.arrayBuffer());
        srcName = decodeURIComponent(new URL(a.source_url).pathname.split("/").pop() || "file");
        if (!extname(srcName)) {
          const t = (r.headers.get("content-type") || "").split(";")[0];
          const e = Object.entries(MIME).find(([, m]) => m === t)?.[0];
          if (e) srcName += e;
        }
      } else if (a.local_path) {
        buf = await readFile(a.local_path);
        srcName = a.local_path;
      } else throw new Error("Cần local_path hoặc source_url.");
      const ext = extname(a.file_name || srcName).toLowerCase();
      const stem = (a.file_name ? a.file_name.slice(0, a.file_name.length - extname(a.file_name).length) : basename(srcName, extname(srcName)))
        .normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "file";
      const folder = (a.folder ?? "page").replace(/^\/+|\/+$/g, "");
      const rel = (n) => (folder ? `${folder}/` : "") + n;
      const presign = async (relPath) => {
        const d = await projectApi("/project-media/upload", { params: { project_id: p, path: relPath } });
        if (!d?.data?.pre_signed_url || !d?.data?.url) throw new Error("API không trả pre_signed_url: " + JSON.stringify(d).slice(0, 300));
        return d.data;
      };
      const exists = async (url) => (await fetch(url, { method: "HEAD" })).ok;
      let name = `${stem}${ext}`;
      let target = await presign(rel(name));
      if (!a.overwrite) {
        for (let i = 1; await exists(target.url); i++) {
          if (i > 50) throw new Error("Quá nhiều file trùng tên.");
          name = `${stem}-${i}${ext}`;
          target = await presign(rel(name));
        }
      }
      const put = await fetch(target.pre_signed_url, { method: "PUT", body: buf, headers: { "Content-Type": MIME[ext] || "application/octet-stream" } });
      if (!put.ok) throw new Error(`Upload lỗi HTTP ${put.status}: ${(await put.text()).slice(0, 300)}`);
      const check = await fetch(target.url, { method: "HEAD" });
      return out({ url: target.url, path: rel(name), bytes: buf.length, public_check: check.status });
    },
  },

  // ----- visual checks -----
  screenshot: {
    description:
      "Chụp trang ở nhiều khổ màn hình bằng trình duyệt headless (Edge/Chrome trên máy). Mặc định [375, 820, 1366], chỉ phần đầu trang; full_page=true chụp cả trang (tối đa 6000px). " +
      "Kiểm tra POPUP thì dùng check_popup (chụp đúng từng slide, so thứ tự với yml), đừng canh wait_ms.",
    inputSchema: {
      type: "object",
      properties: {
        ...projectIdProp, ...urlProps,
        full_page: { type: "boolean" },
        height: { type: "number", description: "Chiều cao khung nhìn, mặc định 900" },
        wait_ms: { type: "number", description: "Chờ sau khi tải trang rồi mới chụp (mặc định 1500, tối đa 20000)" },
      },
    },
    run: async (a) => {
      const url = await resolveUrl(a);
      const widths = a.widths?.length ? a.widths : [375, 820, 1366];
      const shots = await screenshots(url, widths, { fullPage: !!a.full_page, height: a.height || 900, waitMs: Math.min(Math.max(Number(a.wait_ms) || 1500, 0), 20000) });
      return [{ type: "text", text: `${url} — ${widths.join(", ")}px` }, ...shots.flatMap((s) => [{ type: "text", text: `${s.width}px` }, { type: "image", data: s.data, mimeType: "image/jpeg" }])];
    },
  },

  check_popup: {
    description:
      "Kiểm tra popup/announcement trong 1 lệnh (dùng thay cho screenshot + canh giây): đọc list_items trong content yml (thứ tự + trạng thái hết hạn/còn hạn/chưa đặt ngày/đặt lịch), " +
      "mở trang, chụp NGAY khi popup hiện, dừng slider tự chuyển rồi bấm qua từng slide và chụp lần lượt, so thứ tự trên web với yml.",
    inputSchema: {
      type: "object",
      properties: {
        ...projectIdProp,
        url: { type: "string", description: "Trang có popup, mặc định '/'" },
        content_file: { type: "string", description: "File yml chứa popup, mặc định content/index.yml" },
        width: { type: "number", description: "Khổ màn hình, mặc định 1366 (375 = điện thoại)" },
        max_slides: { type: "number", description: "Chụp tối đa bao nhiêu slide (mặc định 8)" },
      },
    },
    run: async (a) => {
      const p = pid(a);
      const file = a.content_file || "content/index.yml";
      const yml = await readRemote(p, file);
      const blocks = yml ? popupSlides(yml) : [];
      const name = (u) => decodeURIComponent(String(u || "").split("?")[0].split("/").pop());
      let text = `=== ${file} ===\n` + (blocks.length
        ? blocks.map((b) => `popup (dòng ${b.line}):\n` + b.items.map((it, i) => `  ${i + 1}. [${it.status}] ${name(it.image)}${it.image_alt ? ` — ${it.image_alt}` : ""}${it.time_start || it.time_end ? `  (${it.time_start || "…"} → ${it.time_end || "…"})` : ""}`).join("\n")).join("\n")
        : "Không thấy popup_setting/list_items trong file.");
      const expected = blocks.flatMap((b) => b.items).filter((it) => it.status !== "hết hạn" && it.status !== "đặt lịch").map((it) => name(it.image));
      const expired = blocks.flatMap((b) => b.items).filter((it) => it.status === "hết hạn");
      if (expired.length) text += `\n⚠ Còn ${expired.length} slide HẾT HẠN trong file (quy tắc: xóa): ${expired.map((it) => name(it.image)).join(", ")}`;

      const url = await resolveUrl({ ...a, url: a.url || "/" });
      const r = await popupCheck(url, { width: a.width || 1366, maxSlides: a.max_slides || 8 });
      if (!r.found) return out(text + `\n\n=== ${url} ===\nKhông thấy popup hiện ra sau ${Math.round(r.waited_ms / 1000)}s (popup tắt, chưa build xong, hoặc chỉ hiện 1 lần/phiên).`);
      const onPage = r.slides.map((s) => name(s.src));
      text += `\n\n=== ${url} @${a.width || 1366}px ===\nPopup hiện sau ${(r.appeared_after_ms / 1000).toFixed(1)}s. Ảnh trong popup (DOM): ${r.dom_images.map(name).join(", ")}`;
      text += `\nChụp được ${r.slides.length} slide theo thứ tự: ${onPage.join(" → ")}`;
      if (expected.length) {
        const same = expected.slice(0, onPage.length).every((n, i) => n === onPage[i]);
        text += same && onPage.length >= expected.length ? `\n✅ Thứ tự trên web khớp yml (${expected.length} slide hiển thị).`
          : same ? `\nℹ Khớp ${onPage.length} slide đầu${onPage.length >= (a.max_slides || 8) ? " (đã chụp đủ max_slides)" : " (không bấm qua được hết, slider có thể không có nút next)"}.`
          : `\n❌ Thứ tự trên web KHÁC yml. Mong đợi: ${expected.join(" → ")}`;
      }
      return [{ type: "text", text: out(text) }, ...r.slides.flatMap((s) => [{ type: "text", text: `Slide ${s.index}: ${name(s.src)}` }, { type: "image", data: s.data, mimeType: "image/jpeg" }])];
    },
  },

  check_contrast: {
    description: "Quét chữ khó đọc (độ tương phản dưới chuẩn WCAG AA, vd chữ trắng trên nền trắng) ở nhiều khổ. Báo chữ, selector, màu chữ/nền, tỉ lệ. Chữ sáng nằm trên ảnh nền được liệt kê riêng để kiểm tra bằng mắt.",
    inputSchema: { type: "object", properties: { ...projectIdProp, ...urlProps, paths: { type: "array", items: { type: "string" }, description: "Nhiều trang 1 lần, vd ['/', '/about', '/service']" } } },
    run: async (a) => {
      const widths = a.widths?.length ? a.widths : [375, 1366];
      const targets = a.paths?.length ? a.paths : [a.url || "/"];
      const res = [];
      for (const t of targets) {
        const url = await resolveUrl({ ...a, url: t });
        for (const r of await contrastCheck(url, widths)) res.push({ url, ...r });
      }
      return out(res);
    },
  },
};

// Whole project list of an organization (50 per page server-side), cached 10 minutes.
const orgCache = new Map();
async function allProjects(orgId) {
  const hit = orgCache.get(String(orgId));
  if (hit && Date.now() - hit.at < 10 * 60 * 1000) return hit.items;
  const page = (n) => projectApi("/site", { params: { organization_id: orgId, page: n, "per-page": 50 } });
  const first = await page(1);
  const pages = first?.data?._meta?.pageCount || 1;
  const items = [...(first?.data?.items || [])];
  const rest = Array.from({ length: pages - 1 }, (_, i) => i + 2);
  await Promise.all(Array.from({ length: 8 }, async () => {
    while (rest.length) { const d = await page(rest.shift()).catch(() => null); items.push(...(d?.data?.items || [])); }
  }));
  orgCache.set(String(orgId), { at: Date.now(), items });
  return items;
}

function stageMany(p, files) {
  if (!staged.has(p)) staged.set(p, new Map());
  const m = staged.get(p);
  for (const f of files) {
    const action = f.action || "edit";
    if (!f.path) throw new Error("Thiếu path.");
    if (action !== "delete" && typeof f.content !== "string") throw new Error(`Cần content cho ${f.path}.`);
    m.set(f.path, { action, content: f.content ?? "" });
  }
  return `Đã stage ${files.length} file. Đang chờ: ${m.size} file.`;
}

// ---------- MCP stdio ----------
function send(msg) { process.stdout.write(JSON.stringify(msg) + "\n"); }

async function handle(msg) {
  const { id, method, params } = msg;
  const isReq = id !== undefined && id !== null;
  try {
    let result;
    switch (method) {
      case "initialize":
        setClient(params?.clientInfo);
        // Bring up the monitor window when an agent connects (once; skipped if a window is open).
        if (process.env.NEWZEN_NO_MONITOR !== "1") ensureMonitor({ open: true }).catch(() => {});
        result = {
          protocolVersion: params?.protocolVersion || "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "newzensite", version: MCP_VERSION },
          instructions: RULES,
        };
        break;
      case "ping":
        result = {};
        break;
      case "tools/list":
        result = { tools: Object.entries(tools).map(([name, t]) => ({ name, description: t.description, inputSchema: t.inputSchema })) };
        break;
      case "tools/call": {
        const t = tools[params?.name];
        if (!t) throw Object.assign(new Error(`Unknown tool ${params?.name}`), { code: -32602 });
        // Started by the Monitor's auto-runner: ticket text is untrusted, so nothing that reads/writes this PC's files or the CRM.
        const badUrl = (s) => { try { const x = new URL(s); return x.protocol !== "https:" || /^(localhost|127\.|0\.|10\.|192\.168\.|169\.254\.|\[)/.test(x.hostname); } catch { return true; } };
        if (RUNNER && (RUNNER_BLOCK.has(params.name) || (params.name === "upload_media" && (params.arguments?.local_path || badUrl(params.arguments?.source_url))))) {
          if (isReq) send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: `Lỗi: ${params.name} không được dùng khi tự làm ticket.` }], isError: true } });
          return;
        }
        // Auto-run for one ticket: writes only to that store's projects (project name = store number).
        if (RUNNER && RUNNER_STORE && RUNNER_WRITES.has(params.name)) {
          const pid = params.arguments?.project_id ?? process.env.NEWZEN_PROJECT_ID;
          const v = pid ? await projectView(pid).catch(() => null) : null;
          if (!v || String(v.name).trim() !== RUNNER_STORE) {
            if (isReq) send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: `Lỗi: project ${pid ?? "?"} không phải của tiệm ${RUNNER_STORE} trong ticket, không được sửa.` }], isError: true } });
            return;
          }
        }
        const call = callStart(params.name, params.arguments);
        const token = params?._meta?.progressToken;
        const ctx = {
          // Progress notifications keep long waits (ask_user, builds) from hitting client timeouts.
          progress: (n, message) => { if (token !== undefined) send({ jsonrpc: "2.0", method: "notifications/progress", params: { progressToken: token, progress: n, message } }); },
        };
        try {
          const r = await t.run(params.arguments || {}, ctx);
          result = { content: Array.isArray(r) ? r : [{ type: "text", text: r }] };
          // Passwords / OTPs that AEs paste into tickets never reach the AI or the activity log.
          if (params.name === "read_ticket") result.content = result.content.map((c) => (c.type === "text" ? { ...c, text: redactSecrets(c.text) } : c));
        } catch (e) {
          result = { content: [{ type: "text", text: `Lỗi: ${e.message}` }], isError: true };
        }
        callEnd(call, params.name, result.content, !!result.isError);
        break;
      }
      default:
        if (!isReq) return; // notifications (initialized, cancelled…)
        throw Object.assign(new Error(`Method not found: ${method}`), { code: -32601 });
    }
    if (isReq) send({ jsonrpc: "2.0", id, result });
  } catch (e) {
    if (isReq) send({ jsonrpc: "2.0", id, error: { code: e.code || -32603, message: e.message } });
  }
}

const pending = new Set();
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }); continue; }
    const p = handle(msg);
    pending.add(p);
    p.finally(() => pending.delete(p));
  }
});
process.stdin.on("end", async () => { await Promise.allSettled([...pending]); process.exit(0); });
