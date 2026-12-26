#!/usr/bin/env node
// Fetches one-to-three real, freely licensed photos per catalog model from
// Wikimedia Commons, converts them to WebP (400 and 800 px wide) and writes
// assets/items/manifest.json plus CREDITS.md.
//
// Usage: node tools/images/fetch-images.mjs [--set=clothing] [--retry-misses] [--credits-only] [--only=<slug|garment type>]
//
// --set=clothing fetches garment photos into assets/items/clothing-<type>-<n>-<w>.webp from two sources:
//   1. searches per garment type (tools/catalog/clothing.json photoTypes), and
//   2. exact Commons titles pinned in photoCuration ("pin": true): hand-approved files that are fetched
//      by title, with no search and no title heuristics (the licence check still applies).
// Only photos listed in photoCuration are kept, with their real color name, sleeve and the templates they
// can illustrate; the manifest, the files and CREDITS.md are generated and never edited by hand.
//
// tools/catalog/photo-rejects.json lists Commons titles that never come back (a photo that does not show
// the product); the model fetch drops them from the manifest and skips them in searches.
//
// Resumable and idempotent: models already in the manifest (with their files on
// disk) are skipped, models that already failed are listed in misses.json and
// skipped unless --retry-misses is passed.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const MODELS_FILE = path.join(ROOT, 'tools', 'catalog', 'models.json');
const OUT_DIR = path.join(ROOT, 'assets', 'items');
const MANIFEST_FILE = path.join(OUT_DIR, 'manifest.json');
const MISSES_FILE = path.join(OUT_DIR, 'misses.json');
const CREDITS_FILE = path.join(ROOT, 'CREDITS.md');
const CLOTHING_FILE = path.join(ROOT, 'tools', 'catalog', 'clothing.json');
const REJECTS_FILE = path.join(ROOT, 'tools', 'catalog', 'photo-rejects.json');
const CUTOUTS_FILE = path.join(ROOT, 'tools', 'catalog', 'cutouts.json');
const CLOTHING_PREFIX = 'clothing-'; // manifest keys for garment photos: clothing-<photoType>
const MAX_PER_CLOTHING_TYPE = 8;
const MAX_PER_FAMILY = 3;

const API = 'https://commons.wikimedia.org/w/api.php';
const USER_AGENT = 'RelevoSeedBot/0.1 (https://github.com/JbryanH187/2V-second-chance-server)';
const MIN_INTERVAL_MS = 600; // < 2 requests per second, API and downloads included
const MAX_PER_MODEL = 3;
const WIDTHS = [400, 800];
const WEBP_QUALITY = 74;
const MIN_ORIGINAL_WIDTH = 500;
const ALLOWED_MIME = new Set(['image/jpeg', 'image/png', 'image/webp']);
const BAD_TITLE = /\.svg|logo|icon|diagram|screenshot|captura|schematic|render|\bmap\b|poster|box ?art|advert|packaging|teardown|imitation|fake|counterfeit|exploded|lens group|motherboard|\bchip\b|\bsensor\b|battery|innenleben|mapillary|street|wikipedia|devtools|blisk|@|\\bmlb\\b|\\bssd\\b|\\bamd\\b|repair|inside|interior|ethernet|\\bport\\b|\\bvs\\b|comparison|size comp|\\bbroken\\b|cracked|wordmark/i;
// Variant words that change the model: a title with one of them is rejected if the model lacks it.
const VARIANT_WORDS = ['pro', 'max', 'mini', 'plus', 'ultra', 'lite', 'slim', 'digital', 'oled', 'air', 'se', 'fe', 'xl'];

const args = process.argv.slice(2);
const RETRY_MISSES = args.includes('--retry-misses');
const CREDITS_ONLY = args.includes('--credits-only');
const ONLY = args.find((a) => a.startsWith('--only='))?.slice(7);
const SET = args.find((a) => a.startsWith('--set='))?.slice(6) ?? 'models';
if (!['models', 'clothing'].includes(SET)) throw new Error(`Unknown --set=${SET} (use models or clothing)`);

const readJson = (file, fallback) => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : fallback);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let lastRequestAt = 0;
let downloads = 0;
let apiCalls = 0;

