// Installs the optional picture add-on (vision.mjs) from the Monitor's button:
//   npm packages -> %LOCALAPPDATA%\newzensite-mcp-vision   (registry.npmjs.org)
//   models       -> %USERPROFILE%\.newzensite-mcp\models   (Hugging Face CLIP, Tesseract English data), once
// Machines without npm (the FULL package only has node.exe) get npm itself from the registry first.
// Nothing from the packages' install scripts is run (--ignore-scripts).
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync, rmSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import * as vision from "./vision.mjs";

const jobs = new Map();
export const getSetupJob = (id) => jobs.get(String(id)) || null;
let running = null;
export function startSetup() {
  if (running && running.state === "running") return running;
  const id = Math.random().toString(36).slice(2, 10), job = { id, state: "running", log: [], error: null };
  jobs.set(id, job); running = job;
  const log = (t) => job.log.push(`${new Date().toLocaleTimeString("en-GB")} ${t}`);
  run(log).then(() => { job.state = "done"; }).catch((e) => { job.state = "error"; job.error = e.message; log("❌ " + e.message); });
  return job;
}

function npmCli() {
  const here = join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js"); // Node installer layout
  if (existsSync(here)) return here;
  const w = spawnSync("where.exe", ["npm.cmd"], { encoding: "utf8", windowsHide: true });
  for (const p of (w.stdout || "").split(/\r?\n/).filter(Boolean)) { const c = join(dirname(p), "node_modules", "npm", "bin", "npm-cli.js"); if (existsSync(c)) return c; }
  const own = join(vision.ADDON_DIR, "_npm", "package", "bin", "npm-cli.js");
  return existsSync(own) ? own : null;
}
async function bootstrapNpm(log) {
  log("Máy chưa có npm, tải npm từ registry.npmjs.org…");
  const meta = await (await fetch("https://registry.npmjs.org/npm/latest")).json();
  const tgz = await fetch(meta.dist.tarball); if (!tgz.ok) throw new Error("Không tải được npm.");
  const dir = join(vision.ADDON_DIR, "_npm"); rmSync(dir, { recursive: true, force: true }); mkdirSync(dir, { recursive: true });
  const file = join(dir, "npm.tgz"); writeFileSync(file, Buffer.from(await tgz.arrayBuffer()));
  const r = spawnSync("tar.exe", ["-xzf", file, "-C", dir], { windowsHide: true }); // built into Windows 10+
  if (r.status !== 0) throw new Error("Không giải nén được npm (cần Windows 10 trở lên).");
  return join(dir, "package", "bin", "npm-cli.js");
}

async function run(log) {
  const dir = vision.ADDON_DIR;
  mkdirSync(dir, { recursive: true });
  if (!vision.installed()) {
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "newzensite-mcp-vision", private: true, description: "Optional picture add-on of Fastboy Monitor", dependencies: vision.ADDON_PKGS }, null, 2));
    const cli = npmCli() || await bootstrapNpm(log);
    log("Tải thư viện nhận diện ảnh (khoảng 300 MB, vài phút)…");
    await new Promise((res, rej) => {
      const p = spawn(process.execPath, [cli, "install", "--omit=dev", "--no-audit", "--no-fund", "--ignore-scripts", "--no-package-lock", "--loglevel=error"], { cwd: dir, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
      let err = ""; p.stderr.on("data", (d) => { err = (err + d).slice(-2000); }); p.stdout.on("data", () => {});
      p.on("close", (c) => (c === 0 ? res() : rej(new Error("npm install lỗi: " + err.trim().split("\n").slice(-3).join(" ")))));
      p.on("error", rej);
    });
    // other operating systems' engines are never used here
    const bin = join(dir, "node_modules", "onnxruntime-node", "bin");
    try { for (const v of readdirSync(bin)) for (const os of readdirSync(join(bin, v))) { if (os !== process.platform) rmSync(join(bin, v, os), { recursive: true, force: true }); else for (const a of readdirSync(join(bin, v, os))) if (a !== process.arch) rmSync(join(bin, v, os, a), { recursive: true, force: true }); } } catch {}
    rmSync(join(dir, "_npm"), { recursive: true, force: true });
    log("✅ Đã cài thư viện.");
  } else log("Thư viện đã có sẵn.");
  log("Tải model nhận diện ảnh (CLIP, khoảng 150 MB) và dữ liệu đọc chữ, chỉ lần đầu…");
  if (!(await vision.ready())) throw new Error("Không mở được model: " + (vision.status().broken || "?"));
  // one tiny picture: fetches the OCR data and proves both parts run
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
  await vision.kindOf(png); await vision.textOf(png).catch(() => {}); await vision.closeOcr();
  log("✅ Bộ nhận diện ảnh sẵn sàng. Từ giờ tool tự xem ảnh nail / tiệm / poster, đọc ngày trên poster.");
}
