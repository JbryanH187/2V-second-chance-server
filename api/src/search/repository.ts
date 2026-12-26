import type { DataSource } from "typeorm";
import { ItemEntity, type ItemRecord } from "../db/entities.ts";
import { excerpt } from "../items/excerpt.ts";
import { FEATURED_BASES, FEATURED_LIMIT, featuredImagePath } from "../items/featured.ts";
import {
  FACET_COLUMNS,
  buildCountSql,
  buildFacetSql,
  buildItemsSql,
  encodeSearchCursor,
  type CursorReading,
  type FacetName,
  type MatchMode,
  type SearchCursor,
  type SearchFilters,
} from "./query.ts";
import { catalogNames, correct, readLiterally, type Correction, type Reading } from "./understanding.ts";

interface CardRow {
  id: string;
  title: string;
  price_cents: number;
  original_price_cents: number | null;
  condition: string;
  category: string;
  brand: string;
  model: string;
  city: string;
  image_path: string | null;
  description: string;
  published_at: Date;
  size: string | null;
  fit: string | null;
  sleeve: string | null;
  occasion: string | null;
  color: string | null;
  color_family: string | null;
  tech_features: string[];
  k_ts: string;
  k_rel?: string;
}

export function toItemCard(r: CardRow) {
  return {
    id: r.id,
    title: r.title,
    priceCents: r.price_cents,
    originalPriceCents: r.original_price_cents,
    condition: r.condition,
    category: r.category,
    brand: r.brand,
    model: r.model,
    city: r.city,
    imagePath: r.image_path,
    excerpt: excerpt(r.description),
    publishedAt: r.published_at.toISOString(),
    size: r.size,
    fit: r.fit,
    sleeve: r.sleeve,
    occasion: r.occasion,
    color: r.color,
    colorFamily: r.color_family,
    techFeatures: r.tech_features,
  };
}

export type ItemCard = ReturnType<typeof toItemCard>;

/** The same card from an item row (what /api/featured reads through the ORM). */
function cardFromItem(r: ItemRecord): ItemCard {
  return {
    id: r.id,
    title: r.title,
    priceCents: r.priceCents,
    originalPriceCents: r.originalPriceCents,
    condition: r.condition,
    category: r.category,
    brand: r.brand,
    model: r.model,
    city: r.city,
    imagePath: r.imagePath,
    excerpt: excerpt(r.description),
    publishedAt: r.publishedAt!.toISOString(),
    size: r.size,
    fit: r.fit,
    sleeve: r.sleeve,
    occasion: r.occasion,
    color: r.color,
    colorFamily: r.colorFamily,
    techFeatures: r.techFeatures,
  };
}

/**
 * Up to 5 published items whose photo is on the hand-picked list, in the list's order. One
 * query: DISTINCT ON the picture keeps the most recently published item of each.
 */
export async function listFeatured(dataSource: DataSource): Promise<{ items: ItemCard[] }> {
  const rank = new Map(FEATURED_BASES.map((base, i) => [featuredImagePath(base), i]));
  const rows = await dataSource
    .getRepository(ItemEntity)
    .createQueryBuilder("i")
    .distinctOn(["i.imagePath"])
    .where("i.status = 'published' AND i.imagePath IN (:...paths)", { paths: [...rank.keys()] })
    .orderBy("i.imagePath")
    .addOrderBy("i.publishedAt", "DESC")
    .addOrderBy("i.id", "DESC")
    .getMany();
  const ordered = rows.sort((a, b) => rank.get(a.imagePath!)! - rank.get(b.imagePath!)!);
  return { items: ordered.slice(0, FEATURED_LIMIT).map(cardFromItem) };
}
export type Facets = Record<FacetName, Record<string, number>>;

export interface SearchResult {
  items: ItemCard[];
  nextCursor: string | null;
  total: number;
  matchMode: MatchMode;
  /** Set when nothing matched literally and these results answer a corrected query. */
  didYouMean: Correction | null;
  /** Close product names on sale (first page only, at most 3). */
  suggestions: string[];
  facets: Facets;
}

const FACET_NAMES = Object.keys(FACET_COLUMNS) as FacetName[];

/** Keys that make the next page start right after `row`, in the sort's own key order. */
function cursorKeys(f: SearchFilters, row: CardRow): string[] {
  switch (f.sort) {
    case "recent":
      return [row.k_ts, row.id];
    case "price_asc":
    case "price_desc":
      return [String(row.price_cents), row.id];
    case "relevance":
      return [row.k_rel!, row.k_ts, row.id];
  }
}

async function fetchPage(
  dataSource: DataSource,
  f: SearchFilters,
  mode: MatchMode,
  cursor: SearchCursor | null,
): Promise<CardRow[]> {
  const { sql, params } = buildItemsSql(f, mode, cursor);
  // Raw SQL (S1 exception): see search/query.ts.
  return dataSource.query(sql, params);
}