async function throttledFetch(url, asBuffer = false) {
  for (let attempt = 1; attempt <= 6; attempt++) {
    const wait = lastRequestAt + MIN_INTERVAL_MS - Date.now();
    if (wait > 0) await sleep(wait);
    lastRequestAt = Date.now();
    let res;
    try {
      res = await fetch(url, { headers: { 'User-Agent': USER_AGENT, 'Api-User-Agent': USER_AGENT } });
    } catch (err) {
      if (attempt === 6) throw err;
      await sleep(2000 * attempt);
      continue;
    }
    if (res.status === 429 || res.status >= 500) {
      const retryAfter = Number(res.headers.get('retry-after'));
      const backoff = retryAfter > 0 ? retryAfter * 1000 : 3000 * 2 ** (attempt - 1);
      console.warn(`  HTTP ${res.status}, retrying in ${Math.round(backoff / 1000)}s (attempt ${attempt})`);
      await sleep(backoff);
      continue;
    }
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
    return asBuffer ? Buffer.from(await res.arrayBuffer()) : res.json();
  }
  throw new Error(`Too many retries for ${url}`);
}

const decodeEntities = (s) =>
  s
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;|&#039;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&');
const stripHtml = (s) => decodeEntities(String(s ?? '').replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();

const norm = (s) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
const squash = (s) => norm(s).replace(/[^a-z0-9]+/g, '');
const tokens = (s) => norm(s).split(/[^a-z0-9]+/).filter(Boolean);

// Allowed: CC0, public domain, CC BY, CC BY-SA. Rejected: NC, ND, GFDL-only, fair use, unknown.
function licenseOk(meta) {
  const short = stripHtml(meta.LicenseShortName?.value ?? '');
  if (meta.NonFree?.value === 'true' || /\b(nc|nd)\b|-nc|-nd/i.test(short)) return null;
  if (/^(CC0|Public domain|PD\b|CC BY(-SA)? \d)/i.test(short)) {
    return { license: short, licenseUrl: stripHtml(meta.LicenseUrl?.value ?? '') || null };
  }
  return null;
}

// Product-line names that stand in for the brand in photo titles ("iPhone 13" instead of "Apple iPhone 13").
const BRAND_ALIASES = {
  apple: ['iphone', 'ipad', 'macbook', 'airpods', 'homepod', 'earpods', 'imac'],
  sony: ['playstation', 'xperia', 'dualsense', 'dualshock', 'ps4', 'ps5', 'cybershot', 'alpha', 'ilce'],
  microsoft: ['xbox', 'surface', 'kinect'],
  nintendo: ['switch', 'wii', 'gameboy'],
  samsung: ['galaxy'],
  amazon: ['kindle', 'echo', 'fire'],
  google: ['pixel', 'nexus', 'nest'],
  meta: ['oculus', 'quest'],
  valve: ['steam'],
  xiaomi: ['redmi', 'poco', 'miband'],
  lenovo: ['thinkpad', 'ideapad', 'legion'],
  hp: ['hewlett', 'elitebook', 'probook', 'zbook', 'spectre', 'omen', 'envy'],
  dell: ['xps', 'latitude', 'inspiron', 'precision'],
  asus: ['zenbook', 'vivobook', 'rog', 'eee'],
  canon: ['eos', 'powershot'],
  fujifilm: ['fuji', 'instax'],
  gopro: ['hero'],
  dji: ['mavic', 'osmo', 'phantom'],
  nespresso: ['vertuo'],
  irobot: ['roomba', 'braava'],
  philips: ['sonicare', 'senseo'],
};

// The photo title has to plausibly be the model: after dropping dates, the brand (or a product-line
// alias) must appear, the model tokens must appear contiguously ("13" must not match a date or
// "iPad Mini 6 - 4"), and no extra variant word (Pro, Max, Mini...) may appear that the model lacks.
function titleMatches(title, model) {
  const clean = title.replace(/^File:/, '').replace(/\d{4}-\d{2}-\d{2}/g, ' ');
  const titleTokens = tokens(clean);
  const modelTokens = tokens(model.model);
  const set = new Set(titleTokens);
  const brandKey = squash(model.brand);
  const brandWords = [brandKey, ...(BRAND_ALIASES[brandKey] ?? [])];
  if (!brandWords.some((w) => set.has(w) || (w.length >= 5 && titleTokens.some((t) => t.startsWith(w))))) return false;
  // Contiguous model phrase, not followed by a generation marker the model lacks ("Switch 2", "R6 Mark III").
  const phrase = new RegExp('(?:^|[^a-z0-9])' + modelTokens.join('[^a-z0-9]+') + '(?![a-z0-9])(.*)', 'g');
  let found = [...norm(clean).matchAll(phrase)].some((m) => !/^ +(\d+|ii|iii|iv|mark|gen)\b/.test(m[1]));
  if (!found) {
    // Glued spellings such as "WH1000XM4" or "GalaxyS21".
    const glued = squash(model.model);
    found = glued.length >= 4 && /\d/.test(glued) && titleTokens.some((t) => t === glued || t.endsWith(glued));
  }
  if (!found) return false;
  for (const v of VARIANT_WORDS) {
    if (set.has(v) && !modelTokens.includes(v)) return false;
  }
  return true;
}

async function search(query) {
  const params = new URLSearchParams({
    action: 'query',
    format: 'json',
    formatversion: '2',
    generator: 'search',
    gsrnamespace: '6',
    gsrlimit: '30',
    gsrsearch: query,
    prop: 'imageinfo',
    iiprop: 'url|extmetadata|mime|size',
    iiurlwidth: '800',
  });
  let data;
  for (let attempt = 1; attempt <= 6; attempt++) {
    apiCalls++;
    data = await throttledFetch(`${API}?${params}`);
    // CirrusSearch sometimes answers 200 with a "too busy" error; back off and retry.
    if (!data?.error || !/busy|overload|timeout/i.test(`${data.error.code} ${data.error.info}`)) break;
    console.warn(`  search busy, retrying (attempt ${attempt})`);
    await sleep(4000 * attempt);
  }
  const pages = data?.query?.pages ?? [];
  return pages.sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
}

function candidatesFor(model, pages, usedTitles) {
  const out = [];
  for (const page of pages) {
    const info = page.imageinfo?.[0];
    if (!info || usedTitles.has(page.title)) continue;
    if (BAD_TITLE.test(page.title) || !ALLOWED_MIME.has(info.mime)) continue;
    if ((info.width ?? 0) < MIN_ORIGINAL_WIDTH) continue;
    if (!titleMatches(page.title, model)) continue;
    const lic = licenseOk(info.extmetadata ?? {});
    if (!lic) continue;
    const author = stripHtml(info.extmetadata?.Artist?.value) || 'Autor desconocido';
    out.push({
      title: page.title.replace(/^File:/, ''),
      commonsTitle: page.title,
      thumbUrl: info.thumburl || info.url,
      author,
      ...lic,
      sourceUrl: info.descriptionurl || `https://commons.wikimedia.org/wiki/${encodeURIComponent(page.title.replace(/ /g, '_'))}`,
    });
  }
  return out;
}

function queryVariants(model) {
  // Commons search is AND-based on title and description text, so the bare model name often
  // finds more than brand + model. Original query first, then two refinements.
  const list = [model.wikimediaQuery, model.model, `${model.brand} ${model.model}`];
  return [...new Set(list)];
}

async function saveImages(slug, picks) {
  const entries = [];
  let n = 0;
  for (const pick of picks) {
    let buf;
    try {
      buf = await throttledFetch(pick.thumbUrl, true);
      downloads++;
      n++;
      const files = {};
      for (const w of WIDTHS) {
        const name = `${slug}-${n}-${w}.webp`;
        await sharp(buf).rotate().resize({ width: w, withoutEnlargement: true }).webp({ quality: WEBP_QUALITY }).toFile(path.join(OUT_DIR, name));
        files[`file${w}`] = name;
      }
      entries.push({
        ...files,
        title: pick.title,
        author: pick.author,
        license: pick.license,
        licenseUrl: pick.licenseUrl,
        sourceUrl: pick.sourceUrl,
        _commonsTitle: pick.commonsTitle,
      });
    } catch (err) {
      n--;
      console.warn(`  skipped ${pick.title}: ${err.message}`);
    }
  }
  return entries;
}

function writeCredits(models, manifest, clothing = readJson(CLOTHING_FILE, null)) {
  const bySlug = new Map(models.map((m) => [m.slug, m]));
  const lines = [];
  let count = 0;
  for (const m of models) {
    for (const e of manifest[m.slug] ?? []) {
      const lic = e.licenseUrl ? `[${e.license}](${e.licenseUrl})` : e.license;
      lines.push(`- **${m.brand} ${m.model}**: «${e.title}» por ${e.author.replace(/\|/g, '/')}, licencia ${lic}. [Fuente](${e.sourceUrl.replace(/\)/g, '%29')})`);
      count++;
    }
  }
  void bySlug;
  const modelCount = Object.entries(manifest).filter(([k, v]) => !k.startsWith(CLOTHING_PREFIX) && v.length).length;
  // Garment photos (generic, by garment type) come after the model photos.
  let garments = 0;
  for (const key of Object.keys(manifest).filter((k) => k.startsWith(CLOTHING_PREFIX)).sort()) {
    const label = clothing?.photoTypes?.[key.slice(CLOTHING_PREFIX.length)]?.label ?? key;
    for (const e of manifest[key]) {
      const lic = e.licenseUrl ? `[${e.license}](${e.licenseUrl})` : e.license;
      lines.push(`- **Ropa (${label})**: «${e.title}» por ${e.author.replace(/\|/g, '/')}, licencia ${lic}. [Fuente](${e.sourceUrl.replace(/\)/g, '%29')})`);
      garments++;
    }
  }
  const header = `# Créditos de las fotografías

Las fotografías de los anuncios provienen de [Wikimedia Commons](https://commons.wikimedia.org/) y se usan bajo sus licencias libres (CC0, dominio público, CC BY y CC BY-SA). Cada imagen se redimensionó y se convirtió a WebP; no se alteró su contenido.

Las fotos **representan el modelo** del producto, no la unidad exacta que se vende en cada anuncio. En la ropa, cada foto es de una prenda real (casi todas de museos) y solo ilustra anuncios de la misma prenda, el mismo color y el mismo largo de manga; un modelo sin foto se muestra con su nombre en tipografía, nunca con una silueta.

Total: ${count + garments} fotografías: ${count} de ${modelCount} modelos de electrónica y hogar, y ${garments} genéricas de prendas (ropa). Archivo generado por \`tools/images/fetch-images.mjs\`; no se edita a mano.

`;
  fs.writeFileSync(CREDITS_FILE, header + lines.join('\n') + '\n');
  console.log(`CREDITS.md written (${count + garments} images).`);
}

// Removes generated image files that no manifest entry references (leftovers from dropped entries).
function pruneOrphans(manifest) {
  const keep = new Set(['manifest.json', 'misses.json']);
  for (const entries of Object.values(manifest)) for (const e of entries) { keep.add(e.file400); keep.add(e.file800); }
  let removed = 0;
  for (const f of fs.readdirSync(OUT_DIR)) {
    if (f.endsWith('.webp') && !keep.has(f)) {
      fs.unlinkSync(path.join(OUT_DIR, f));
      removed++;
    }
  }
  if (removed) console.log(`Pruned ${removed} orphaned file(s).`);
}

// --- Clothing set (S11) ------------------------------------------------------------------------

const srgbToLinear = (c) => ((c /= 255) <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
function rgbToLab([r, g, b]) {
  const [R, G, B] = [r, g, b].map(srgbToLinear);
  const x = (0.4124564 * R + 0.3575761 * G + 0.1804375 * B) / 0.95047;
  const y = 0.2126729 * R + 0.7151522 * G + 0.072175 * B;
  const z = (0.0193339 * R + 0.119192 * G + 0.9503041 * B) / 1.08883;
  const f = (t) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
  return [116 * f(y) - 16, 500 * (f(x) - f(y)), 200 * (f(y) - f(z))];
}
const hexToRgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));

