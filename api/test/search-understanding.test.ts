import request from "supertest";
import type { Express } from "express";
import type { DataSource } from "typeorm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bootstrap } from "./helpers/items.ts";

// What people type is not what sellers write: nicknames, category words and typos.
let dataSource: DataSource;
let app: Express;

const CATALOG: Array<[title: string, category: string, brand: string, model: string]> = [
  ["Sony PlayStation 5 825 GB", "consoles", "Sony", "PlayStation 5"],
  ["Sony PlayStation 4 Slim", "consoles", "Sony", "PlayStation 4 Slim"],
  ["Nintendo Switch", "consoles", "Nintendo", "Switch"],
  ["Nintendo Switch OLED", "consoles", "Nintendo", "Switch OLED"],
  ["Nintendo Wii U", "consoles", "Nintendo", "Wii U"],
  ["iPhone 13 128 GB", "phones", "Apple", "iPhone 13"],
  ["iPhone 14 128 GB", "phones", "Apple", "iPhone 14"],
  ["Sonos Play:1", "audio", "Sonos", "Play:1"],
  ["Sony WH-1000XM4", "audio", "Sony", "WH-1000XM4"],
  ["Canon EOS M50", "cameras", "Canon", "EOS M50"],
];

interface Body {
  items: Array<{ title: string; category: string }>;
  nextCursor: string | null;
  total: number;
  matchMode: string;
  didYouMean: { query: string; similarity: number } | null;
  suggestions: string[];
}

async function find(q: string, extra = ""): Promise<Body> {
  const res = await request(app).get(`/api/items?q=${encodeURIComponent(q)}${extra}`);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body as Body;
}
const titles = (b: Body) => b.items.map((i) => i.title).sort();

beforeAll(async () => {
  ({ dataSource, app } = await bootstrap());
  await dataSource.query("TRUNCATE outbox_events, idempotency_keys, items CASCADE");
  for (const [title, category, brand, model] of CATALOG) {
    await dataSource.query(
      `INSERT INTO items (seller_id, title, description, category, brand, model, condition, price_cents,
         city, status, published_at, tech_features)
       SELECT id, $1, '', $2, $3, $4, 'good', 100000, 'Culiacán', 'published', now(), '{}'
         FROM users WHERE username = 'vendedor'`,
      [title, category, brand, model],
    );
  }
});
afterAll(async () => {
  await dataSource?.destroy();
});

describe("GET /api/items understands what was typed", () => {
  it.each([
    ["ps5", ["Sony PlayStation 5 825 GB"]],
    ["PS4", ["Sony PlayStation 4 Slim"]],
    ["play 5", ["Sony PlayStation 5 825 GB"]],
    ["play 1", ["Sonos Play:1"]],
    ["wii", ["Nintendo Wii U"]],
  ])("nickname %s is an exact match, not a correction", async (q, expected) => {
    const body = await find(q);
    expect(titles(body)).toEqual(expected);
    expect(body).toMatchObject({ matchMode: "fulltext", didYouMean: null, suggestions: [] });
  });

  it.each([
    ["consola", "consoles", 5],
    ["consolas nintendo", "consoles", 3],
    ["audífonos sony", "audio", 1],
  ])("a category word searches the category: %s", async (q, category, total) => {
    const body = await find(q);
    expect(body.total).toBe(total);
    expect(new Set(body.items.map((i) => i.category))).toEqual(new Set([category]));
    expect(body.didYouMean).toBeNull();
  });

  it.each([
    ["nentendl swich", "Nintendo Switch", ["Nintendo Switch", "Nintendo Switch OLED"]],
    ["ifone 13", "iPhone 13", ["iPhone 13 128 GB"]],
    ["ninten", "Nintendo", ["Nintendo Switch", "Nintendo Switch OLED", "Nintendo Wii U"]],
    ["cemara", "Cámaras", ["Canon EOS M50"]],
    ["camara cannon", "Cámaras Canon", ["Canon EOS M50"]],
  ])("a typo is corrected and says so: %s", async (q, query, expected) => {
    const body = await find(q);
    expect(titles(body)).toEqual(expected);
    expect(body.matchMode).toBe("fuzzy");
    expect(body.didYouMean!.query).toBe(query);
    expect(body.didYouMean!.similarity).toBeGreaterThanOrEqual(0.6);
    expect(body.didYouMean!.similarity).toBeLessThan(1);
  });

  it("offers up to three close names, the closest first", async () => {
    expect((await find("nentendl swich")).suggestions).toEqual(["Nintendo Switch", "Nintendo Switch OLED"]);
  });

  it("never corrects a number: a missing model is not swapped for its neighbour", async () => {
    const body = await find("ifone 99");
    expect(titles(body).some((t) => /^iPhone 1[34]/.test(t)) && body.didYouMean?.query.includes("13")).toBe(false);
    expect(body.suggestions).toEqual(["iPhone 13", "iPhone 14"]);
  });

  it("a console that does not exist offers the ones that do", async () => {
    const body = await find("ps6");
    expect(body.didYouMean).toBeNull();
    expect(body.suggestions).toEqual(["Sony PlayStation 5", "Sony PlayStation 4 Slim"]);
  });

  it("nonsense finds nothing and suggests nothing", async () => {
    expect(await find("zzqqxx")).toMatchObject({ items: [], total: 0, didYouMean: null, suggestions: [] });
  });

  it.each(["nentendl", "consola", "consolas nintendo"])("walks every page of an interpreted search once: %s", async (q) => {
    for (const sort of ["recent", "relevance", "price_asc"]) {
      const whole = await find(q, `&limit=48&sort=${sort}`);
      const seen: string[] = [];
      let cursor: string | null = null;
      do {
        const page: Body = await find(q, `&limit=1&sort=${sort}${cursor ? `&cursor=${cursor}` : ""}`);
        expect(page.didYouMean).toEqual(whole.didYouMean);
        expect(page.total).toBe(whole.total);
        seen.push(...page.items.map((i) => i.title));
        cursor = page.nextCursor;
      } while (cursor && seen.length < 20);
      expect(seen).toEqual(whole.items.map((i) => i.title));
      expect(seen.length).toBeGreaterThan(1);
    }
  });

  it("a tampered interpretation in the cursor is a 400", async () => {
    const forge = (e: unknown) =>
      Buffer.from(
        JSON.stringify({ s: "recent", q: "ps5", m: "fulltext", k: ["2026-12-01T10:00:00.000000Z", "00000000-0000-4000-8000-000000000001"], e }),
      ).toString("base64url");
    for (const e of [{ t: "a\u0000b", c: null, d: null }, { t: "x", c: "nope", d: null }, { t: 5, c: null, d: null }, { t: "x", c: null, d: { query: 1 } }]) {
      const res = await request(app).get(`/api/items?q=ps5&cursor=${forge(e)}`);
      expect(res.status, JSON.stringify(e)).toBe(400);
    }
  });
});
