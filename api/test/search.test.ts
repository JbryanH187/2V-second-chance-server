import request from "supertest";
import type { Express } from "express";
import type { DataSource, QueryRunner } from "typeorm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildItemsSql, parseSearchQuery } from "../src/search/query.ts";
import { bootstrap } from "./helpers/items.ts";

// S2/S3: public catalog search against the real relevo_test database.

let dataSource: DataSource;
let app: Express;
let sellerId: string;

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const BASE = Date.parse("2026-12-01T10:00:00Z");
const hour = (h: number) => new Date(BASE + h * 3_600_000).toISOString();

interface Fixture {
  n: number;
  title: string;
  category: string;
  brand: string;
  model: string;
  condition?: string;
  priceCents: number;
  city?: string;
  status?: string;
  publishedAtHour: number;
  size?: string;
  fit?: string;
  sleeve?: string;
  occasion?: string;
  colorFamily?: string;
  description?: string;
}

async function insertItem(f: Fixture, publishedAt?: string): Promise<string> {
  const clothing = f.category === "clothing";
  const status = f.status ?? "published";
  await dataSource.query(
    `INSERT INTO items (id, seller_id, title, description, category, brand, model, condition,
       price_cents, original_price_cents, city, status, published_at, reserved_by, reserved_at,
       size, fit, color, material, occasion, sleeve, color_family, tech_features)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $9 + 10000, $10, $11, $12,
       CASE WHEN $11 = 'reserved' THEN $2::uuid END,
       CASE WHEN $11 = 'reserved' THEN now() END,
       $13, $14, $15, $16, $17, $18, $19, '{}')`,
    [
      uuid(f.n), sellerId, f.title, f.description ?? "", f.category, f.brand, f.model,
      f.condition ?? "very_good", f.priceCents, f.city ?? "Culiacán", status,
      publishedAt ?? hour(f.publishedAtHour),
      clothing ? f.size : null, clothing ? f.fit : null,
      clothing ? "Azul" : null, clothing ? "Algodón" : null,
      clothing ? f.occasion : null, clothing ? f.sleeve : null, clothing ? f.colorFamily : null,
    ],
  );
  return uuid(f.n);
}

const FIXTURES: Fixture[] = [
  { n: 1, title: "iPhone 12 128 GB", category: "phones", brand: "Apple", model: "iPhone 12", condition: "very_good", priceCents: 650000, city: "Guadalajara", publishedAtHour: 1, description: "iPhone en muy buen estado" },
  { n: 2, title: "Samsung Galaxy A54 128 GB", category: "phones", brand: "Samsung", model: "Galaxy A54", condition: "good", priceCents: 400000, city: "Culiacán", publishedAtHour: 2 },
  { n: 3, title: "MacBook Air M1", category: "laptops", brand: "Apple", model: "MacBook Air", condition: "like_new", priceCents: 1500000, city: "Ciudad de México", publishedAtHour: 3 },
  { n: 4, title: "Cámara Canon EOS M50", category: "cameras", brand: "Canon", model: "EOS M50", condition: "very_good", priceCents: 800000, city: "Guadalajara", publishedAtHour: 4 },
  { n: 5, title: "Audífonos Sony WH-1000XM4", category: "audio", brand: "Sony", model: "WH-1000XM4", condition: "like_new", priceCents: 400000, city: "Monterrey", publishedAtHour: 5 },
  { n: 6, title: "iPhone 11 64 GB", category: "phones", brand: "Apple", model: "iPhone 11", condition: "good", priceCents: 400000, city: "Culiacán", publishedAtHour: 5 },
  { n: 7, title: "Camisa de lino azul", category: "clothing", brand: "Zara", model: "Lino slim", condition: "very_good", priceCents: 45000, city: "Culiacán", publishedAtHour: 7, size: "M", fit: "men", sleeve: "long", occasion: "sea", colorFamily: "sea" },
  { n: 8, title: "Camisa pescador manga corta", category: "clothing", brand: "Columbia", model: "PFG", condition: "like_new", priceCents: 60000, city: "Mazatlán", publishedAtHour: 8, size: "L", fit: "men", sleeve: "short", occasion: "sea", colorFamily: "sea" },
  { n: 9, title: "Guayabera blanca", category: "clothing", brand: "Zara", model: "Guayabera", condition: "good", priceCents: 50000, city: "Culiacán", publishedAtHour: 9, size: "M", fit: "unisex", sleeve: "short", occasion: "ranch", colorFamily: "neutral" },
  { n: 10, title: "Chamarra ligera", category: "clothing", brand: "Patagonia", model: "Houdini", condition: "very_good", priceCents: 120000, city: "Hermosillo", publishedAtHour: 10, size: "XL", fit: "unisex", sleeve: "long", occasion: "trail", colorFamily: "desert" },
  // Never public: every status other than published.
  { n: 11, title: "iPhone borrador", category: "phones", brand: "Apple", model: "iPhone X", priceCents: 100000, status: "draft", publishedAtHour: 11 },
  { n: 12, title: "iPhone pausado", category: "phones", brand: "Apple", model: "iPhone X", priceCents: 100000, status: "paused", publishedAtHour: 12 },
  { n: 13, title: "iPhone reservado", category: "phones", brand: "Apple", model: "iPhone X", priceCents: 100000, status: "reserved", publishedAtHour: 13 },
  { n: 14, title: "iPhone vendido", category: "phones", brand: "Apple", model: "iPhone X", priceCents: 100000, status: "sold", publishedAtHour: 14 },
];