// Nearest palette color (CIE76) for an RGB value; the palette comes from clothing.json.
function nearestColor(rgb, palette) {
  const lab = rgbToLab(rgb);
  let best = null;
  for (const c of palette) {
    const d = rgbToLab(hexToRgb(c.hex)).reduce((acc, v, i) => acc + (v - lab[i]) ** 2, 0);
    if (!best || d < best.d) best = { ...c, d };
  }
  return best;
}

// Dominant color of the central part of the photo (garments are usually centered), mapped to the palette.
async function dominantColor(buf, palette) {
  const base = await sharp(buf).rotate().resize({ width: 400, withoutEnlargement: true }).toBuffer();
  const { width, height } = await sharp(base).metadata();
  const region = {
    left: Math.round(width * 0.25),
    top: Math.round(height * 0.2),
    width: Math.round(width * 0.5),
    height: Math.round(height * 0.6),
  };
  const { dominant } = await sharp(base).extract(region).stats();
  return nearestColor([dominant.r, dominant.g, dominant.b], palette);
}

// Keeps only the photos approved in clothing.json photoCuration (a manual visual review: searches also
// return people, mannequins, signs and paintings) and sets their real color name, hex and family.
// The garment type a photo may illustrate goes in `garment`; `brands` is the label the picture shows.
function applyCuration(rawManifest, clothing) {
  const cur = clothing.photoCuration;
  if (!cur) return;
  const byName = new Map(clothing.colors.map((c) => [c.name, c]));
  for (const key of Object.keys(rawManifest).filter((k) => k.startsWith(CLOTHING_PREFIX))) {
    const kept = [];
    for (const e of rawManifest[key]) {
      const c = cur[e.title];
      if (!c) continue;
      const color = byName.get(c.color);
      if (!color) throw new Error(`photoCuration: unknown color ${c.color}`);
      kept.push({ ...e, garment: c.type, ...(c.sleeve ? { sleeve: c.sleeve } : {}), ...(c.templates ? { templates: c.templates } : {}), ...(c.brands ? { brands: c.brands } : {}), colorName: color.name, colorHex: color.hex, colorFamily: color.family });
    }
    if (kept.length) rawManifest[key] = kept;
    else delete rawManifest[key];
  }
}

