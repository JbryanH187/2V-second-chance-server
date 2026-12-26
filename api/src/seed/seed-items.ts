import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { DataSource } from "typeorm";
import { createDataSource } from "../db/data-source.ts";
import { ItemEntity, UserEntity, type ItemRecord } from "../db/entities.ts";
import { SEED_USERS, seedUsers } from "../db/seed-users.ts";
import { noteFits, type NoteContext, type NoteProduct } from "./note-fit.ts";

// Deterministic generator of the 1,000 demo listings (S6, S11, D8, D12, 2V T3):
// 750 refurbished electronics/home items (proportional to tools/catalog/models.json) and 250
// clothing items (tools/catalog/clothing.json). Same input files -> identical rows, including UUIDs.
//
// No listing ever points at a drawn silhouette: a product without a photo has image_path NULL (the web
// shows its name in type). Every garment takes its picture first and everything the picture shows
// (template, colour, sleeve, brand) from the picture's curation, so photo and text cannot disagree.

const SEED = 20261224;
const ANCHOR = Date.parse("2026-12-24T12:00:00Z");
const DAY_MS = 86_400_000;
const TOTAL = 1000;
const CLOTHING_COUNT = 250;
const ELECTRONICS_COUNT = TOTAL - CLOTHING_COUNT;
const CURRENT_YEAR = 2026;
/** Two published garments with the same picture are never closer than this many results of the recent order. */
export const PHOTO_GAP = 24;
type Grade = "like_new" | "very_good" | "good";
type Status = "draft" | "published" | "paused" | "reserved" | "sold";
type Rng = () => number;

const GRADE_WEIGHTS: Array<[Grade, number]> = [
  ["like_new", 30],
  ["very_good", 45],
  ["good", 25],
];
const GRADE_LABEL: Record<Grade, string> = { like_new: "Como nuevo", very_good: "Muy bueno", good: "Bueno" };
// Discount range below the new price per grade (S6: 20-45 %).
const DISCOUNT: Record<Grade, [number, number]> = {
  like_new: [0.2, 0.28],
  very_good: [0.28, 0.36],
  good: [0.36, 0.45],
};
const BATTERY: Record<Grade, [number, number]> = { like_new: [92, 100], very_good: [86, 92], good: [80, 86] };

const SELLERS: Array<[string, number]> = [
  ["vendedor", 70],
  ["comprador", 15],
  ["comprador2", 15],
];
const CITIES: Array<[string, number]> = [
  ["Culiacán", 24],
  ["Mazatlán", 14],
  ["Ciudad de México", 14],
  ["Guadalajara", 12],
  ["Monterrey", 12],
  ["La Paz", 6],
  ["Hermosillo", 6],
  ["Tijuana", 3],
  ["Puebla", 3],
  ["Querétaro", 3],
  ["Mérida", 3],
];
const STATUS_QUOTAS: Array<[Status, number]> = [
  ["published", 850],
  ["draft", 40],
  ["paused", 40],
  ["reserved", 40],
  ["sold", 30],
];

// ---------- catalog input types ----------

interface ModelRecord {
  slug: string;
  category: string;
  brand: string;
  model: string;
  releaseYear: number;
  newPriceMxn: number;
}
interface ManifestEntry {
  file400: string;
  file800: string;
  title?: string;
  author: string;
  license: string;
  colorName?: string;
  colorFamily?: string;
  garment?: string;
  sleeve?: string;
  templates?: string[];
  brands?: string[];
}
interface WearNotes {
  grades: Record<Grade, Record<string, string[] | string>>;
}
interface ClothingTemplate {
  id: string;
  model: string;
  kind: "shirt-long" | "shirt-short" | "jacket" | "hoodie";
  material: string;
  sleeve: "long" | "short";
  occasion: "sea" | "trail" | "ranch" | "city";
  fits: Array<"men" | "women" | "unisex">;
  techFeatures: string[];
  newPriceMxn: [number, number];
  /** Garment-specific wear notes: only what the picture cannot contradict. */
  notes?: string[];
  weight: number;
}
interface ClothingCatalog {
  colors: Array<{ name: string; hex: string; family: "sea" | "desert" | "sunset" | "neutral" }>;
  sizeWeights: Record<string, number>;
  kindQuota: { shirt: number; jacket: number; hoodie: number };
  wearNotes: Record<Grade, string[]>;
  techNotes: Record<string, string>;
  closings: string[];
  templates: ClothingTemplate[];
}