// Published items, newest first: ties on published_at (5 and 6) are broken by id desc.
const RECENT_ORDER = [10, 9, 8, 7, 6, 5, 4, 3, 2, 1].map(uuid);

interface Card {
  id: string;
  title: string;
  priceCents: number;
}
interface Page {
  items: Card[];
  nextCursor: string | null;
  total: number;
  matchMode: string;
  facets: Record<string, Record<string, number>>;
}

async function search(qs: string): Promise<{ status: number; body: Page & Record<string, unknown> }> {
  const res = await request(app).get(`/api/items${qs ? `?${qs}` : ""}`);
  return { status: res.status, body: res.body };
}

async function ok(qs: string): Promise<Page> {
  const res = await search(qs);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body;
}

const ids = (p: Page) => p.items.map((i) => i.id);

async function expectValidation(qs: string, path?: string): Promise<void> {
  const res = await search(qs);
  expect(res.status, qs).toBe(400);
  expect(res.body.error).toBe("validation_error");
  expect(Array.isArray(res.body.details)).toBe(true);
  if (path) {
    const details = res.body.details as Array<{ path: string; message: string }>;
    expect(details.map((d) => d.path)).toContain(path);
  }
}

async function allPages(qs: string): Promise<string[]> {
  const out: string[] = [];
  let cursor: string | null = null;
  for (let guard = 0; guard < 20; guard++) {
    const page: Page = await ok(`${qs}${cursor ? `&cursor=${cursor}` : ""}`);
    out.push(...ids(page));
    cursor = page.nextCursor;
    if (!cursor) return out;
  }
  throw new Error("pagination did not terminate");
}

beforeAll(async () => {
  ({ dataSource, app } = await bootstrap());
  await dataSource.query("TRUNCATE outbox_events, idempotency_keys, items CASCADE");
  const [seller] = await dataSource.query(`SELECT id FROM users WHERE username = 'vendedor'`);
  sellerId = seller.id as string;
  for (const f of FIXTURES) await insertItem(f);
  await dataSource.query("ANALYZE items");
});

afterAll(async () => {
  await dataSource.query("TRUNCATE outbox_events, idempotency_keys, items CASCADE");
  await dataSource.destroy();
});