// --- Pinned photos ---------------------------------------------------------------------------------
// photoCuration entries with "pin": true name an exact Commons title that was approved by hand. They are
// fetched by title (one API call per 20 titles), never searched: only the licence, the MIME type and the
// existence of the file are checked, and a failure aborts the run instead of falling back to a search.

const filesExist = (e) => fs.existsSync(path.join(OUT_DIR, e.file400)) && fs.existsSync(path.join(OUT_DIR, e.file800));

async function fetchPinned(rawManifest, clothing) {
  const pins = Object.entries(clothing.photoCuration ?? {}).filter(([, c]) => c.pin && (!ONLY || c.type === ONLY));
  const have = new Set();
  for (const entries of Object.values(rawManifest)) for (const e of entries) if (filesExist(e)) have.add(e.title);
  const todo = pins.filter(([title]) => !have.has(title));
  for (let i = 0; i < todo.length; i += 20) {
    const batch = todo.slice(i, i + 20);
    const params = new URLSearchParams({
      action: 'query',
      format: 'json',
      formatversion: '2',
      prop: 'imageinfo',
      iiprop: 'url|extmetadata|mime|size',
      iiurlwidth: '800',
      titles: batch.map(([title]) => `File:${title}`).join('|'),
    });
    apiCalls++;
    const data = await throttledFetch(`${API}?${params}`);
    const renamed = new Map((data?.query?.normalized ?? []).map((n) => [n.from, n.to]));
    const pages = new Map((data?.query?.pages ?? []).map((p) => [p.title, p]));
    for (const [title, cfg] of batch) {
      const wanted = `File:${title}`;
      const page = pages.get(renamed.get(wanted) ?? wanted);
      const info = page?.imageinfo?.[0];
      if (!info) throw new Error(`Pinned photo not found on Commons: ${title}`);
      if (!ALLOWED_MIME.has(info.mime)) throw new Error(`Pinned photo has an unsupported type (${info.mime}): ${title}`);
      const lic = licenseOk(info.extmetadata ?? {});
      if (!lic) throw new Error(`Pinned photo has no accepted licence: ${title}`);
      const buf = await throttledFetch(info.thumburl || info.url, true);
      downloads++;
      const key = `${CLOTHING_PREFIX}${cfg.type}`;
      const list = (rawManifest[key] ?? []).filter((e) => e.title !== title); // a stale entry whose files vanished
      const next = Math.max(0, ...list.map((e) => Number(/-(\d+)-400\.webp$/.exec(e.file400)?.[1] ?? 0))) + 1;
      const files = {};
      for (const w of WIDTHS) {
        const name = `${key}-${next}-${w}.webp`;
        await sharp(buf).rotate().resize({ width: w, withoutEnlargement: true }).webp({ quality: WEBP_QUALITY }).toFile(path.join(OUT_DIR, name));
        files[`file${w}`] = name;
      }
      list.push({
        ...files,
        title,
        author: stripHtml(info.extmetadata?.Artist?.value) || 'Autor desconocido',
        ...lic,
        sourceUrl: info.descriptionurl || `https://commons.wikimedia.org/wiki/${encodeURIComponent(wanted.replace(/ /g, '_'))}`,
      });
      rawManifest[key] = list;
      console.log(`pinned ${key}-${next}: ${title}`);
    }
  }
}

