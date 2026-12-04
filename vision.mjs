// Seeing pictures on this machine, 0 token (no AI service is called). OPTIONAL add-on:
//   not installed -> ready() is false and every caller behaves as before (asks the person)
//   installed     -> kindOf(buf): "nail" | "salon" | "poster" | "other" (CLIP model, ONNX on CPU)
//                    textOf(buf): words printed on a picture (Tesseract OCR)
//                    datesIn(txt): dates written on a poster
// The add-on lives in %LOCALAPPDATA%\newzensite-mcp-vision (survives tool updates); models in
// %USERPROFILE%\.newzensite-mcp\models, downloaded once, then everything runs offline.
// Unsure answers come back as "other" so the ticket stops at "Cần bạn" instead of guessing.
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { DATA_DIR } from "./activity.mjs";

export const MODEL_DIR = join(DATA_DIR, "models");
export const ADDON_DIR = join(process.env.LOCALAPPDATA || DATA_DIR, "newzensite-mcp-vision");
export const ADDON_PKGS = { "@huggingface/transformers": "4.3.2", "tesseract.js": "7.0.0" };
const CLIP = "Xenova/clip-vit-base-patch32";

// The add-on folder first, then the tool's own node_modules (developer machine).
async function load(name) {
  for (const base of [join(ADDON_DIR, "package.json"), new URL("./package.json", import.meta.url).pathname.replace(/^\/(\w:)/, "$1")]) {
    try { const m = await import(pathToFileURL(createRequire(base).resolve(name)).href); return m.default && Object.keys(m).length <= 2 ? m.default : m; } catch {}
  }
  return null;
}
const has = (name) => [ADDON_DIR, new URL(".", import.meta.url).pathname.replace(/^\/(\w:)/, "$1")].some((d) => existsSync(join(d, "node_modules", ...name.split("/"), "package.json")));
export const installed = () => Object.keys(ADDON_PKGS).every(has);
const modelsHere = () => { try { return existsSync(join(MODEL_DIR, ...CLIP.split("/"), "onnx")) && readdirSync(MODEL_DIR).some((f) => /eng\.traineddata/.test(f)); } catch { return false; } };
export function status() {
  return { installed: installed(), models: modelsHere(), dir: ADDON_DIR, model_dir: MODEL_DIR, broken: lastError };
}
let lastError = null;
// true = pictures can be read on this machine. Never throws.
export async function ready() { if (!installed()) return false; try { await loadClip(); return true; } catch (e) { lastError = e.message; return false; } }

// Each kind is described several ways; the best line of each kind counts.
const LABELS = {
  nail: ["a close-up photo of manicured fingernails with nail polish", "a photo of nail art designs on a hand", "a photo of painted toenails, pedicure", "a photo of acrylic nails on fingers", "a photo of a hand showing long decorated nails"],
  salon: ["a photo of the inside of a nail salon with chairs and stations", "a photo of a beauty salon interior", "a photo of pedicure spa chairs in a salon", "a photo of the outside of a shop storefront with a sign", "a photo of a salon reception desk and waiting area"],
  poster: ["a promotional poster with large text and prices", "a holiday sale flyer with words", "an advertisement banner with text", "a graphic design announcement with a date", "a gift card or coupon design"],
  other: ["a selfie of a person's face", "a screenshot of a phone screen", "a photo of a printed price list menu", "a blurry dark photo", "a photo of food"],
};

let clip = null;
async function loadClip() {
  if (clip) return clip;
  const T = await load("@huggingface/transformers");
  if (!T?.AutoProcessor) throw new Error("Chưa cài bộ nhận diện ảnh.");
  mkdirSync(MODEL_DIR, { recursive: true });
  T.env.cacheDir = MODEL_DIR; T.env.allowRemoteModels = true; T.env.allowLocalModels = true;
  const [processor, vision, tokenizer, text] = await Promise.all([
    T.AutoProcessor.from_pretrained(CLIP), T.CLIPVisionModelWithProjection.from_pretrained(CLIP, { dtype: "q8" }),
    T.AutoTokenizer.from_pretrained(CLIP), T.CLIPTextModelWithProjection.from_pretrained(CLIP, { dtype: "q8" }),
  ]);
  const lines = Object.entries(LABELS).flatMap(([k, xs]) => xs.map((x) => ({ k, x })));
  const { text_embeds } = await text(tokenizer(lines.map((l) => l.x), { padding: true, truncation: true }));
  const dim = text_embeds.dims.at(-1), td = text_embeds.data;
  const textVecs = lines.map((l, i) => ({ k: l.k, v: unit(Array.from(td.slice(i * dim, (i + 1) * dim))) }));
  clip = { T, processor, vision, textVecs };
  return clip;
}
const unit = (v) => { const n = Math.hypot(...v) || 1; return v.map((x) => x / n); };