describe("GET /api/items: basics", () => {
  it("is public and returns only published items, with the ItemCard shape", async () => {
    const page = await ok("limit=48");
    expect(page.total).toBe(10);
    expect(page.items).toHaveLength(10);
    expect(page.nextCursor).toBeNull();
    expect(page.matchMode).toBe("none");
    expect(page.items.map((i) => i.title).join()).not.toMatch(/borrador|pausado|reservado|vendido/);
    const phone = page.items.find((i) => i.id === uuid(1))!;
    expect(phone).toEqual({
      id: uuid(1),
      title: "iPhone 12 128 GB",
      priceCents: 650000,
      originalPriceCents: 660000,
      condition: "very_good",
      category: "phones",
      brand: "Apple",
      model: "iPhone 12",
      city: "Guadalajara",
      imagePath: null,
      excerpt: "iPhone en muy buen estado", // the contract adds this field to every card
      publishedAt: hour(1),
      size: null,
      fit: null,
      sleeve: null,
      occasion: null,
      color: null,
      colorFamily: null,
      techFeatures: [],
    });
    const shirt = page.items.find((i) => i.id === uuid(7)) as unknown as Record<string, unknown>;
    expect(shirt).toMatchObject({
      size: "M", fit: "men", sleeve: "long", occasion: "sea", color: "Azul", colorFamily: "sea",
    });
    expect(shirt).not.toHaveProperty("description");
    expect(shirt).not.toHaveProperty("sellerId");
  });

  it("ignores unknown parameters", async () => {
    const page = await ok("limit=48&foo=bar&status=draft");
    expect(page.total).toBe(10);
  });

  it("defaults to limit 24 and sort recent", async () => {
    const page = await ok("");
    expect(ids(page)).toEqual(RECENT_ORDER);
  });

  it("limits the page size and reports the exact total", async () => {
    const page = await ok("limit=4");
    expect(page.items).toHaveLength(4);
    expect(page.total).toBe(10);
    expect(page.nextCursor).toEqual(expect.any(String));
  });
});

describe("GET /api/items: filters", () => {
  it("filters by one category, and by several", async () => {
    const one = await ok("category=phones&limit=48");
    expect(ids(one).sort()).toEqual([uuid(1), uuid(2), uuid(6)].sort());
    expect(one.total).toBe(3);
    const many = await ok("category=phones,laptops&limit=48");
    expect(many.total).toBe(4);
    const repeated = await ok("category=phones&category=laptops&limit=48");
    expect(repeated.total).toBe(4);
  });

  it("filters by condition (multi)", async () => {
    expect((await ok("condition=like_new")).total).toBe(3);
    expect((await ok("condition=like_new,good")).total).toBe(6);
  });

  it("filters by brand, case-insensitive exact and multi", async () => {
    expect((await ok("brand=apple")).total).toBe(3);
    expect((await ok("brand=APPLE,samsung")).total).toBe(4);
    expect((await ok("brand=app")).total).toBe(0);
  });

  it("filters by city, case-insensitive exact", async () => {
    const page = await ok("city=culiac%C3%A1n&limit=48");
    expect(page.total).toBe(4);
    expect((await ok("city=guadalajara")).total).toBe(2);
    expect((await ok("city=guada")).total).toBe(0);
  });

  it("applies price bounds in pesos (inclusive) and converts them to cents", async () => {
    const page = await ok("minPrice=4000&maxPrice=6500&limit=48");
    expect(ids(page).sort()).toEqual([uuid(1), uuid(2), uuid(5), uuid(6)].sort());
    expect((await ok("minPrice=15000")).total).toBe(1);
    expect((await ok("maxPrice=450")).total).toBe(1);
    expect((await ok("minPrice=4000&maxPrice=4000")).total).toBe(3);
  });

  it("implies category=clothing when a clothing facet is present", async () => {
    const size = await ok("size=M&limit=48");
    expect(ids(size).sort()).toEqual([uuid(7), uuid(9)].sort());
    const multi = await ok("size=M,L&sleeve=short&occasion=sea,ranch&limit=48");
    expect(ids(multi).sort()).toEqual([uuid(8), uuid(9)].sort());
    expect((await ok("fit=unisex")).total).toBe(2);
    expect((await ok("sleeve=long")).total).toBe(2);
    expect((await ok("occasion=trail")).total).toBe(1);
    expect((await ok("colorFamily=sea,desert")).total).toBe(3);
    // An explicit non-clothing category contradicts the implied one: nothing matches.
    expect((await ok("category=phones&size=M")).total).toBe(0);
    expect((await ok("category=phones,clothing&size=M")).total).toBe(2);
  });

  it("S3: techFeatures requires every selected feature, implies clothing and drives page, total and facets", async () => {
    await dataSource.query(`UPDATE items SET tech_features = $2::text[] WHERE id = $1`, [uuid(7), ["upf50", "vented"]]);
    await dataSource.query(`UPDATE items SET tech_features = $2::text[] WHERE id = $1`, [uuid(8), ["upf50"]]);
    await dataSource.query(`UPDATE items SET tech_features = $2::text[] WHERE id = $1`, [uuid(10), ["upf50", "vented", "quick_dry"]]);
    try {
      const one = await ok("techFeatures=upf50&limit=48");
      expect(ids(one).sort()).toEqual([uuid(7), uuid(8), uuid(10)].sort());
      expect(one.total).toBe(3);

      const both = await ok("techFeatures=upf50,vented&limit=48");
      expect(ids(both).sort()).toEqual([uuid(7), uuid(10)].sort());
      expect(both.total).toBe(2);
      expect(both.facets.category).toEqual({ clothing: 2 });
      expect(both.facets.size).toEqual({ M: 1, XL: 1 });
      expect((await ok("techFeatures=upf50&techFeatures=quick_dry")).total).toBe(1);

      // Implies clothing: an explicit non-clothing category contradicts it.
      expect((await ok("category=phones&techFeatures=upf50")).total).toBe(0);
      await expectValidation("techFeatures=upf50,waterproof", "techFeatures");
    } finally {
      await dataSource.query(`UPDATE items SET tech_features = '{}' WHERE category = 'clothing'`);
    }
  });

  it("combines filters with AND", async () => {
    const page = await ok(
      "category=phones&condition=good&brand=apple&city=culiac%C3%A1n&maxPrice=5000&limit=48",
    );
    expect(ids(page)).toEqual([uuid(6)]);
    expect(page.total).toBe(1);
  });

  it("combines a text query with filters", async () => {
    const page = await ok("q=iphone&category=phones&maxPrice=5000");
    expect(ids(page)).toEqual([uuid(6)]);
  });
});