// A photo works as a cut-out (it gets the warm lamp in the web, see web/src/lib/image.ts) when its
// background is white or nearly: sampling every 4 px along the four borders of the 400 px file, at least
// 86 % of the samples have all three channels above 236. Transparent pixels count as white.
async function isCutout(file) {
  const { data, info } = await sharp(file).flatten({ background: '#ffffff' }).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const { width, height, channels } = info;
  let white = 0;
  let total = 0;
  const sample = (x, y) => {
    const at = (y * width + x) * channels;
    total++;
    if (data[at] > 236 && data[at + 1] > 236 && data[at + 2] > 236) white++;
  };
  for (let x = 0; x < width; x += 4) { sample(x, 0); sample(x, height - 1); }
  for (let y = 0; y < height; y += 4) { sample(0, y); sample(width - 1, y); }
  return total > 0 && white / total >= 0.86;
}

// Adds the garment photos that qualify to tools/catalog/cutouts.json (base names, never removes one). The client keeps
// a copy of that list in src/lib/cutouts.json.
async function syncCutouts(manifest) {
  const list = readJson(CUTOUTS_FILE, []);
  const known = new Set(list);
  const added = [];
  for (const key of Object.keys(manifest).filter((k) => k.startsWith(CLOTHING_PREFIX))) {
    for (const e of manifest[key]) {
      const base = e.file400.replace(/-400\.webp$/, '');
      if (known.has(base) || !fs.existsSync(path.join(OUT_DIR, e.file400))) continue;
      if (await isCutout(path.join(OUT_DIR, e.file400))) added.push(base);
    }
  }
  if (!added.length) return;
  fs.writeFileSync(CUTOUTS_FILE, JSON.stringify([...list, ...added]));
  console.log(`cutouts.json: added ${added.join(', ')}`);
}

