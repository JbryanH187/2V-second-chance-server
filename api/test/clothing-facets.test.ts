import { DataSource, type QueryRunner } from "typeorm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { config } from "../src/config.ts";
import { createDataSource } from "../src/db/data-source.ts";

// Clothing facets (S11, L14): occasion, sleeve, color_family and tech_features.

let dataSource: DataSource;
let sellerId: string;

type Facets = Partial<{
  category: string;
  occasion: string | null;
  sleeve: string | null;
  color_family: string | null;
  tech_features: string[];
  size: string | null;
  fit: string | null;
}>;

async function insertItem(o: Facets = {}): Promise<string> {
  const isPhone = o.category === "phones";
  const v = {
    category: "clothing",
    occasion: "city",
    sleeve: "long",
    color_family: "sea",
    tech_features: [] as string[],
    size: isPhone ? null : "M",
    fit: isPhone ? null : "men",
    ...o,
  };
  const rows = await dataSource.query(
    `INSERT INTO items (seller_id, title, description, category, brand, model, condition,
       price_cents, city, status, published_at, size, fit, color, material,
       occasion, sleeve, color_family, tech_features)
     VALUES ($1, 'Camisa de prueba', 'Prenda en buen estado', $2, 'Zara', 'Modelo', 'very_good',
       50000, 'Culiacán', 'published', now(), $3, $4, $5, $6, $7, $8, $9, $10::text[])
     RETURNING id`,
    [
      sellerId, v.category, v.size, v.fit,
      v.category === "clothing" ? "Azul marino" : null,
      v.category === "clothing" ? "Algodón" : null,
      v.occasion, v.sleeve, v.color_family, v.tech_features,
    ],
  );
  return rows[0].id as string;
}

async function explain(sql: string): Promise<string> {
  const qr: QueryRunner = dataSource.createQueryRunner();
  await qr.connect();
  try {
    await qr.startTransaction();
    await qr.query("SET LOCAL enable_seqscan = off");
    const rows: Array<Record<string, string>> = await qr.query(`EXPLAIN ${sql}`);
    await qr.rollbackTransaction();
    return rows.map((r) => r["QUERY PLAN"]).join("\n");
  } finally {
    await qr.release();
  }
}

async function itemCount(): Promise<number> {
  const rows = await dataSource.query(`SELECT count(*)::int AS n FROM items`);
  return rows[0].n as number;
}

beforeAll(async () => {
  dataSource = createDataSource(config.testDatabaseUrl);
  await dataSource.initialize();
});

afterAll(async () => {
  await dataSource.query("TRUNCATE outbox_events, idempotency_keys, items, users CASCADE");
  await dataSource.destroy();
});

beforeEach(async () => {
  await dataSource.query("TRUNCATE outbox_events, idempotency_keys, items, users CASCADE");
  const rows = await dataSource.query(
    `INSERT INTO users (username, display_name, password_hash, role, city)
     VALUES ('facets-seller', 'Seller', 'hash', 'user', 'Culiacán') RETURNING id`,
  );
  sellerId = rows[0].id as string;
});