describe("GET /api/items: text search", () => {
  it("finds items by full text with matchMode fulltext, published only", async () => {
    const page = await ok("q=iphone&limit=48");
    expect(page.matchMode).toBe("fulltext");
    expect(ids(page).sort()).toEqual([uuid(1), uuid(6)].sort());
    expect(page.total).toBe(2);
  });

  it("is accent-insensitive in both directions", async () => {
    const a = await ok("q=camara");
    expect(a.matchMode).toBe("fulltext");
    expect(ids(a)).toEqual([uuid(4)]);
    const b = await ok(`q=${encodeURIComponent("Cámara")}`);
    expect(ids(b)).toEqual([uuid(4)]);
    const c = await ok("q=audifonos");
    expect(ids(c)).toEqual([uuid(5)]);
  });

  it("trims the query and treats a blank one as absent", async () => {
    const trimmed = await ok("q=%20%20iphone%20%20");
    expect(trimmed.matchMode).toBe("fulltext");
    expect(trimmed.total).toBe(2);
    const blank = await ok("q=%20%20");
    expect(blank.matchMode).toBe("none");
    expect(blank.total).toBe(10);
  });

  it("falls back to trigram matching for typos and reports matchMode fuzzy", async () => {
    const page = await ok("q=samsumg");
    expect(page.matchMode).toBe("fuzzy");
    expect(ids(page)).toEqual([uuid(2)]);
    expect(page.total).toBe(1);
    expect(page.facets.category).toEqual({ phones: 1 });
  });

  it("returns an empty fulltext result when nothing matches even fuzzily", async () => {
    const page = await ok("q=zzzzzzzz");
    expect(page.items).toEqual([]);
    expect(page.total).toBe(0);
    expect(page.nextCursor).toBeNull();
    expect(page.matchMode).toBe("fulltext");
    expect(page.facets).toEqual({ category: {}, condition: {}, size: {}, colorFamily: {} });
  });

  it("rejects a query longer than 100 characters", async () => {
    await expectValidation(`q=${"a".repeat(101)}`, "q");
    expect((await search(`q=${"a".repeat(100)}`)).status).toBe(200);
  });
});

