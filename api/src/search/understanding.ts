import type { DataSource } from "typeorm";
import { ItemEntity } from "../db/entities.ts";
import type { CATEGORIES } from "../items/schemas.ts";

// Turns what a person typed into what the catalog says: nicknames (ps5), category words
// (consolas) and typos (nentendl swich). Pure functions over a small in-memory vocabulary.

type Category = (typeof CATEGORIES)[number];

/** How to run a text query: the text left to match (null = none) and an implied category. */
export interface Reading {
  text: string | null;
  category: Category | null;
}
export interface Correction {
  query: string;
  /** Share of the typed letters that agree with the correction, 0..1. */
  similarity: number;
}

const CATEGORY_WORDS: Record<string, Category> = {};
const CATEGORY_LABEL: Partial<Record<Category, string>> = {};
for (const [category, label, words] of [
  ["consoles", "Consolas", "consola consolas videojuego videojuegos"],
  ["audio", "Audio", "audio audifono audifonos bocina bocinas"],
  ["cameras", "Cámaras", "camara camaras"],
  ["phones", "Celulares", "celular celulares telefono telefonos movil moviles"],
  ["laptops", "Laptops", "laptop laptops computadora computadoras notebook"],
  ["tablets", "Tablets", "tablet tablets tableta tabletas"],
  ["wearables", "Relojes", "reloj relojes smartwatch"],
  ["appliances", "Hogar", "hogar electrodomestico electrodomesticos"],
  ["clothing", "Ropa", "ropa"],
] as Array<[Category, string, string]>) {
  CATEGORY_LABEL[category] = label;
  for (const w of words.split(" ")) CATEGORY_WORDS[w] = category;
}

const STOP_WORDS = new Set("a al con de del el en la las lo los para por un una unos unas y o quiero busco".split(" "));

/** Lower case, no accents, only letters and digits. */
export function words(text: string): string[] {
  return text
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w !== "");
}

/** ps5, ps 5, play 5 and play station 5 are all PlayStation 5. */
function expandNicknames(text: string): string {
  return text.replace(/\b(?:ps|play|play station) ?(\d)\b/g, "playstation $1");
}

/**
 * Reads the query literally, only expanding nicknames and lifting out category words. A
 * nickname widens the search (`play 1 or playstation 1`), so a product really called that is
 * still found. Queries using search operators are left alone.
 */
export function readLiterally(q: string, chosen: readonly string[]): Reading {
  if (/["-]|\bor\b/i.test(q)) return { text: q, category: null };
  const all = words(q);
  const word = all.find((w) => CATEGORY_WORDS[w] !== undefined);
  let category = word === undefined ? null : CATEGORY_WORDS[word]!;
  // A category the user picked by hand wins over one read from the text.
  if (category && chosen.length > 0 && !chosen.includes(category)) category = null;
  const rest = category ? all.filter((w) => w !== word && !STOP_WORDS.has(w)).join(" ") : q;
  const plain = words(rest).join(" ");
  const expanded = expandNicknames(plain);
  const text = expanded === plain ? rest : `${plain} or ${expanded}`;
  return { text: text === "" ? null : text, category };
}

/** Edits between two words; swapping two neighbouring letters counts as one. */
function distance(a: string, b: string): number {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...new Array<number>(b.length).fill(0)]);
  for (let j = 0; j <= b.length; j++) d[0]![j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let best = Math.min(d[i - 1]![j]! + 1, d[i]![j - 1]! + 1, d[i - 1]![j - 1]! + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        best = Math.min(best, d[i - 2]![j - 2]! + 1);
      }
      d[i]![j] = best;
    }
  }
  return d[a.length]![b.length]!;
}

/** Spelling by ear in Spanish: ph/f, b/v, c/k/q, z/s, y/i, silent h, doubled letters. */
function byEar(w: string): string {
  return w
    .replace(/ph/g, "f")
    .replace(/v/g, "b")
    .replace(/qu|q|ck|c(?=[^eih]|$)/g, "k")
    .replace(/z|c(?=[ei])/g, "s")
    .replace(/y/g, "i")
    .replace(/h/g, "")
    .replace(/(.)\1+/g, "$1");
}

const ratio = (a: string, b: string) => 1 - distance(a, b) / Math.max(a.length, b.length, 1);

/** 0..1. Words with digits only match themselves: an iPhone 13 is not a typo for a 14. */
export function wordSimilarity(typed: string, known: string): number {
  if (typed === known) return 1;
  if (/\d/.test(typed) || /\d/.test(known) || typed.length < 3) return 0;
  if (Math.abs(typed.length - known.length) > 3 && !known.startsWith(typed)) return 0;
  const score = Math.max(
    ratio(typed, known),
    0.97 * ratio(byEar(typed), byEar(known)),
    known.startsWith(typed) ? 0.9 : 0,
  );
  // One wrong letter is all a short word can afford.
  return score >= (Math.min(typed.length, known.length) <= 4 ? 0.75 : 0.6) ? score : 0;
}

/** A product name in the catalog and the words that can describe it. */
export interface Name {
  label: string;
  terms: Array<{ word: string; shown: string }>;
  count: number;
}