export interface SeedItem {
  id: string;
  seller: string;
  title: string;
  description: string;
  category: string;
  brand: string;
  model: string;
  condition: Grade;
  priceCents: number;
  originalPriceCents: number;
  city: string;
  status: Status;
  reservedBy: string | null;
  reservedAt: string | null;
  imagePath: string | null;
  imageCredit: string | null;
  publishedAt: string | null;
  size: string | null;
  fit: string | null;
  color: string | null;
  material: string | null;
  occasion: string | null;
  sleeve: string | null;
  colorFamily: string | null;
  techFeatures: string[];
  createdAt: string;
  updatedAt: string;
}

// ---------- deterministic helpers ----------

/** mulberry32: small seeded PRNG, 32-bit state. */
export function mulberry32(seed: number): Rng {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(rng: Rng, list: readonly T[]): T {
  const v = list[Math.floor(rng() * list.length)];
  if (v === undefined) throw new Error("pick() from an empty list");
  return v;
}

function weighted<T>(rng: Rng, list: ReadonlyArray<readonly [T, number]>): T {
  const total = list.reduce((s, [, w]) => s + w, 0);
  let r = rng() * total;
  for (const [v, w] of list) {
    r -= w;
    if (r < 0) return v;
  }
  const last = list[list.length - 1];
  if (!last) throw new Error("weighted() from an empty list");
  return last[0];
}

function shuffle<T>(rng: Rng, list: readonly T[]): T[] {
  const out = [...list];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [out[i], out[j]] = [out[j] as T, out[i] as T];
  }
  return out;
}

function between(rng: Rng, lo: number, hi: number): number {
  return lo + rng() * (hi - lo);
}

function intBetween(rng: Rng, lo: number, hi: number): number {
  return Math.floor(between(rng, lo, hi + 1));
}