async function fetchClothing(rawManifest, usedTitles) {
  const clothing = readJson(CLOTHING_FILE, null);
  if (!clothing) throw new Error(`Missing ${CLOTHING_FILE}`);
  for (const entries of Object.values(rawManifest)) for (const e of entries) usedTitles.add(`File:${e.title}`);
  const persist = () => {
    const ordered = {};
    const models = readJson(MODELS_FILE, []);
    for (const m of models) if (rawManifest[m.slug]) ordered[m.slug] = rawManifest[m.slug];
    for (const key of Object.keys(rawManifest).sort()) if (key.startsWith(CLOTHING_PREFIX)) ordered[key] = rawManifest[key];
    fs.writeFileSync(MANIFEST_FILE, JSON.stringify(ordered, null, 2) + '\n');
  };

  await fetchPinned(rawManifest, clothing);
  persist();

  for (const [type, cfg] of Object.entries(clothing.photoTypes)) {
    if (ONLY && type !== ONLY) continue;
    if (!cfg.queries?.length) continue; // pinned-only garment type: nothing to search
    const key = `${CLOTHING_PREFIX}${type}`;
    const done = rawManifest[key];
    if (clothing.photoCuration && !done?.length && Object.keys(rawManifest).some((k) => k.startsWith(CLOTHING_PREFIX))) continue;
    if (done?.length && done.every((e) => fs.existsSync(path.join(OUT_DIR, e.file400)) && fs.existsSync(path.join(OUT_DIR, e.file800)))) continue;

    const titleOk = new RegExp(cfg.titleMatch, 'i');
    const rejected = new RegExp(cfg.reject, 'i');
    const byFamily = {};
    const entries = [];
    let attempts = 0;
    for (const q of cfg.queries) {
      if (entries.length >= MAX_PER_CLOTHING_TYPE) break;
      let pages;
      try {
        pages = await search(q);
      } catch (err) {
        console.warn(`  search failed for "${q}": ${err.message}`);
        continue;
      }
      for (const page of pages) {
        if (entries.length >= MAX_PER_CLOTHING_TYPE || attempts >= 24) break;
        const info = page.imageinfo?.[0];
        if (!info || usedTitles.has(page.title)) continue;
        if (BAD_TITLE.test(page.title) || rejected.test(page.title) || !titleOk.test(page.title)) continue;
        if (!ALLOWED_MIME.has(info.mime) || (info.width ?? 0) < MIN_ORIGINAL_WIDTH) continue;
        const lic = licenseOk(info.extmetadata ?? {});
        if (!lic) continue;
        attempts++;
        let buf;
        let color;
        try {
          buf = await throttledFetch(info.thumburl || info.url, true);
          downloads++;
          color = await dominantColor(buf, clothing.colors);
        } catch (err) {
          console.warn(`  skipped ${page.title}: ${err.message}`);
          continue;
        }
        if ((byFamily[color.family] ?? 0) >= MAX_PER_FAMILY) continue;
        byFamily[color.family] = (byFamily[color.family] ?? 0) + 1;
        usedTitles.add(page.title);
        const n = entries.length + 1;
        const files = {};
        for (const w of WIDTHS) {
          const name = `${CLOTHING_PREFIX}${type}-${n}-${w}.webp`;
          await sharp(buf).rotate().resize({ width: w, withoutEnlargement: true }).webp({ quality: WEBP_QUALITY }).toFile(path.join(OUT_DIR, name));
          files[`file${w}`] = name;
        }
        entries.push({
          ...files,
          title: page.title.replace(/^File:/, ''),
          author: stripHtml(info.extmetadata?.Artist?.value) || 'Autor desconocido',
          ...lic,
          sourceUrl: info.descriptionurl || `https://commons.wikimedia.org/wiki/${encodeURIComponent(page.title.replace(/ /g, '_'))}`,
          colorHex: color.hex,
          colorFamily: color.family,
        });
      }
    }
    console.log(`${key}: ${entries.length} image(s) (${Object.entries(byFamily).map(([f, c]) => `${f}:${c}`).join(' ')})`);
    if (entries.length) rawManifest[key] = entries;
    else delete rawManifest[key];
    persist();
  }

  applyCuration(rawManifest, clothing);
  persist();
  const manifest = readJson(MANIFEST_FILE, {});
  pruneOrphans(manifest);
  await syncCutouts(manifest);
  writeCredits(readJson(MODELS_FILE, []), manifest, clothing);
  console.log(`Done. New downloads: ${downloads}. API calls: ${apiCalls}.`);
}

