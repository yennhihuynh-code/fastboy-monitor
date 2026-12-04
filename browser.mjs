// Minimal headless-browser driver over the Chrome DevTools Protocol, no dependencies.
// Uses Edge or Chrome already installed on the machine (override with NEWZEN_BROWSER).
// Node 22+ (global WebSocket).

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CANDIDATES = [
  process.env.NEWZEN_BROWSER,
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
].filter(Boolean);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const findBrowser = () => CANDIDATES.find((p) => existsSync(p)) || null;

export async function launch() {
  const exe = CANDIDATES.find((p) => existsSync(p));
  if (!exe) throw new Error("Không tìm thấy Edge/Chrome. Set NEWZEN_BROWSER = đường dẫn tới msedge.exe hoặc chrome.exe.");
  if (typeof WebSocket === "undefined") throw new Error("Cần Node 22+ (global WebSocket).");
  const dir = await mkdtemp(join(tmpdir(), "nz-browser-"));
  const proc = spawn(exe, [
    "--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check", "--hide-scrollbars",
    "--mute-audio", "--remote-debugging-port=0", `--user-data-dir=${dir}`, "about:blank",
  ], { stdio: "ignore" });
  let port;
  for (let i = 0; i < 100 && !port; i++) {
    await sleep(100);
    try { port = (await readFile(join(dir, "DevToolsActivePort"), "utf8")).split("\n")[0].trim(); } catch {}
  }
  if (!port) { proc.kill(); throw new Error("Trình duyệt headless không khởi động được."); }
  const ver = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
  const ws = new WebSocket(ver.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error("Không kết nối được DevTools.")); });

  let id = 0;
  const waiting = new Map();
  const listeners = new Set();
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && waiting.has(m.id)) {
      const { res, rej } = waiting.get(m.id);
      waiting.delete(m.id);
      m.error ? rej(new Error(m.error.message)) : res(m.result);
    } else if (m.method) for (const l of listeners) l(m);
  };
  const send = (method, params = {}, sessionId) => new Promise((res, rej) => {
    const msgId = ++id;
    waiting.set(msgId, { res, rej });
    ws.send(JSON.stringify({ id: msgId, method, params, sessionId }));
  });
  const close = async () => {
    try { await send("Browser.close"); } catch {}
    try { ws.close(); } catch {}
    proc.kill();
    await sleep(300);
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  };
  return { send, listeners, close };
}