interface Understood {
  filters: SearchFilters;
  mode: MatchMode;
  rows: CardRow[];
  reading?: CursorReading;
  suggestions: string[];
}

/** The filters that a reading of the text query really runs with. */
function applyReading(f: SearchFilters, r: Reading): SearchFilters {
  return {
    ...f,
    q: r.text,
    category: r.category ? [r.category] : f.category,
    sort: r.text === null && f.sort === "relevance" ? "recent" : f.sort,
  };
}

/**
 * First page of a text query. Each step runs only when the previous one found nothing:
 * literal (with nicknames and category words), corrected against the names on sale, and
 * trigram word similarity over the titles.
 */
async function understand(dataSource: DataSource, f: SearchFilters): Promise<Understood> {
  const attempt = async (r: Reading, correction: Correction | null, suggestions: string[]) => {
    const filters = applyReading(f, r);
    const mode: MatchMode = r.text === null ? "none" : "fulltext";
    const rows = await fetchPage(dataSource, filters, mode, null);
    return { filters, mode, rows, reading: { ...r, correction }, suggestions };
  };

  const literal = await attempt(readLiterally(f.q!, f.category), null, []);
  if (literal.rows.length > 0) return literal;

  const { reading, correction, suggestions } = correct(f.q!, await catalogNames(dataSource), f.category);
  if (reading) {
    const corrected = await attempt(reading, correction, suggestions);
    if (corrected.rows.length > 0) return corrected;
  }

  const rows = await fetchPage(dataSource, f, "fuzzy", null);
  return { filters: f, mode: rows.length > 0 ? "fuzzy" : "fulltext", rows, suggestions };
}

/**
 * Items page + exact total + facet counts: 1 + 1 + 4 queries, no per-row queries. They are
 * independent, so they run concurrently on the pool.
 *
 * A text query is first understood (see `understand`). Later pages reuse the reading and the
 * match mode recorded in the cursor, so two result sets are never mixed within one walk.
 */
export async function searchItems(
  dataSource: DataSource,
  f: SearchFilters,
  cursor: SearchCursor | null,
): Promise<SearchResult> {
  let u: Understood;
  if (cursor) {
    const { mode, reading } = cursor;
    const filters = reading ? applyReading(f, reading) : f;
    u = { filters, mode, rows: await fetchPage(dataSource, filters, mode, cursor), reading, suggestions: [] };
  } else if (f.q === null) {
    u = { filters: f, mode: "none", rows: await fetchPage(dataSource, f, "none", null), suggestions: [] };
  } else {
    u = await understand(dataSource, f);
  }
  const { filters, mode, rows, reading } = u;

  const count = buildCountSql(filters, mode);
  const [countRows, ...facetRows] = await Promise.all([
    dataSource.query(count.sql, count.params) as Promise<Array<{ n: number }>>,
    ...FACET_NAMES.map((name) => {
      const { sql, params } = buildFacetSql(filters, mode, name);
      return dataSource.query(sql, params) as Promise<Array<{ value: string; n: number }>>;
    }),
  ]);

  const facets = {} as Facets;
  FACET_NAMES.forEach((name, i) => {
    facets[name] = Object.fromEntries((facetRows[i] ?? []).map((r) => [r.value, r.n]));
  });

  const page = rows.slice(0, f.limit);
  const last = page[page.length - 1];
  const nextCursor =
    rows.length > f.limit && last
      ? encodeSearchCursor({ sort: filters.sort, q: f.q, mode, keys: cursorKeys(filters, last), reading })
      : null;
  const didYouMean = reading?.correction ?? null;

  return {
    items: page.map(toItemCard),
    nextCursor,
    total: countRows[0]?.n ?? 0,
    // Clients treat "fuzzy" as "not literally what you typed", which a correction also is.
    matchMode: didYouMean ? "fuzzy" : f.q !== null && mode === "none" ? "fulltext" : mode,
    didYouMean,
    suggestions: u.suggestions,
    facets,
  };
}

export async function listBrands(
  dataSource: DataSource,
  categories: string[],
): Promise<Array<{ brand: string; count: number }>> {
  const qb = dataSource
    .getRepository(ItemEntity)
    .createQueryBuilder("i")
    .select("i.brand", "brand")
    .addSelect("count(*)::int", "n")
    .where("i.status = 'published'")
    .groupBy("i.brand")
    .orderBy("n", "DESC")
    .addOrderBy("i.brand", "ASC")
    .limit(30);
  // One category stays a plain equality (what the partial category/price index serves).
  if (categories.length === 1) qb.andWhere("i.category = :category", { category: categories[0] });
  else if (categories.length > 1) qb.andWhere("i.category IN (:...categories)", { categories });
  const found = await qb.getRawMany<{ brand: string; n: number }>();
  return found.map((r) => ({ brand: r.brand, count: r.n }));
}