describe("GET /api/items: sorting", () => {
  it("sorts recent by published_at desc then id desc", async () => {
    expect(ids(await ok("sort=recent&limit=48"))).toEqual(RECENT_ORDER);
  });

  it("sorts by price ascending, ties broken by id ascending", async () => {
    const page = await ok("sort=price_asc&limit=48");
    expect(page.items.map((i) => i.priceCents)).toEqual(
      [45000, 50000, 60000, 120000, 400000, 400000, 400000, 650000, 800000, 1500000],
    );
    const tied = page.items.filter((i) => i.priceCents === 400000).map((i) => i.id);
    expect(tied).toEqual([uuid(2), uuid(5), uuid(6)]);
  });

  it("sorts by price descending, ties broken by id descending", async () => {
    const page = await ok("sort=price_desc&limit=48");
    expect(page.items.map((i) => i.priceCents)).toEqual(
      [1500000, 800000, 650000, 400000, 400000, 400000, 120000, 60000, 50000, 45000],
    );
    const tied = page.items.filter((i) => i.priceCents === 400000).map((i) => i.id);
    expect(tied).toEqual([uuid(6), uuid(5), uuid(2)]);
  });

  it("sorts by relevance when there is a query, ties by recency", async () => {
    const page = await ok("q=iphone&sort=relevance&limit=48");
    expect(page.matchMode).toBe("fulltext");
    expect(ids(page)).toHaveLength(2);
    expect(ids(page).sort()).toEqual([uuid(1), uuid(6)].sort());
    const fuzzy = await ok("q=samsumg&sort=relevance");
    expect(fuzzy.matchMode).toBe("fuzzy");
    expect(ids(fuzzy)).toEqual([uuid(2)]);
  });

  it("rejects relevance without a query, and unknown sorts", async () => {
    await expectValidation("sort=relevance", "sort");
    await expectValidation("sort=relevance&q=%20", "sort");
    await expectValidation("sort=cheapest", "sort");
  });
});

describe("GET /api/items: validation", () => {
  it("rejects bad values with validation_error and details", async () => {
    await expectValidation("limit=0", "limit");
    await expectValidation("limit=49", "limit");
    await expectValidation("limit=abc", "limit");
    await expectValidation("limit=2.5", "limit");
    await expectValidation("category=bogus", "category");
    await expectValidation("category=phones,bogus", "category");
    await expectValidation("condition=mint", "condition");
    await expectValidation("size=XXXL", "size");
    await expectValidation("fit=kids", "fit");
    await expectValidation("sleeve=none", "sleeve");
    await expectValidation("occasion=party", "occasion");
    await expectValidation("colorFamily=pink", "colorFamily");
    await expectValidation("minPrice=-1", "minPrice");
    await expectValidation("minPrice=abc", "minPrice");
    await expectValidation("maxPrice=1.5", "maxPrice");
    await expectValidation("minPrice=500&maxPrice=100", "minPrice");
    await expectValidation("city=a&city=b", "city");
  });

  it("S4: a NUL character in q, brand or city is a 400, not a driver error", async () => {
    for (const name of ["q", "brand", "city"]) {
      await expectValidation(`${name}=a%00b`, name);
    }
  });

  it("reports every problem at once", async () => {
    const res = await search("limit=0&sort=bogus&category=bogus");
    expect(res.status).toBe(400);
    expect((res.body.details as unknown[]).length).toBe(3);
  });
});