const MIN_SIMILARITY = 0.6;

/**
 * Finds the catalog name closest to the query. All words are matched inside ONE name, so the
 * correction is always something that exists. Similarity is weighted by length: it is the
 * share of typed letters that agree.
 */
export function correct(
  q: string,
  names: Name[],
  chosen: readonly string[] = [],
): { reading: Reading | null; correction: Correction | null; suggestions: string[] } {
  const none = { reading: null, correction: null, suggestions: [] };
  // A category word that was spelled right keeps its meaning; only the rest is corrected.
  const literal = readLiterally(q, chosen);
  const { category } = literal;
  const typed = words(expandNicknames(words(category ? (literal.text ?? "") : q).join(" "))).filter(
    (w) => !STOP_WORDS.has(w),
  );
  const letters = typed.reduce((n, w) => n + w.length, 0);
  if (letters === 0) return none;

  if (typed.length === 1 && !category) {
    let best: { category: Category; score: number } | null = null;
    for (const [word, category] of Object.entries(CATEGORY_WORDS)) {
      const score = wordSimilarity(typed[0]!, word);
      if (score > (best?.score ?? 0)) best = { category, score };
    }
    const byName = Math.max(0, ...names.flatMap((n) => n.terms.map((t) => wordSimilarity(typed[0]!, t.word))));
    if (best && best.score >= byName) {
      return {
        reading: { text: null, category: best.category },
        correction: { query: CATEGORY_LABEL[best.category]!, similarity: round(best.score) },
        suggestions: [],
      };
    }
  }

  const ranked = names
    .map((name) => {
      const hits = typed.map((w) => {
        let hit = { shown: "", word: "", score: 0 };
        for (const t of name.terms) {
          const score = wordSimilarity(w, t.word);
          if (score > hit.score) hit = { ...t, score };
        }
        return hit;
      });
      const score = hits.reduce((n, h, i) => n + h.score * typed[i]!.length, 0) / letters;
      return { name, hits, score };
    })
    .filter((r) => r.score >= MIN_SIMILARITY)
    .sort(
      (a, b) =>
        b.score - a.score ||
        a.name.terms.length - b.name.terms.length ||
        b.name.count - a.name.count ||
        a.name.label.localeCompare(b.name.label),
    );
  const top = ranked[0];
  if (!top) return none;
  const suggestions = [...new Set(ranked.map((r) => r.name.label))].slice(0, 3);
  // A number nobody sells cannot be corrected: offer the close names, claim nothing.
  if (top.hits.some((h, i) => h.score === 0 && /\d/.test(typed[i]!))) {
    return { reading: null, correction: null, suggestions };
  }
  const found = top.hits.filter((h) => h.score > 0);
  return {
    reading: { text: found.map((h) => h.word).join(" "), category },
    correction: {
      query: [...(category ? [CATEGORY_LABEL[category]!] : []), ...found.map((h) => h.shown)].join(" "),
      similarity: round(top.score),
    },
    suggestions,
  };
}

const round = (n: number) => Math.min(0.99, Math.round(n * 100) / 100);

const TTL_MS = 60_000;
const cache = new WeakMap<DataSource, { at: number; names: Promise<Name[]> }>();

/**
 * Distinct product names on sale. Read only when a search finds nothing, then kept for a
 * minute: it grows with the number of models, not of listings. A stale entry can only miss a
 * suggestion, never return a wrong item.
 */
export function catalogNames(dataSource: DataSource): Promise<Name[]> {
  const hit = cache.get(dataSource);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.names;
  const names = loadNames(dataSource);
  cache.set(dataSource, { at: Date.now(), names });
  names.catch(() => cache.delete(dataSource));
  return names;
}

async function loadNames(dataSource: DataSource): Promise<Name[]> {
  const found = await dataSource
    .getRepository(ItemEntity)
    .createQueryBuilder("i")
    .select("i.brand", "brand")
    .addSelect("i.model", "model")
    .addSelect("i.color", "color")
    .addSelect("i.material", "material")
    .addSelect("count(*)::int", "n")
    .where("i.status = 'published'")
    .groupBy("i.brand")
    .addGroupBy("i.model")
    .addGroupBy("i.color")
    .addGroupBy("i.material")
    .getRawMany<{ brand: string; model: string; color: string | null; material: string | null; n: number }>();
  return found.map((r) => {
    // Clothing models are descriptions ("Camisa de lino"); the brand would only add noise.
    // Phones are known by the model alone: nobody says "Apple iPhone".
    const label = r.color !== null || r.brand === "Apple" ? r.model : `${r.brand} ${r.model}`;
    const terms = new Map<string, string>();
    for (const part of [r.brand, r.model, r.color ?? "", r.material ?? ""]) {
      for (const shown of part.split(/[^\p{L}\p{N}]+/u)) {
        const [word] = words(shown);
        if (word && !STOP_WORDS.has(word) && !terms.has(word)) terms.set(word, shown);
      }
    }
    return { label, count: r.n, terms: [...terms].map(([word, shown]) => ({ word, shown })) };
  });
}