function uuid(rng: Rng): string {
  const b = Array.from({ length: 16 }, () => Math.floor(rng() * 256));
  b[6] = ((b[6] as number) & 0x0f) | 0x40;
  b[8] = ((b[8] as number) & 0x3f) | 0x80;
  const h = b.map((x) => x.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** Largest-remainder apportionment of `total` seats proportional to `weights`. */
function apportion(total: number, weights: Map<string, number>): Map<string, number> {
  const sum = [...weights.values()].reduce((a, b) => a + b, 0);
  const exact = [...weights].map(([k, w]) => ({ k, q: (total * w) / sum }));
  const seats = new Map(exact.map(({ k, q }) => [k, Math.floor(q)]));
  let left = total - [...seats.values()].reduce((a, b) => a + b, 0);
  const byRemainder = [...exact].sort((a, b) => b.q - Math.floor(b.q) - (a.q - Math.floor(a.q)) || a.k.localeCompare(b.k));
  for (const { k } of byRemainder) {
    if (left-- <= 0) break;
    seats.set(k, (seats.get(k) as number) + 1);
  }
  return seats;
}

// ---------- prices ----------

/** Rounds a raw MXN amount to a realistic price ending (4,499 / 12,990 / 1,299 / 249). */
function endingPesos(rng: Rng, p: number): number {
  if (p >= 10_000) return rng() < 0.35 ? Math.round(p / 1000) * 1000 - 10 : Math.round(p / 500) * 500 - 1;
  if (p >= 3000) return Math.round(p / 100) * 100 - 1;
  return Math.max(49, Math.round(p / 50) * 50 - 1);
}

function discountedPesos(rng: Rng, grade: Grade, newPesos: number, releaseYear: number): number {
  const [lo, hi] = DISCOUNT[grade];
  // Older releases lose more value: shift the position inside the grade's discount range.
  const age = CURRENT_YEAR - releaseYear;
  const shift = Math.min(0.6, Math.max(0, (age - 5) * 0.08));
  const t = Math.min(1, rng() + shift);
  let raw = newPesos * (1 - (lo + (hi - lo) * t));
  let pesos = endingPesos(rng, raw);
  // Rounding must not push the final price outside the 20-45 % band.
  for (let i = 0; i < 20 && (pesos / newPesos > 0.8 || pesos / newPesos < 0.55); i++) {
    raw *= pesos / newPesos > 0.8 ? 0.98 : 1.02;
    pesos = endingPesos(rng, raw);
  }
  return pesos;
}

// ---------- descriptions ----------

const INCLUSION = /incluy|caja|cargador|cable|estuche|accesor|empaque|funda|manual|correa|botón de repuesto/i;
const ELECTRONICS_CLOSINGS = [
  "Entrego en {city}; también envío por paquetería.",
  "Acepto ofertas razonables, sin regateos extremos.",
  "Pregunta lo que necesites antes de apartarlo; respondo rápido.",
  "Las fotos son ilustrativas del modelo; el estado real es el descrito arriba.",
  "Puedes verlo en {city} antes de decidir.",
];

function pickNotes(rng: Rng, pool: string[], count: number): string[] {
  return shuffle(rng, pool).slice(0, count);
}

const LIVED = /\b(us[óoea]\w*|uso|dueño|años|meses|diari\w*|mochila|cuid\w*|desgast\w*|roces?|rozones?|rayones?|microrayas?|marcas de uso|marcas leves|golpes?|lav\w*|plancha|pilling|decolor\w*|brillo|funda)\b/i;

/**
 * A note that tells how the thing was lived with (use, wear, care), as opposed to a bare fact. It must not
 * open with "Color" or "Material": the API excerpt skips those as attribute sentences.
 */
export function isLivedNote(note: string): boolean {
  return LIVED.test(note) && !/^(color|material)\b/i.test(note);
}

/** The excerpt of the API is the first sentence after the attributes, so the first note must be a lived one. */
function livedFirst(notes: string[]): string[] {
  const i = notes.findIndex(isLivedNote);
  if (i <= 0) return notes;
  return [notes[i] as string, ...notes.slice(0, i), ...notes.slice(i + 1)];
}

function fillBattery(rng: Rng, grade: Grade, text: string): string {
  const [lo, hi] = BATTERY[grade];
  return text.replaceAll("{battery}", String(intBetween(rng, lo, hi)));
}

// ---------- electronics ----------

const COLORS: Record<string, string[]> = {
  phones: ["negro", "blanco", "azul", "gris", "verde", "morado"],
  laptops: ["plata", "gris espacial", "negro"],
  tablets: ["gris espacial", "plata", "negro", "azul"],
  consoles: ["negro", "blanco"],
  audio: ["negro", "blanco", "azul", "plata"],
  cameras: ["negro"],
  wearables: ["negro", "plata", "gris", "azul marino"],
  appliances: ["negro", "plata", "blanco"],
};
const CONSOLE_STORAGE: Record<string, string> = {
  "sony-playstation-5": "825 GB",
  "microsoft-xbox-series-x": "1 TB",
  "microsoft-xbox-series-s": "512 GB",
};
const WATCH_CASES: Array<[RegExp, string[]]> = [
  [/Series [78]$/, ["41 mm", "45 mm"]],
  [/Series 4$/, ["40 mm", "44 mm"]],
  [/Series 3$/, ["38 mm", "42 mm"]],
];

interface Variant {
  titleExtra: string;
  descExtra: string;
  color: string;
}

function electronicsVariant(rng: Rng, m: ModelRecord): Variant {
  let palette = COLORS[m.category] ?? ["negro"];
  // Keep phone colors plausible per brand (e.g. no purple Pixel 5).
  if (m.category === "phones" && !["Apple", "Samsung"].includes(m.brand)) palette = ["negro", "blanco", "azul", "gris"];
  const color = pick(rng, palette);
  const gb = (n: number) => (n >= 1024 ? `${n / 1024} TB` : `${n} GB`);
  switch (m.category) {
    case "phones": {
      const options = m.newPriceMxn < 8000 ? [64, 128] : m.newPriceMxn < 16000 ? [64, 128, 256] : [128, 256, 512];
      const s = gb(pick(rng, options));
      return { titleExtra: s, descExtra: `${s} de almacenamiento`, color };
    }
    case "laptops": {
      const old = m.releaseYear <= 2016;
      const ram = pick(rng, old ? [4, 8] : m.releaseYear <= 2019 ? [8, 16] : [8, 16, 16]);
      const ssd = gb(pick(rng, old ? [128, 256] : m.releaseYear <= 2019 ? [256, 512] : [256, 512, 1024]));
      return { titleExtra: `${ram} GB RAM · ${ssd} SSD`, descExtra: `${ram} GB de RAM y SSD de ${ssd}`, color };
    }
    case "tablets": {
      const options = m.newPriceMxn < 3000 ? [8, 16, 32] : m.newPriceMxn < 8000 ? [32, 64, 128] : [64, 128, 256];
      const s = gb(pick(rng, options));
      return { titleExtra: s, descExtra: `${s} de almacenamiento`, color };
    }
    case "consoles": {
      const fixed = CONSOLE_STORAGE[m.slug];
      if (fixed) return { titleExtra: fixed, descExtra: `${fixed} de almacenamiento`, color };
      if (m.releaseYear >= 2013 && m.newPriceMxn > 3000 && !/Switch|Vive|Lite/.test(m.model)) {
        const s = pick(rng, ["500 GB", "1 TB"]);
        return { titleExtra: s, descExtra: `${s} de almacenamiento`, color };
      }
      return { titleExtra: "", descExtra: "", color };
    }
    case "cameras": {
      if (["Canon", "Nikon", "Pentax"].includes(m.brand) && !/R10|M50/.test(m.model) && rng() < 0.55) {
        return { titleExtra: "con lente 18-55 mm", descExtra: "con lente 18-55 mm", color };
      }
      return { titleExtra: "", descExtra: "", color };
    }
    case "wearables": {
      const cases = m.brand === "Apple" ? WATCH_CASES.find(([re]) => re.test(m.model))?.[1] : undefined;
      if (cases) {
        const c = pick(rng, cases);
        return { titleExtra: c, descExtra: `caja de ${c}`, color };
      }
      return { titleExtra: "", descExtra: "", color };
    }
    default:
      return { titleExtra: "", descExtra: "", color };
  }
}

function electronicsTitle(m: ModelRecord, extra: string, grade: Grade): string {
  const omitBrand = m.brand === "Apple" && /^(iPhone|iPad|MacBook|AirPods|EarPods|HomePod)/.test(m.model);
  const name = omitBrand ? m.model : `${m.brand} ${m.model}`;
  return `${name}${extra ? ` ${extra}` : ""} · ${GRADE_LABEL[grade]}`;
}

function electronicsDescription(
  rng: Rng,
  notes: WearNotes,
  m: ModelRecord,
  v: Variant,
  grade: Grade,
  city: string,
  ctx: NoteContext,
): string {
  const g = notes.grades[grade];
  // A note only describes a product it does not contradict (no battery on a wired headphone, no fan on a handheld).
  const fits = (n: string): boolean => noteFits(n, m satisfies NoteProduct, ctx);
  const categoryNotes = ((g[m.category] as string[] | undefined) ?? []).filter(fits);
  const generic = ((g.generic as string[]) ?? []).filter(fits);
  const pool = [...categoryNotes, ...generic];
  const wear = pool.filter((n) => !INCLUSION.test(n));
  const inclusion = pool.filter((n) => INCLUSION.test(n));
  const catWear = categoryNotes.filter((n) => !INCLUSION.test(n));
  const first = pickNotes(rng, catWear.length ? catWear : wear, 1);
  const rest = pickNotes(rng, wear.filter((n) => !first.includes(n)), rng() < 0.6 ? 1 : 0);
  const incl = pickNotes(rng, inclusion, 1);
  const picked = [...first, ...rest, ...incl];
  // Every listing tells at least one thing that was lived (the API excerpt shows it).
  if (!picked.some(isLivedNote)) {
    const lived = pickNotes(rng, wear.filter((n) => isLivedNote(n) && !picked.includes(n)), 1);
    picked.splice(1, 0, ...lived);
  }
  const chosen = livedFirst(picked).map((n) => fillBattery(rng, grade, n));
  const spec = `Color ${v.color}${v.descExtra ? `, ${v.descExtra}` : ""}.`;
  const closing = pick(rng, ELECTRONICS_CLOSINGS.filter(fits)).replace("{city}", city);
  return [spec, ...chosen, closing].join(" ");
}

// ---------- clothing ----------

const FIT_TEXT: Record<string, string> = { men: "hombre", women: "mujer", unisex: "unisex" };
/** Notes about collars, cuffs, buttons or the iron do not fit a jacket or a hoodie. */
const SHIRT_ONLY = /botón|cuello|puños|plancha/i;
const NO_BRAND = "Sin marca";

function clothingDescription(
  rng: Rng,
  cat: ClothingCatalog,
  t: ClothingTemplate,
  grade: Grade,
  color: string,
  size: string,
  fit: string,
  city: string,
): string {
  const shirtLike = t.kind === "shirt-long" || t.kind === "shirt-short";
  // Pilling is a knit problem: not on denim or nylon jackets.
  const pool = cat.wearNotes[grade].filter(
    (n) => (shirtLike || !SHIRT_ONLY.test(n)) && (t.kind !== "jacket" || !/pilling/i.test(n)),
  );
  // The first note is always a lived one (the API excerpt shows the first sentence after the attributes).
  const lived = pickNotes(rng, pool.filter(isLivedNote), 1);
  const wear = [...lived, ...pickNotes(rng, pool.filter((n) => !lived.includes(n)), rng() < 0.6 ? 1 : 0)];
  const garmentNote = rng() < 0.5 && t.notes?.length ? [pick(rng, t.notes)] : [];
  const tech = t.techFeatures.slice(0, 2).map((f) => cat.techNotes[f]).filter((x): x is string => Boolean(x));
  const intro = `${t.material}, color ${color.toLowerCase()}, talla ${size}, corte ${FIT_TEXT[fit]}.`;
  const closing = pick(rng, cat.closings).replace("{city}", city);
  return [intro, ...livedFirst([...wear, ...garmentNote]), ...tech, closing].join(" ");
}

type KindGroup = keyof ClothingCatalog["kindQuota"];

interface GarmentPhoto {
  entry: ManifestEntry;
  group: KindGroup;
  templates: ClothingTemplate[];
}

function kindGroup(t: ClothingTemplate): KindGroup {
  return t.kind === "jacket" ? "jacket" : t.kind === "hoodie" ? "hoodie" : "shirt";
}

/** Garment photos that at least one template can illustrate, in a stable order, with their templates. */
function garmentPhotos(manifest: Record<string, ManifestEntry[]>, clothing: ClothingCatalog): GarmentPhoto[] {
  const byId = new Map(clothing.templates.map((t) => [t.id, t]));
  const out: GarmentPhoto[] = [];
  for (const [key, entries] of Object.entries(manifest)) {
    if (!key.startsWith("clothing-")) continue;
    for (const entry of entries) {
      if (!entry.templates?.length) continue;
      const templates = entry.templates.map((id) => {
        const t = byId.get(id);
        if (!t) throw new Error(`Photo ${entry.file800} names unknown template ${id}`);
        if (entry.sleeve && t.sleeve !== entry.sleeve) throw new Error(`Photo ${entry.file800}: sleeve differs from template ${id}`);
        return t;
      });
      const groups = new Set(templates.map(kindGroup));
      if (groups.size !== 1) throw new Error(`Photo ${entry.file800} mixes garment kinds`);
      out.push({ entry, group: [...groups][0] as KindGroup, templates });
    }
  }
  return out.sort((x, y) => x.entry.file800.localeCompare(y.entry.file800));
}

/**
 * Orders items, given by the key of their picture, so equal keys are at least `gap` positions apart.
 * Round-robin: every round takes each picture that still has copies once, in a fixed order (most copies
 * first), so a picture reappears exactly one round later. That works when every picture has the same
 * number of copies +-1 and there are at least `gap` pictures; otherwise it throws. Returns item indexes.
 */
export function spreadByKey(keys: readonly string[], gap: number): number[] {
  const left = new Map<string, number[]>();
  keys.forEach((k, i) => left.set(k, [...(left.get(k) ?? []), i]));
  const sizes = [...left.values()].map((l) => l.length);
  if (sizes.length < gap && keys.length > sizes.length) throw new Error(`Need ${gap} different pictures, have ${sizes.length}`);
  if (Math.max(...sizes) - Math.min(...sizes) > 1) throw new Error("Pictures are not used the same number of times (+-1)");
  const names = [...left.keys()].sort((x, y) => (left.get(y) as number[]).length - (left.get(x) as number[]).length || x.localeCompare(y));
  const order: number[] = [];
  while (order.length < keys.length) {
    for (const k of names) {
      const next = (left.get(k) as number[]).shift();
      if (next !== undefined) order.push(next);
    }
  }
  return order;
}

/**
 * Swaps statuses between garments until every garment picture has the same number of published copies +-1
 * (the swaps keep the status quotas exact). Deterministic: always the fullest picture gives to the emptiest.
 */
function balancePublished(statuses: Status[], pictureOf: Array<string | undefined>): void {
  const members = new Map<string, number[]>();
  pictureOf.forEach((p, i) => p && members.set(p, [...(members.get(p) ?? []), i]));
  const published = (p: string): number[] => (members.get(p) as number[]).filter((i) => statuses[i] === "published");
  for (let guard = 0; guard < 10_000; guard++) {
    const ranked = [...members.keys()].sort((x, y) => published(y).length - published(x).length || x.localeCompare(y));
    const full = ranked[0] as string;
    // The emptiest picture that still has an unpublished garment to trade.
    const empty = [...ranked].reverse().find((p) => (members.get(p) as number[]).some((i) => statuses[i] !== "published"));
    if (empty === undefined || published(full).length - published(empty).length <= 1) return;
    const give = published(full)[0] as number;
    const take = (members.get(empty) as number[]).find((i) => statuses[i] !== "published") as number;
    [statuses[give], statuses[take]] = [statuses[take] as Status, statuses[give] as Status];
  }
  throw new Error("Published garments did not balance");
}

// ---------- generation ----------

export interface SeedInputs {
  models: ModelRecord[];
  manifest: Record<string, ManifestEntry[]>;
  wearNotes: WearNotes;
  clothing: ClothingCatalog;
}

export function loadSeedInputs(root: string): SeedInputs {
  const read = <T>(rel: string): T => JSON.parse(fs.readFileSync(path.join(root, rel), "utf8")) as T;
  return {
    models: read<ModelRecord[]>("tools/catalog/models.json"),
    manifest: read<Record<string, ManifestEntry[]>>("assets/items/manifest.json"),
    wearNotes: read<WearNotes>("tools/catalog/wear-notes.json"),
    clothing: read<ClothingCatalog>("tools/catalog/clothing.json"),
  };
}

function creditOf(e: ManifestEntry): string {
  return `${e.author} · ${e.license} · Wikimedia Commons`;
}

interface Draft {
  /** The picture of a garment (used to spread equal pictures over the recent order); null for the rest. */
  photoFile?: string;
  seller: string;
  city: string;
  grade: Grade;
  base: Omit<
    SeedItem,
    | "id" | "seller" | "city" | "condition" | "status" | "reservedBy" | "reservedAt" | "publishedAt"
    | "createdAt" | "updatedAt" | "title" | "description" | "priceCents" | "originalPriceCents"
  >;
  title: string;
  description: string;
  priceCents: number;
  originalPriceCents: number;
}

export function generateSeedItems(inputs: SeedInputs): SeedItem[] {
  const rng = mulberry32(SEED);
  const { models, manifest, wearNotes, clothing } = inputs;
  const drafts: Draft[] = [];

  // --- electronics: proportional to the number of catalog models per category ---
  const byCategory = new Map<string, ModelRecord[]>();
  for (const m of models) byCategory.set(m.category, [...(byCategory.get(m.category) ?? []), m]);
  const quotas = apportion(ELECTRONICS_COUNT, new Map([...byCategory].map(([c, l]) => [c, l.length])));
  const photoCursor = new Map<string, number>();
  for (const category of [...byCategory.keys()].sort()) {
    const order = shuffle(rng, byCategory.get(category) as ModelRecord[]);
    const n = quotas.get(category) ?? 0;
    for (let i = 0; i < n; i++) {
      const m = order[i % order.length] as ModelRecord;
      const grade = weighted(rng, GRADE_WEIGHTS);
      const city = weighted(rng, CITIES);
      const variant = electronicsVariant(rng, m);
      const photos = manifest[m.slug] ?? [];
      const cursor = photoCursor.get(m.slug) ?? 0;
      photoCursor.set(m.slug, cursor + 1);
      const photo = photos.length ? (photos[cursor % photos.length] as ManifestEntry) : null;
      const imagePath = photo ? `items/${photo.file800}` : null;
      const pesos = discountedPesos(rng, grade, m.newPriceMxn, m.releaseYear);
      drafts.push({
        seller: weighted(rng, SELLERS),
        city,
        grade,
        title: electronicsTitle(m, variant.titleExtra, grade),
        description: electronicsDescription(rng, wearNotes, m, variant, grade, city, { hasPhoto: photo !== null }),
        priceCents: pesos * 100,
        originalPriceCents: m.newPriceMxn * 100,
        base: {
          category: m.category,
          brand: m.brand,
          model: m.model,
          imagePath,
          imageCredit: photo ? creditOf(photo) : null,
          size: null,
          fit: null,
          color: null,
          material: null,
          occasion: null,
          sleeve: null,
          colorFamily: null,
          techFeatures: [],
        },
      });
    }
  }

  // --- clothing: fixed quota per garment kind; the picture is chosen first, in turns, so each one is used
  // the same number of times (+-1) and everything the picture shows comes from its curation ---
  const colorByName = new Map(clothing.colors.map((c) => [c.name, c]));
  const photosOf = garmentPhotos(manifest, clothing);
  for (const group of ["shirt", "jacket", "hoodie"] as const) {
    const photos = photosOf.filter((p) => p.group === group);
    if (!photos.length) throw new Error(`No garment photo for ${group}`);
    for (let i = 0; i < clothing.kindQuota[group]; i++) {
      const gp = photos[i % photos.length] as GarmentPhoto;
      const photo = gp.entry;
      const t = weighted(rng, gp.templates.map((x) => [x, x.weight] as const));
      const grade = weighted(rng, GRADE_WEIGHTS);
      const city = weighted(rng, CITIES);
      const colorName = photo.colorName as string;
      const color = colorByName.get(colorName);
      if (!color || color.family !== photo.colorFamily) throw new Error(`Photo ${photo.file800}: colour ${colorName} is not in the palette`);
      const size = weighted(rng, Object.entries(clothing.sizeWeights));
      const fit = pick(rng, t.fits);
      const brand = pick(rng, photo.brands?.length ? photo.brands : [NO_BRAND]);
      const [lo, hi] = t.newPriceMxn;
      const original = endingPesos(rng, between(rng, lo, hi));
      const pesos = discountedPesos(rng, grade, original, CURRENT_YEAR - 2);
      drafts.push({
        seller: weighted(rng, SELLERS),
        city,
        grade,
        photoFile: photo.file800,
        title: `${t.model}${brand === NO_BRAND ? "" : ` ${brand}`} · Talla ${size} · ${GRADE_LABEL[grade]}`,
        description: clothingDescription(rng, clothing, t, grade, colorName, size, fit, city),
        priceCents: pesos * 100,
        originalPriceCents: original * 100,
        base: {
          category: "clothing",
          brand,
          model: t.model,
          imagePath: `items/${photo.file800}`,
          imageCredit: creditOf(photo),
          size,
          fit,
          color: colorName,
          material: t.material,
          occasion: t.occasion,
          sleeve: t.sleeve,
          colorFamily: color.family,
          techFeatures: [...t.techFeatures],
        },
      });
    }
  }

  if (drafts.length !== TOTAL) throw new Error(`Seed generated ${drafts.length} items, expected ${TOTAL}`);

  // --- shuffle so categories interleave, then assign statuses by exact quota ---
  const ordered = shuffle(rng, drafts);
  const statuses = shuffle(
    rng,
    STATUS_QUOTAS.flatMap(([s, n]) => Array<Status>(n).fill(s)),
  );
  balancePublished(statuses, ordered.map((d) => d.photoFile));
  const iso = (ms: number) => new Date(ms).toISOString();
  const usernames = SELLERS.map(([u]) => u);

  // Publication times first, so the garments can be re-ordered: the recent order of the clothing category
  // is published_at DESC, and two garments with the same picture must be at least PHOTO_GAP results apart.
  const publishedAt = ordered.map(() => ANCHOR - Math.floor(rng() * 90 * DAY_MS));
  const dated = ordered.flatMap((d, i) => (d.photoFile && statuses[i] === "published" ? [i] : []));
  const times = dated.map((i) => publishedAt[i] as number).sort((x, y) => y - x);
  for (let k = 1; k < times.length; k++) if ((times[k] as number) >= (times[k - 1] as number)) times[k] = (times[k - 1] as number) - 1;
  const sequence = spreadByKey(dated.map((i) => (ordered[i] as Draft).photoFile as string), PHOTO_GAP);
  sequence.forEach((which, k) => {
    publishedAt[dated[which] as number] = times[k] as number;
  });

  return ordered.map((d, i): SeedItem => {
    const status = statuses[i] as Status;
    const publishedMs = publishedAt[i] as number;
    const createdMs = status === "draft" ? publishedMs : publishedMs - intBetween(rng, 30 * 60_000, 72 * 3_600_000);
    let updatedMs = createdMs;
    let reservedBy: string | null = null;
    let reservedAt: string | null = null;
    if (status !== "draft") updatedMs = publishedMs;
    if (status === "reserved") {
      reservedBy = pick(rng, usernames.filter((u) => u !== d.seller));
      const at = Math.min(ANCHOR, publishedMs + intBetween(rng, 3_600_000, 5 * DAY_MS));
      reservedAt = iso(at);
      updatedMs = at;
    }
    if (status === "sold") updatedMs = Math.min(ANCHOR, publishedMs + intBetween(rng, DAY_MS, 20 * DAY_MS));
    return {
      id: uuid(rng),
      seller: d.seller,
      title: d.title,
      description: d.description,
      condition: d.grade,
      priceCents: d.priceCents,
      originalPriceCents: d.originalPriceCents,
      city: d.city,
      status,
      reservedBy,
      reservedAt,
      publishedAt: status === "draft" ? null : iso(publishedMs),
      createdAt: iso(createdMs),
      updatedAt: iso(updatedMs),
      ...d.base,
    };
  });
}

// ---------- persistence ----------

const BATCH = 200;

export interface SeedResult {
  items: number;
}

export function defaultRoot(): string {
  return path.resolve(import.meta.dirname, "../../..");
}

/**
 * Replaces the seed users' items with the deterministic catalog, in one transaction.
 * Items of any other user are never touched.
 */
export async function seedItems(dataSource: DataSource, root: string = defaultRoot()): Promise<SeedResult> {
  const items = generateSeedItems(loadSeedInputs(root));
  await dataSource.transaction(async (manager) => {
    await seedUsers(manager);
    const users = await manager
      .createQueryBuilder(UserEntity, "u")
      .where("lower(u.username) IN (:...names)", { names: SEED_USERS.map((u) => u.username) })
      .getMany();
    const idOf = new Map(users.map((u) => [u.username.toLowerCase(), u.id]));
    const need = (name: string): string => {
      const id = idOf.get(name);
      if (!id) throw new Error(`Seed user ${name} missing`);
      return id;
    };
    await manager
      .createQueryBuilder()
      .delete()
      .from(ItemEntity)
      .where("seller_id IN (:...ids)", { ids: users.map((u) => u.id) })
      .execute();

    for (let start = 0; start < items.length; start += BATCH) {
      // One multi-row INSERT per batch. Timestamps are the generator's ISO strings (millisecond
      // precision) and techFeatures is a text[]: the column metadata does the casting.
      await manager.insert(
        ItemEntity,
        items.slice(start, start + BATCH).map((it) => ({
          id: it.id,
          sellerId: need(it.seller),
          title: it.title,
          description: it.description,
          category: it.category,
          brand: it.brand,
          model: it.model,
          condition: it.condition,
          priceCents: it.priceCents,
          originalPriceCents: it.originalPriceCents,
          city: it.city,
          status: it.status,
          reservedBy: it.reservedBy ? need(it.reservedBy) : null,
          reservedAt: it.reservedAt ? new Date(it.reservedAt) : null,
          version: 1,
          imagePath: it.imagePath,
          imageCredit: it.imageCredit,
          publishedAt: it.publishedAt ? new Date(it.publishedAt) : null,
          size: it.size as ItemRecord["size"],
          fit: it.fit as ItemRecord["fit"],
          color: it.color,
          material: it.material,
          occasion: it.occasion as ItemRecord["occasion"],
          sleeve: it.sleeve as ItemRecord["sleeve"],
          colorFamily: it.colorFamily as ItemRecord["colorFamily"],
          techFeatures: it.techFeatures as ItemRecord["techFeatures"],
          createdAt: new Date(it.createdAt),
          updatedAt: new Date(it.updatedAt),
        })),
      );
    }
  });
  return { items: items.length };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const dataSource = createDataSource();
  await dataSource.initialize();
  try {
    const { items } = await seedItems(dataSource);
    console.log(`seed:items replaced the seed users' items with ${items} deterministic items`);
  } finally {
    await dataSource.destroy();
  }
}