describe("GET /api/items: keyset pagination", () => {
  it("walks 10 rows in 3 pages exactly once and in order (recent)", async () => {
    const p1 = await ok("limit=4");
    const p2 = await ok(`limit=4&cursor=${p1.nextCursor}`);
    const p3 = await ok(`limit=4&cursor=${p2.nextCursor}`);
    expect([p1.items.length, p2.items.length, p3.items.length]).toEqual([4, 4, 2]);
    expect(p1.nextCursor).toEqual(expect.any(String));
    expect(p2.nextCursor).toEqual(expect.any(String));
    expect(p3.nextCursor).toBeNull();
    expect([...ids(p1), ...ids(p2), ...ids(p3)]).toEqual(RECENT_ORDER);
    // total and facets describe the whole filtered set on every page.
    expect([p1.total, p2.total, p3.total]).toEqual([10, 10, 10]);
  });

  it("paginates every sort with ties and returns the same order as one big page", async () => {
    for (const sort of ["recent", "price_asc", "price_desc"]) {
      const whole = ids(await ok(`sort=${sort}&limit=48`));
      expect(await allPages(`sort=${sort}&limit=3`), sort).toEqual(whole);
      expect(await allPages(`sort=${sort}&limit=1`), sort).toEqual(whole);
    }
  });

  it("paginates relevance (fulltext and fuzzy) without gaps or duplicates", async () => {
    const whole = ids(await ok("q=iphone&sort=relevance&limit=48"));
    expect(await allPages("q=iphone&sort=relevance&limit=1")).toEqual(whole);
    const fuzzyWhole = ids(await ok("q=iphonee&sort=relevance&limit=48"));
    expect(fuzzyWhole.length).toBeGreaterThan(0);
    expect(await allPages("q=iphonee&sort=relevance&limit=1")).toEqual(fuzzyWhole);
  });

  it("keeps the fuzzy mode on later pages", async () => {
    const p1 = await ok("q=iphonee&limit=1");
    expect(p1.matchMode).toBe("fuzzy");
    const p2 = await ok(`q=iphonee&limit=1&cursor=${p1.nextCursor}`);
    expect(p2.matchMode).toBe("fuzzy");
    expect(p2.total).toBe(p1.total);
  });

  it("paginates filtered results", async () => {
    const whole = ids(await ok("category=phones,clothing&minPrice=400&limit=48"));
    expect(await allPages("category=phones,clothing&minPrice=400&limit=2")).toEqual(whole);
  });

  it("is stable when a new item is published between page requests", async () => {
    const p1 = await ok("limit=4");
    const newId = await insertItem(
      { n: 99, title: "Recién publicado", category: "phones", brand: "Apple", model: "iPhone 15", priceCents: 1000, publishedAtHour: 0 },
      hour(500),
    );
    try {
      const fresh = await ok("limit=4");
      expect(ids(fresh)[0]).toBe(newId);
      const p2 = await ok(`limit=4&cursor=${p1.nextCursor}`);
      const p3 = await ok(`limit=4&cursor=${p2.nextCursor}`);
      const walked = [...ids(p1), ...ids(p2), ...ids(p3)];
      expect(walked).toEqual(RECENT_ORDER);
      expect(walked).not.toContain(newId);
    } finally {
      await dataSource.query(`DELETE FROM items WHERE id = $1`, [newId]);
    }
  });

  it("rejects an invalid cursor", async () => {
    await expectValidation("cursor=not-a-cursor", "cursor");
    await expectValidation(`cursor=${Buffer.from("[1,2]").toString("base64url")}`, "cursor");
    await expectValidation(`cursor=${Buffer.from("{}").toString("base64url")}`, "cursor");
    await expectValidation(
      `cursor=${Buffer.from(JSON.stringify({ s: "recent", q: null, m: "none", k: ["x", "y"] })).toString("base64url")}`,
      "cursor",
    );
  });

  it("S4: a cursor with an impossible date, an int outside int4 or an out-of-range rank is a 400", async () => {
    const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
    const TS = "2026-01-01T00:00:00.000000Z";
    const cursors: Array<[string, unknown]> = [
      ["sort=recent", { s: "recent", q: null, m: "none", k: ["2026-99-99T00:00:00.000000Z", uuid(1)] }],
      ["sort=recent", { s: "recent", q: null, m: "none", k: ["2026-02-30T00:00:00.000000Z", uuid(1)] }],
      ["sort=recent", { s: "recent", q: null, m: "none", k: ["2026-01-01T99:00:00.000000Z", uuid(1)] }],
      ["sort=price_asc", { s: "price_asc", q: null, m: "none", k: ["9999999999", uuid(1)] }],
      ["sort=price_desc", { s: "price_desc", q: null, m: "none", k: ["2147483648", uuid(1)] }],
      ["q=iphone&sort=relevance", { s: "relevance", q: "iphone", m: "fulltext", k: ["1e999", TS, uuid(1)] }],
      ["q=iphone&sort=relevance", { s: "relevance", q: "iphone", m: "fulltext", k: ["1", "2026-02-30T00:00:00.000000Z", uuid(1)] }],
    ];
    for (const [qs, cursor] of cursors) await expectValidation(`${qs}&cursor=${enc(cursor)}`, "cursor");
    // The same shapes with in-range values are accepted.
    await ok(`sort=price_asc&cursor=${enc({ s: "price_asc", q: null, m: "none", k: ["2147483647", uuid(1)] })}`);
    await ok(`sort=recent&cursor=${enc({ s: "recent", q: null, m: "none", k: ["2026-02-28T23:59:59.000000Z", uuid(1)] })}`);
  });

  it("rejects a cursor issued for another sort or another query", async () => {
    const recent = await ok("limit=2");
    await expectValidation(`sort=price_asc&cursor=${recent.nextCursor}`, "cursor");
    await expectValidation(`sort=price_desc&cursor=${recent.nextCursor}`, "cursor");
    const price = await ok("sort=price_asc&limit=2");
    await expectValidation(`sort=recent&cursor=${price.nextCursor}`, "cursor");
    await expectValidation(`cursor=${price.nextCursor}`, "cursor");
    const text = await ok("q=iphone&limit=1");
    await expectValidation(`q=camara&cursor=${text.nextCursor}`, "cursor");
    await expectValidation(`cursor=${text.nextCursor}`, "cursor");
    await expectValidation(`q=iphone&sort=relevance&cursor=${text.nextCursor}`, "cursor");
  });
});