describe("clothing facets", () => {
  it("accepts a clothing item with all three facets and defaults tech_features to empty", async () => {
    const id = await insertItem();
    const rows = await dataSource.query(
      `SELECT occasion, sleeve, color_family, tech_features FROM items WHERE id = $1`,
      [id],
    );
    expect(rows[0]).toEqual({ occasion: "city", sleeve: "long", color_family: "sea", tech_features: [] });
  });

  it.each([
    ["occasion", { occasion: null }],
    ["sleeve", { sleeve: null }],
    ["color_family", { color_family: null }],
  ] as Array<[string, Facets]>)("rejects clothing without %s", async (_n, o) => {
    await expect(insertItem(o)).rejects.toMatchObject({ code: "23514" });
    expect(await itemCount()).toBe(0);
  });

  it.each([
    ["sleeve", { sleeve: "short" }],
    ["occasion", { occasion: "sea" }],
    ["color_family", { color_family: "neutral" }],
  ] as Array<[string, Facets]>)("rejects a phone with %s", async (_n, o) => {
    await expect(
      insertItem({ category: "phones", occasion: null, sleeve: null, color_family: null, ...o }),
    ).rejects.toMatchObject({ code: "23514" });
    expect(await itemCount()).toBe(0);
  });

  it("accepts a phone without facets", async () => {
    await expect(
      insertItem({ category: "phones", occasion: null, sleeve: null, color_family: null }),
    ).resolves.toBeTruthy();
  });

  it.each([
    ["occasion", { occasion: "beach" }],
    ["sleeve", { sleeve: "three-quarter" }],
    ["color_family", { color_family: "pink" }],
  ] as Array<[string, Facets]>)("rejects an invalid %s", async (_n, o) => {
    await expect(insertItem(o)).rejects.toMatchObject({ code: "23514" });
    expect(await itemCount()).toBe(0);
  });

  it.each(["sea", "trail", "ranch", "city"])("accepts occasion %s", async (occasion) => {
    await expect(insertItem({ occasion })).resolves.toBeTruthy();
  });

  it.each(["sea", "desert", "sunset", "neutral"])("accepts color_family %s", async (color_family) => {
    await expect(insertItem({ color_family })).resolves.toBeTruthy();
  });
});

describe("tech_features", () => {
  it("accepts every allowed feature", async () => {
    const features = ["upf50", "vented", "quick_dry", "water_repellent"];
    const id = await insertItem({ tech_features: features });
    const rows = await dataSource.query(`SELECT tech_features FROM items WHERE id = $1`, [id]);
    expect(rows[0].tech_features).toEqual(features);
  });

  it("rejects an invalid tech feature and stores nothing", async () => {
    await expect(insertItem({ tech_features: ["upf50", "waterproof"] })).rejects.toMatchObject({
      code: "23514",
    });
    expect(await itemCount()).toBe(0);
  });

  it("rejects NULL (column is NOT NULL)", async () => {
    await expect(
      dataSource.query(
        `INSERT INTO items (seller_id, title, category, brand, model, condition, price_cents, city,
           tech_features)
         VALUES ($1, 'Teléfono', 'phones', 'Apple', 'iPhone', 'good', 100, 'Culiacán', NULL)`,
        [sellerId],
      ),
    ).rejects.toMatchObject({ code: "23502" });
  });
});

describe("clothing indexes", () => {
  async function fillClothing(): Promise<void> {
    await dataSource.query(
      `INSERT INTO items (seller_id, title, description, category, brand, model, condition,
         price_cents, city, status, published_at, size, fit, color, material,
         occasion, sleeve, color_family)
       SELECT $1, 'Camisa ' || g, 'desc', 'clothing', 'Zara', 'Camisa', 'good',
         10000 + g, 'Puebla', 'published', now(),
         (ARRAY['XS','S','M','L','XL','XXL'])[1 + g % 6],
         (ARRAY['men','women','unisex'])[1 + g % 3], 'Azul marino', 'Lino',
         (ARRAY['sea','trail','ranch','city'])[1 + g % 4],
         (ARRAY['long','short'])[1 + g % 2],
         CASE WHEN g % 50 = 0 THEN 'sunset' ELSE 'sea' END
       FROM generate_series(1, 4000) g`,
      [sellerId],
    );
    await dataSource.query("ANALYZE items");
  }

  it("size + fit + sleeve + occasion filter uses the clothing partial index", async () => {
    await fillClothing();
    const plan = await explain(
      `SELECT id FROM items WHERE status = 'published' AND category = 'clothing'
       AND size = 'M' AND fit = 'men' AND sleeve = 'long' AND occasion = 'city'
       ORDER BY price_cents, id LIMIT 20`,
    );
    expect(plan).toContain("items_published_clothing_idx");
  });

  it("color_family filter uses its own partial index", async () => {
    await fillClothing();
    const plan = await explain(
      `SELECT id FROM items WHERE status = 'published' AND category = 'clothing'
       AND color_family = 'sunset' ORDER BY price_cents, id LIMIT 20`,
    );
    expect(plan).toContain("items_published_clothing_color_idx");
  });
});
