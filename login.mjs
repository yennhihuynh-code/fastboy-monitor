#!/usr/bin/env node
// Open the input page and save credentials.
//
//   node newzensite-mcp/login.mjs               Newzensite token
//   node newzensite-mcp/login.mjs --check       only say whether the Newzensite token works
//   node newzensite-mcp/login.mjs --crm         connect Fastboy CRM (paste the cookie line)
//   node newzensite-mcp/login.mjs --crm --check show the CRM session state

import { checkToken, login, tokenSource, TOKEN_FILE } from "./auth.mjs";
import { crmLogin, crmStatus, listViews, CRM_FILE } from "./crm.mjs";

const crm = process.argv.includes("--crm");
const check = process.argv.includes("--check");

if (crm && check) {
  process.env.NEWZEN_NO_LOGIN = "1";
  try { const v = await listViews(); console.log(`Phiên CRM dùng được (${v.length} view).`, crmStatus()); process.exit(0); }
  catch (e) { console.log(`Phiên CRM không dùng được: ${e.message}`, crmStatus()); process.exit(1); }
}
if (check) {
  const r = await checkToken();
  console.log(r.ok ? "Token đang dùng được." : `Token không dùng được: ${r.reason}`, tokenSource());
  process.exit(r.ok ? 0 : 1);
}
console.log(`Đã mở trang ${crm ? "kết nối CRM" : "nhập token"} trên trình duyệt (chờ tối đa 5 phút)…`);
const r = crm ? await crmLogin() : await login();
console.log(r.message, r.ok ? `(${crm ? CRM_FILE : TOKEN_FILE})` : "");
process.exit(r.ok ? 0 : 1);