describe("GET /api/items: total and facets", () => {
  it("counts the whole set per facet value and omits zeros", async () => {
    const page = await ok("limit=1");
    expect(page.facets.category).toEqual({
      phones: 3, laptops: 1, cameras: 1, audio: 1, clothing: 4,
    });
    expect(page.facets.condition).toEqual({ like_new: 3, very_good: 4, good: 3 });
    expect(page.facets.size).toEqual({ M: 2, L: 1, XL: 1 });
    expect(page.facets.colorFamily).toEqual({ sea: 2, neutral: 1, desert: 1 });
    expect(Object.keys(page.facets).sort()).toEqual(["category", "colorFamily", "condition", "size"]);
  });

  it("is disjunctive: a facet ignores its own filter but honours the others", async () => {
    const page = await ok("category=phones&limit=1");
    expect(page.total).toBe(3);
    // category counts still show every category...
    expect(page.facets.category).toEqual({
      phones: 3, laptops: 1, cameras: 1, audio: 1, clothing: 4,
    });
    // ...while the other facets only count phones.
    expect(page.facets.condition).toEqual({ very_good: 1, good: 2 });
    expect(page.facets.size).toEqual({});

    const cond = await ok("category=phones&condition=good&limit=1");
    expect(cond.total).toBe(2);
    expect(cond.facets.condition).toEqual({ very_good: 1, good: 2 });
    expect(cond.facets.category).toEqual({ phones: 2, clothing: 1 });
  });

  it("applies the same disjunctive rule to clothing facets", async () => {
    const page = await ok("size=M&limit=1");
    expect(page.total).toBe(2);
    expect(page.facets.size).toEqual({ M: 2, L: 1, XL: 1 });
    expect(page.facets.colorFamily).toEqual({ sea: 1, neutral: 1 });
    expect(page.facets.category).toEqual({ clothing: 2 });
    expect(page.facets.condition).toEqual({ very_good: 1, good: 1 });

    const both = await ok("size=M&colorFamily=sea&limit=1");
    expect(both.total).toBe(1);
    expect(both.facets.size).toEqual({ M: 1, L: 1 });
    expect(both.facets.colorFamily).toEqual({ sea: 1, neutral: 1 });
  });

  it("counts facets for the text query, in the matched mode", async () => {
    const full = await ok("q=iphone");
    expect(full.facets.category).toEqual({ phones: 2 });
    expect(full.facets.condition).toEqual({ very_good: 1, good: 1 });
    const fuzzy = await ok("q=samsumg");
    expect(fuzzy.facets.condition).toEqual({ good: 1 });
  });
});

describe("GET /api/facets/brands", () => {
  it("lists published brands with counts, most frequent first", async () => {
    const res = await request(app).get("/api/facets/brands");
    expect(res.status).toBe(200);
    expect(res.body.brands).toEqual([
      { brand: "Apple", count: 3 },
      { brand: "Zara", count: 2 },
      { brand: "Canon", count: 1 },
      { brand: "Columbia", count: 1 },
      { brand: "Patagonia", count: 1 },
      { brand: "Samsung", count: 1 },
      { brand: "Sony", count: 1 },
    ]);
  });

  it("filters by category (multi) and validates it", async () => {
    const phones = await request(app).get("/api/facets/brands?category=phones");
    expect(phones.body.brands).toEqual([
      { brand: "Apple", count: 2 },
      { brand: "Samsung", count: 1 },
    ]);
    const clothing = await request(app).get("/api/facets/brands?category=clothing,audio");
    expect(clothing.body.brands.map((b: { brand: string }) => b.brand)).toEqual([
      "Zara", "Columbia", "Patagonia", "Sony",
    ]);
    const bad = await request(app).get("/api/facets/brands?category=bogus");
    expect(bad.status).toBe(400);
    expect(bad.body.error).toBe("validation_error");
  });

  it("returns at most 30 brands", async () => {
    for (let i = 0; i < 35; i++) {
      await insertItem({
        n: 200 + i, title: `Marca extra ${i}`, category: "audio", brand: `Extra${String(i).padStart(2, "0")}`,
        model: "X", priceCents: 1000 + i, publishedAtHour: 20,
      });
    }
    try {
      const res = await request(app).get("/api/facets/brands");
      expect(res.body.brands).toHaveLength(30);
    } finally {
      await dataSource.query(`DELETE FROM items WHERE brand LIKE 'Extra%'`);
    }
  });
});