// buf: image bytes (jpg/png/webp). Returns { kind, guess, score, scores }.
export async function kindOf(buf) {
  const c = await loadClip();
  const img = await c.T.RawImage.fromBlob(new Blob([buf]));
  const { image_embeds } = await c.vision(await c.processor(img));
  const v = unit(Array.from(image_embeds.data));
  const best = {};
  for (const t of c.textVecs) { const s = 100 * t.v.reduce((a, x, i) => a + x * v[i], 0); best[t.k] = Math.max(best[t.k] ?? -1e9, s); }
  const ks = Object.keys(best), m = Math.max(...ks.map((k) => best[k])), ex = ks.map((k) => Math.exp(best[k] - m)), sum = ex.reduce((a, b) => a + b, 0);
  const scores = Object.fromEntries(ks.map((k, i) => [k, +(ex[i] / sum).toFixed(3)]));
  const top = [...ks].sort((a, b) => scores[b] - scores[a]);
  const sure = scores[top[0]] >= 0.6 && scores[top[0]] - scores[top[1]] >= 0.25; // only a clear winner counts
  return { kind: sure ? top[0] : "other", guess: top[0], score: scores[top[0]], scores };
}

let ocr = null;
export async function textOf(buf) {
  if (!ocr) {
    const Tess = await load("tesseract.js");
    if (!Tess?.createWorker) throw new Error("Chưa cài bộ đọc chữ.");
    mkdirSync(MODEL_DIR, { recursive: true });
    ocr = await Tess.createWorker("eng", 1, { cachePath: MODEL_DIR, logger: () => {} });
  }
  let input = buf; // fancy poster fonts read better larger and in grey
  try { const sharp = (await load("sharp")) || null; if (sharp) input = await (sharp.default || sharp)(buf).resize({ width: 1600 }).grayscale().normalize().png().toBuffer(); } catch {}
  const { data } = await ocr.recognize(input);
  return data.text || "";
}
export async function closeOcr() { if (ocr) { try { await ocr.terminate(); } catch {} ocr = null; } }

const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12 };
// Dates printed on a poster -> ["2026-11-26", …]. A date without a year: the year printed elsewhere on it, else the one nearest today.
export function datesIn(text, today = new Date().toISOString().slice(0, 10)) {
  const t = String(text).replace(/\s+/g, " "), out = [], y0 = Number(today.slice(0, 4));
  const years = [...t.matchAll(/\b(20\d\d)\b/g)].map((m) => Number(m[1])).filter((y) => y >= y0 - 2 && y <= y0 + 3);
  const iso = (y, mo, d) => `${y}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
  const fix = (y, mo, d) => {
    if (!(mo >= 1 && mo <= 12 && d >= 1 && d <= 31)) return;
    let yr = y ? (y < 100 ? 2000 + y : y) : null;
    if (!yr) { const c = [...new Set([...years, y0 - 1, y0, y0 + 1])].map((x) => iso(x, mo, d)); yr = Number(c.sort((a, b) => Math.abs(Date.parse(a) - Date.parse(today)) - Math.abs(Date.parse(b) - Date.parse(today)))[0].slice(0, 4)); }
    if (yr < y0 - 2 || yr > y0 + 3) return;
    out.push(iso(yr, mo, d));
  };
  for (const m of t.matchAll(/\b(jan|feb|mar|apr|may|jun|jul|aug|sept?|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?\b(?:,?\s*(\d{4}))?/gi)) fix(m[3] ? Number(m[3]) : null, MONTHS[m[1].toLowerCase()], Number(m[2]));
  for (const m of t.matchAll(/\b(\d{1,2})(?:st|nd|rd|th)?\s+(?:of\s+)?(jan|feb|mar|apr|may|jun|jul|aug|sept?|oct|nov|dec)[a-z]*\.?(?:,?\s*(\d{4}))?/gi)) fix(m[3] ? Number(m[3]) : null, MONTHS[m[2].toLowerCase()], Number(m[1]));
  for (const m of t.matchAll(/(?<![\d$.])(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?(?![\d%])/g)) fix(m[3] ? Number(m[3]) : null, Number(m[1]), Number(m[2]));
  return [...new Set(out)].sort();
}
