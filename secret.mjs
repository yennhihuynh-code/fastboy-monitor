// Secrets at rest (Newzen token, CRM session, AI keys): on Windows they are sealed with DPAPI
// (CurrentUser scope), so a copy of %USERPROFILE%\.newzensite-mcp sent to someone else, or read by
// another Windows account, is useless. Elsewhere they stay plain text with 0600 permissions.
// Sealed text looks like "dpapi:<base64>". Plain files from older versions are still read, and get
// sealed the next time they are saved.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { DATA_DIR } from "./activity.mjs";

const PREFIX = "dpapi:";
const PS = (op) => `$ErrorActionPreference='Stop';Add-Type -AssemblyName System.Security;` +
  `$i=[Console]::In.ReadToEnd().Trim();` +
  (op === "seal"
    ? `$b=[Security.Cryptography.ProtectedData]::Protect([Text.Encoding]::UTF8.GetBytes($i),$null,'CurrentUser');[Console]::Out.Write([Convert]::ToBase64String($b))`
    : `$b=[Security.Cryptography.ProtectedData]::Unprotect([Convert]::FromBase64String($i),$null,'CurrentUser');[Console]::Out.Write([Convert]::ToBase64String($b))`);

function ps(op, input) {
  const r = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", PS(op)], { input, encoding: "utf8", windowsHide: true, timeout: 20000 });
  if (r.status !== 0 || !r.stdout) throw new Error(`DPAPI ${op} lỗi: ${(r.stderr || r.error?.message || "").trim().slice(0, 200)}`);
  return r.stdout.trim();
}

// Opt-out marker (a machine whose older tool versions still read these files as plain text).
const canSeal = () => process.platform === "win32" && process.env.NEWZEN_PLAIN_SECRETS !== "1" && !existsSync(join(DATA_DIR, "plain-secrets"));

const cache = new Map(); // sealed text -> plain text (one PowerShell call per distinct value)
export function seal(plain) {
  if (plain == null || plain === "" || !canSeal()) return plain;
  try { const s = PREFIX + ps("seal", String(plain)); cache.set(s, String(plain)); return s; }
  catch { return plain; } // never lose a login because sealing failed
}
export function unseal(text) {
  if (typeof text !== "string" || !text.startsWith(PREFIX)) return text;
  if (cache.has(text)) return cache.get(text);
  const plain = Buffer.from(ps("open", text.slice(PREFIX.length)), "base64").toString("utf8");
  cache.set(text, plain);
  return plain;
}
export const isSealed = (text) => typeof text === "string" && text.startsWith(PREFIX);