async function main() {
  const models = readJson(MODELS_FILE, null);
  if (!models) throw new Error(`Missing ${MODELS_FILE}`);
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const rawManifest = readJson(MANIFEST_FILE, {});
  const misses = new Set(readJson(MISSES_FILE, []));
  const usedTitles = new Set();
  if (SET === 'clothing') {
    await fetchClothing(rawManifest, usedTitles);
    return;
  }
  const bySlug = new Map(models.map((m) => [m.slug, m]));
  // Re-validate stored entries against the current rules; a model with a bad entry is refetched.
  for (const [slug, entries] of Object.entries(rawManifest)) {
    if (slug.startsWith(CLOTHING_PREFIX)) continue; // garment photos are managed by --set=clothing
    const m = bySlug.get(slug);
    if (!m || entries.some((e) => BAD_TITLE.test(e.title) || !titleMatches(e.title, m))) delete rawManifest[slug];
  }
  // Photos that plainly do not show the product (tools/catalog/photo-rejects.json: title -> reason) are
  // dropped from the manifest and never come back. A model left with no photo becomes a miss (the seed then
  // shows its name in type) instead of being searched again.
  const rejects = readJson(REJECTS_FILE, {});
  if (!CREDITS_ONLY) {
    for (const [slug, entries] of Object.entries(rawManifest)) {
      if (slug.startsWith(CLOTHING_PREFIX)) continue;
      const kept = entries.filter((e) => !(e.title in rejects));
      if (kept.length === entries.length) continue;
      if (kept.length) rawManifest[slug] = kept;
      else {
        delete rawManifest[slug];
        misses.add(slug);
      }
    }
  }
  // The manifest keeps the Commons title as `title` without the "File:" prefix.
  for (const entries of Object.values(rawManifest)) for (const e of entries) usedTitles.add(`File:${e.title}`);
  for (const title of Object.keys(rejects)) usedTitles.add(`File:${title}`);

  const persist = () => {
    const ordered = {};
    for (const m of models) if (rawManifest[m.slug]) ordered[m.slug] = rawManifest[m.slug];
    for (const key of Object.keys(rawManifest).sort()) if (key.startsWith(CLOTHING_PREFIX)) ordered[key] = rawManifest[key];
    fs.writeFileSync(MANIFEST_FILE, JSON.stringify(ordered, null, 2) + '\n');
    const known = new Set(models.map((m) => m.slug));
    fs.writeFileSync(MISSES_FILE, JSON.stringify([...misses].filter((x) => known.has(x)).sort(), null, 2) + '\n');
  };

  if (!CREDITS_ONLY) {
    let i = 0;
    for (const model of models) {
      i++;
      if (ONLY && model.slug !== ONLY) continue;
      const done = rawManifest[model.slug];
      if (done?.length && done.every((e) => fs.existsSync(path.join(OUT_DIR, e.file400)) && fs.existsSync(path.join(OUT_DIR, e.file800)))) continue;
      if (misses.has(model.slug) && !RETRY_MISSES) continue;

      const picks = [];
      for (const q of queryVariants(model)) {
        let pages;
        try {
          pages = await search(q);
        } catch (err) {
          console.warn(`  search failed for "${q}": ${err.message}`);
          continue;
        }
        for (const c of candidatesFor(model, pages, usedTitles)) {
          if (picks.length < MAX_PER_MODEL && !picks.some((p) => p.commonsTitle === c.commonsTitle)) picks.push(c);
        }
        if (picks.length >= MAX_PER_MODEL) break;
      }
      if (picks.length === 0) {
        console.log(`[${i}/${models.length}] ${model.slug}: NO IMAGE`);
        misses.add(model.slug);
        persist();
        continue;
      }
      for (const p of picks) usedTitles.add(p.commonsTitle);
      const entries = await saveImages(model.slug, picks);
      if (entries.length === 0) {
        misses.add(model.slug);
        console.log(`[${i}/${models.length}] ${model.slug}: NO IMAGE (download failed)`);
      } else {
        misses.delete(model.slug);
        rawManifest[model.slug] = entries.map(({ _commonsTitle, ...rest }) => rest);
        console.log(`[${i}/${models.length}] ${model.slug}: ${entries.length} image(s)`);
      }
      persist();
    }
    persist();
  }

  const manifest = readJson(MANIFEST_FILE, {});
  pruneOrphans(manifest);
  writeCredits(models, manifest);
  const withImg = models.filter((m) => manifest[m.slug]?.length).length;
  console.log(`Done. Models with image: ${withImg}/${models.length}. New downloads: ${downloads}. API calls: ${apiCalls}.`);
  const without = models.filter((m) => !manifest[m.slug]?.length).map((m) => m.slug);
  if (without.length) console.log(`Without image (${without.length}): ${without.join(', ')}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
