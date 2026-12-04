// Newzen CRM bridge: hands the CRM login token (cookie CrmAuth, refreshed by the CRM tab itself through
// Keycloak) to the Newzensite Monitor on this machine, so the MCP tools never need a manual paste.
// Reads only that one cookie; sends it only to http://127.0.0.1:4747.

const CRM_URL = "https://sys.crm.fastboy.dev/";
const MONITOR = "http://127.0.0.1:4747/crm-token";

function badge(text, color, title) {
  chrome.action.setBadgeText({ text });
  if (color) chrome.action.setBadgeBackgroundColor({ color });
  if (title) chrome.action.setTitle({ title: "Newzen CRM bridge — " + title });
}

async function push(reason) {
  let c;
  try { c = await chrome.cookies.get({ url: CRM_URL, name: "CrmAuth" }); } catch { c = null; }
  if (!c?.value) return badge("!", "#b3261e", "chưa đăng nhập CRM trên Chrome");
  const { last } = (await chrome.storage.session.get("last").catch(() => null)) || {};
  if (last === c.value && reason !== "alarm") return;
  try {
    const r = await fetch(MONITOR, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token: c.value }) });
    const j = await r.json().catch(() => ({}));
    if (j.ok) {
      chrome.storage.session.set({ last: c.value }).catch(() => {});
      const mins = j.expires ? Math.round((Date.parse(j.expires) - Date.now()) / 60000) : null;
      badge("", null, `đã gửi token cho Monitor${mins != null ? ` (còn ${mins} phút)` : ""}`);
    } else {
      badge("!", "#b3261e", "Monitor từ chối: " + (j.error || r.status));
    }
  } catch {
    badge("off", "#7a7a7a", "Monitor chưa chạy (127.0.0.1:4747)");
  }
}

chrome.cookies.onChanged.addListener(({ cookie, removed }) => {
  if (!removed && cookie.name === "CrmAuth" && /crm\.fastboy\.dev$/.test(cookie.domain)) push("changed");
});
chrome.alarms.create("crm-bridge", { periodInMinutes: 2 });
chrome.alarms.onAlarm.addListener(() => push("alarm"));
chrome.runtime.onStartup.addListener(() => push("startup"));
chrome.runtime.onInstalled.addListener(() => push("installed"));
chrome.action.onClicked.addListener(() => push("alarm"));