describe("query plans", () => {
  // A 10-row table makes any plan look cheap, so plans are checked on ~20k synthetic rows.
  beforeAll(async () => {
    await dataSource.query(
      `INSERT INTO items (seller_id, title, category, brand, model, condition, price_cents, city,
         status, published_at, size, fit, color, material, occasion, sleeve, color_family)
       SELECT $1, 'Articulo sintetico ' || g, c.cat, 'Marca' || (g % 40), 'Modelo' || (g % 90),
              (ARRAY['like_new', 'very_good', 'good'])[1 + g % 3], 10000 + (g * 37) % 900000,
              'Culiacan', 'published', now() - (g || ' minutes')::interval,
              CASE WHEN c.cat = 'clothing' THEN (ARRAY['XS', 'S', 'M', 'L', 'XL', 'XXL'])[1 + g % 6] END,
              CASE WHEN c.cat = 'clothing' THEN (ARRAY['men', 'women', 'unisex'])[1 + g % 3] END,
              CASE WHEN c.cat = 'clothing' THEN 'Azul' END,
              CASE WHEN c.cat = 'clothing' THEN 'Algodon' END,
              CASE WHEN c.cat = 'clothing' THEN (ARRAY['sea', 'trail', 'ranch', 'city'])[1 + g % 4] END,
              CASE WHEN c.cat = 'clothing' THEN (ARRAY['long', 'short'])[1 + g % 2] END,
              CASE WHEN c.cat = 'clothing' THEN (ARRAY['sea', 'desert', 'sunset', 'neutral'])[1 + g % 4] END
         FROM generate_series(1, 20000) AS g,
              LATERAL (SELECT (ARRAY['phones', 'laptops', 'tablets', 'consoles', 'audio', 'cameras',
                                     'wearables', 'appliances', 'clothing'])[1 + g % 9] AS cat) AS c`,
      [sellerId],
    );
    await dataSource.query("ANALYZE items");
  });

  async function explain(qs: string, mode: "fulltext" | "fuzzy" | "none" = "none"): Promise<string> {
    const parsed = parseSearchQuery(Object.fromEntries(new URLSearchParams(qs)));
    if (!parsed.ok) throw new Error(JSON.stringify(parsed.details));
    const { sql, params } = buildItemsSql(parsed.filters, mode, null);
    const qr: QueryRunner = dataSource.createQueryRunner();
    await qr.connect();
    try {
      await qr.startTransaction();
      await qr.query("SET LOCAL enable_seqscan = off");
      const rows: Array<Record<string, string>> = await qr.query(`EXPLAIN ${sql}`, params);
      await qr.rollbackTransaction();
      return rows.map((r) => r["QUERY PLAN"]).join("\n");
    } finally {
      await qr.release();
    }
  }

  it("serves clothing facet filters from a clothing partial index", async () => {
    const plan = await explain("size=M,L&sleeve=short&occasion=sea&sort=price_asc");
    expect(plan).toMatch(/items_published_clothing_idx/);
    expect(plan).not.toMatch(/Seq Scan/);
    const color = await explain("colorFamily=sea&sort=price_asc");
    expect(color).toMatch(/items_published_clothing_color_idx|items_published_clothing_idx/);
  });

  it("serves the default feed from the published feed index", async () => {
    expect(await explain("")).toMatch(/items_published_feed_idx/);
  });

  it("serves category + price ordering from the category price index", async () => {
    expect(await explain("category=phones&sort=price_asc")).toMatch(/items_published_category_price_idx/);
  });

  it("serves text search from the GIN indexes", async () => {
    expect(await explain("q=iphone", "fulltext")).toMatch(/items_search_vector_gin/);
    expect(await explain("q=iphonee", "fuzzy")).toMatch(/items_trgm_gin/);
  });
});