// Opens url at the given width in a fresh tab and runs fn({ eval, screenshot }).
export async function withPage(b, url, width, height, fn, { waitMs = 1500 } = {}) {
  const { targetId } = await b.send("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await b.send("Target.attachToTarget", { targetId, flatten: true });
  const s = (m, p) => b.send(m, p, sessionId);
  try {
    await s("Page.enable");
    await s("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: width < 768 });
    if (width < 768) await s("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
    const loaded = new Promise((res) => {
      const l = (m) => { if (m.sessionId === sessionId && m.method === "Page.loadEventFired") { b.listeners.delete(l); res(); } };
      b.listeners.add(l);
      setTimeout(() => { b.listeners.delete(l); res(); }, 30000);
    });
    await s("Page.navigate", { url });
    await loaded;
    await sleep(waitMs); // lazy images / hydration / delayed popups
    const evaluate = async (expr) => {
      const r = await s("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || "JS error");
      return r.result.value;
    };
    const screenshot = async ({ fullPage = false, maxHeight = 6000, quality = 70 } = {}) => {
      let clip;
      if (fullPage) {
        // Scroll through once so lazy-loaded images come in, then measure.
        await evaluate(`(async()=>{const h=document.documentElement.scrollHeight;for(let y=0;y<h;y+=innerHeight){scrollTo(0,y);await new Promise(r=>setTimeout(r,150));}scrollTo(0,0);})()`);
        // Grow the viewport to the page height so fixed headers / floating buttons render once
        // (captureBeyondViewport repeats them mid-page).
        const h = Math.min(await evaluate("document.documentElement.scrollHeight"), maxHeight);
        await s("Emulation.setDeviceMetricsOverride", { width, height: h, deviceScaleFactor: 1, mobile: width < 768 });
        await evaluate("scrollTo(0,0)");
        await sleep(1200);
        clip = { x: 0, y: 0, width, height: h, scale: 1 };
      }
      const r = await s("Page.captureScreenshot", { format: "jpeg", quality, ...(clip ? { clip } : {}) });
      if (fullPage) await s("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: width < 768 });
      return r.data;
    };
    return await fn({ evaluate, screenshot });
  } finally {
    await b.send("Target.closeTarget", { targetId }).catch(() => {});
  }
}

export async function screenshots(url, widths, { fullPage = false, height = 900, maxHeight = 6000, waitMs = 1500 } = {}) {
  const b = await launch();
  try {
    // Widths are captured in parallel tabs, so a long wait (e.g. for a popup) is paid once.
    return await Promise.all(widths.map(async (w) => ({ width: w, data: await withPage(b, url, w, height, (p) => p.screenshot({ fullPage, maxHeight }), { waitMs }) })));
  } finally { await b.close(); }
}

// ---------- popup / announcement check ----------
// Detects the popup the moment it appears (a large position:fixed box with images), freezes its
// auto-slide timers, then shoots slide 1, clicks "next" and shoots each following slide.
const POPUP_DETECT_JS = `(() => {
  const vw = innerWidth, vh = innerHeight;
  const vis = (el) => { const cs = getComputedStyle(el); return cs.display !== 'none' && cs.visibility !== 'hidden' && +cs.opacity > 0.05; };
  const boxes = [...document.querySelectorAll('body *')].filter((el) => {
    if (getComputedStyle(el).position !== 'fixed' || !vis(el)) return false;
    const r = el.getBoundingClientRect();
    return r.width * r.height > vw * vh * 0.2 && el.querySelector('img');
  });
  if (!boxes.length) return { found: false };
  boxes.sort((a, b) => (parseInt(getComputedStyle(b).zIndex) || 0) - (parseInt(getComputedStyle(a).zIndex) || 0));
  const box = boxes[0]; window.__nzPopup = box;
  const imgs = [...box.querySelectorAll('img')];
  const src = (i) => i.currentSrc || i.src;
  const cx = vw / 2, cy = vh / 2;
  const cur = imgs.find((i) => { const r = i.getBoundingClientRect(); return vis(i) && r.left <= cx && r.right >= cx && r.top <= cy && r.bottom >= cy; });
  return { found: true, srcs: [...new Set(imgs.map(src))], current: cur ? src(cur) : null, loaded: !!(cur && cur.complete && cur.naturalWidth > 0) };
})()`;
const FREEZE_JS = `(() => { const hi = setTimeout(() => {}, 0); for (let i = 0; i <= hi + 2000; i++) { clearTimeout(i); clearInterval(i); } return hi; })()`;
const NEXT_JS = `(() => {
  const box = window.__nzPopup; if (!box) return false;
  const els = [...box.querySelectorAll('button, a, span, div, i')].filter((e) => e.children.length <= 1);
  const isNext = (e) => { const t = (e.textContent || '').trim(); const k = ((e.getAttribute('aria-label') || '') + ' ' + (e.className?.baseVal ?? e.className ?? '')).toLowerCase();
    return ['❯','›','>','»','→','〉','⟩'].includes(t) || /\\bnext\\b|arrow-right|right-arrow|chevron-right|slick-next|swiper-button-next|carousel-control-next/.test(k); };
  const btn = els.find(isNext); if (!btn) return false; btn.click(); return true;
})()`;

export async function popupCheck(url, { width = 1366, height = 900, maxWaitMs = 15000, maxSlides = 10 } = {}) {
  const b = await launch();
  try {
    return await withPage(b, url, width, height, async (p) => {
      const t0 = Date.now();
      let st = { found: false };
      while (Date.now() - t0 < maxWaitMs) {
        st = await p.evaluate(POPUP_DETECT_JS);
        if (st.found && st.loaded) break;
        await sleep(150);
      }
      if (!st.found) return { found: false, waited_ms: Date.now() - t0 };
      const appearedMs = Date.now() - t0;
      await p.evaluate(FREEZE_JS); // stop auto-slide so slide 1 stays put
      await sleep(400);
      const slides = [];
      const shoot = async () => {
        const s = await p.evaluate(POPUP_DETECT_JS);
        slides.push({ index: slides.length + 1, src: s.current, data: await p.screenshot({ quality: 65 }) });
        return s.current;
      };
      const seen = new Set([await shoot()]);
      for (let i = 1; i < Math.min(maxSlides, st.srcs.length); i++) {
        if (!(await p.evaluate(NEXT_JS))) break;
        await sleep(900); // CSS transition
        const s = await p.evaluate(POPUP_DETECT_JS);
        if (!s.current || seen.has(s.current)) break; // no visible change / looped back
        seen.add(await shoot());
      }
      return { found: true, appeared_after_ms: appearedMs, dom_images: st.srcs, slides };
    }, { waitMs: 0 });
  } finally { await b.close(); }
}

// Finds visible text whose contrast against its effective background is below WCAG AA.
// Background = nearest ancestor with an opaque background colour; elements sitting on a
// background IMAGE are reported separately because their real contrast can't be computed.
const CONTRAST_JS = `(() => {
  const parse = (c) => { const m = c.match(/rgba?\\(([^)]+)\\)/); if (!m) return null; const p = m[1].split(/[ ,\\/]+/).filter(Boolean).map(Number); return { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1 }; };
  const lum = ({ r, g, b }) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); };
  const ratio = (a, b) => { const l1 = lum(a), l2 = lum(b); return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05); };
  const blend = (top, bot) => ({ r: top.r * top.a + bot.r * (1 - top.a), g: top.g * top.a + bot.g * (1 - top.a), b: top.b * top.a + bot.b * (1 - top.a), a: 1 });
  const bgOf = (el) => {
    let layers = [];
    for (let e = el; e; e = e.parentElement) {
      const cs = getComputedStyle(e);
      if (cs.backgroundImage && cs.backgroundImage !== 'none' && !/gradient/.test(cs.backgroundImage) && e !== document.body && e !== document.documentElement) return { image: true, el: e };
      const c = parse(cs.backgroundColor);
      if (c && c.a > 0) { layers.push(c); if (c.a >= 1) { let bg = { r: 255, g: 255, b: 255, a: 1 }; for (const l of layers.reverse()) bg = blend(l, bg); return { color: bg }; } }
    }
    // No opaque background among ancestors: whatever is painted underneath (a slider <img>,
    // a video, an absolutely-positioned picture) decides the real contrast.
    el.scrollIntoView({ block: 'center', behavior: 'instant' });
    const r = el.getBoundingClientRect();
    const under = document.elementsFromPoint(Math.min(innerWidth - 1, Math.max(0, r.left + r.width / 2)), Math.min(innerHeight - 1, Math.max(0, r.top + r.height / 2)));
    if (under.some((u) => u !== el && !el.contains(u) && (u.tagName === 'IMG' || u.tagName === 'VIDEO' || u.tagName === 'PICTURE' || (u !== document.body && u !== document.documentElement && getComputedStyle(u).backgroundImage.startsWith('url('))))) return { image: true, el };
    let bg = { r: 255, g: 255, b: 255, a: 1 };
    for (const l of layers.reverse()) bg = blend(l, bg);
    return { color: bg };
  };
  const sel = (el) => { let s = el.tagName.toLowerCase(); if (el.id) s += '#' + el.id; else if (el.classList.length) s += '.' + [...el.classList].slice(0, 2).join('.'); const p = el.parentElement; return (p ? (p.classList[0] ? p.tagName.toLowerCase() + '.' + p.classList[0] : p.tagName.toLowerCase()) + ' > ' : '') + s; };
  const low = [], onImage = [];
  const seen = new Set();
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const t = walker.currentNode; const txt = t.textContent.trim(); if (txt.length < 2) continue;
    const el = t.parentElement; if (!el || seen.has(el)) continue; seen.add(el);
    const cs = getComputedStyle(el);
    if (cs.visibility === 'hidden' || cs.display === 'none' || +cs.opacity === 0) continue;
    const r = el.getBoundingClientRect(); if (r.width < 2 || r.height < 2) continue;
    const fg = parse(cs.color); if (!fg) continue;
    const size = parseFloat(cs.fontSize), bold = +cs.fontWeight >= 700;
    const need = size >= 24 || (bold && size >= 18.66) ? 3 : 4.5;
    const bg = bgOf(el);
    const item = { text: txt.slice(0, 60), selector: sel(el), color: cs.color, font_px: size, y: Math.round(r.top + scrollY) };
    if (bg.image) { if (lum(fg) > 0.6) onImage.push({ ...item, note: 'chữ sáng trên ảnh nền — kiểm tra bằng mắt' }); continue; }
    const cr = ratio(blend(fg, bg.color), bg.color);
    if (cr < need) low.push({ ...item, background: 'rgb(' + [bg.color.r, bg.color.g, bg.color.b].map(Math.round).join(',') + ')', ratio: +cr.toFixed(2), need });
  }
  low.sort((a, b) => a.ratio - b.ratio);
  return { low_contrast: low.slice(0, 60), light_text_on_image: onImage.slice(0, 30), total_low: low.length };
})()`;

export async function contrastCheck(url, widths) {
  const b = await launch();
  try {
    const out = [];
    for (const w of widths) out.push({ width: w, ...(await withPage(b, url, w, 900, (p) => p.evaluate(CONTRAST_JS))) });
    return out;
  } finally { await b.close(); }
}
