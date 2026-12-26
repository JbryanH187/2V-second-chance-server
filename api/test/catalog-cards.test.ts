import type { Express } from "express";
import request from "supertest";
import type { DataSource } from "typeorm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { FEATURED_BASES } from "../src/items/featured.ts";
import { bearer, bootstrap, tokenFor, validItem } from "./helpers/items.ts";

let dataSource: DataSource;
let app: Express;
let vendedor: string;
let sellerId: string;

beforeAll(async () => {
  ({ dataSource, app } = await bootstrap());
  vendedor = await tokenFor(app, "vendedor");
  [{ id: sellerId }] = await dataSource.query(`SELECT id FROM users WHERE username = 'vendedor'`);
});

beforeEach(async () => {
  await dataSource.query("TRUNCATE outbox_events, idempotency_keys, items CASCADE");
});

afterAll(async () => {
  await dataSource.destroy();
});

const DESCRIPTION = "Color negro, 128 GB de almacenamiento. Pantalla sin rayones y batería al 90 %. Entrego en Puebla.";

async function insert(o: { title?: string; imagePath?: string | null; status?: string; at?: string; description?: string } = {}) {
  const [row] = await dataSource.query(
    `INSERT INTO items (seller_id, title, description, category, brand, model, condition, price_cents, city,
        status, image_path, published_at)
     VALUES ($1, $2, $3, 'phones', 'Apple', 'iPhone', 'good', 100000, 'Puebla', $4, $5, $6::timestamptz)
     RETURNING id`,
    [
      sellerId,
      o.title ?? "iPhone de prueba",
      o.description ?? DESCRIPTION,
      o.status ?? "published",
      o.imagePath ?? null,
      o.at ?? "2026-01-01T00:00:00Z",
    ],
  );
  return row.id as string;
}

describe("excerpt on the cards and the detail", () => {
  it("GET /api/items cards carry the excerpt, null when there is nothing to tell", async () => {
    const withText = await insert({ title: "Con historia" });
    const without = await insert({ title: "Sin historia", description: "Color negro." });
    const res = await request(app).get("/api/items");
    expect(res.status).toBe(200);
    const by = Object.fromEntries(res.body.items.map((i: any) => [i.id, i]));
    expect(by[withText].excerpt).toBe("Pantalla sin rayones y batería al 90 %.");
    expect(by[without].excerpt).toBeNull();
    expect(by[withText]).not.toHaveProperty("description");
  });

  it("search results and later pages carry it as well", async () => {
    await insert({ title: "Cámara Sony Alpha" });
    const res = await request(app).get("/api/items?q=sony&sort=relevance");
    expect(res.status).toBe(200);
    expect(res.body.items[0].excerpt).toBe("Pantalla sin rayones y batería al 90 %.");
  });

  it("GET /api/items/:id carries it, and the rest of the detail is unchanged", async () => {
    const id = await insert();
    const res = await request(app).get(`/api/items/${id}`);
    expect(res.status).toBe(200);
    expect(res.body.excerpt).toBe("Pantalla sin rayones y batería al 90 %.");
    expect(res.body.description).toBe(DESCRIPTION);
  });

  it("is limited to 140 characters", async () => {
    const id = await insert({ description: `${"palabra ".repeat(40)}fin.` });
    const res = await request(app).get(`/api/items/${id}`);
    expect(res.body.excerpt.length).toBeLessThanOrEqual(140);
    expect(res.body.excerpt.endsWith("…")).toBe(true);
  });
});

describe("GET /api/featured", () => {
  const path = (base: string) => `items/${base}-800.webp`;
  const bases = [...FEATURED_BASES];

  it("lists the hand-picked bases, in order", () => {
    expect(bases).toEqual(["leica-q2-1", "atari-2600-1", "clothing-jacket-1", "jbl-flip-4-1", "apple-airpods-max-1"]);
  });

  it("is public and returns published items with a picked photo, in the list's order", async () => {
    // Inserted in a different order than the list on purpose.
    const ids: Record<string, string> = {};
    for (const base of [...bases].reverse()) ids[base] = await insert({ title: `Pieza ${base}`, imagePath: path(base) });
    const res = await request(app).get("/api/featured");
    expect(res.status).toBe(200);
    expect(Object.keys(res.body)).toEqual(["items"]);
    expect(res.body.items.map((i: any) => i.id)).toEqual(bases.map((b) => ids[b]));
    expect(res.body.items[0]).toMatchObject({ id: ids[bases[0]!], imagePath: path(bases[0]!), excerpt: expect.any(String) });
  });

  it("returns cards with the same fields as the search", async () => {
    await insert({ imagePath: path(bases[0]!) });
    const featured = (await request(app).get("/api/featured")).body.items[0];
    const card = (await request(app).get("/api/items")).body.items[0];
    expect(Object.keys(featured).sort()).toEqual(Object.keys(card).sort());
  });

  it("skips what is not published, and what has another photo", async () => {
    await insert({ imagePath: path(bases[0]!), status: "paused" });
    await insert({ imagePath: path(bases[1]!), status: "draft" });
    await insert({ imagePath: path(bases[2]!), status: "sold" });
    await insert({ imagePath: "items/other-photo-800.webp" });
    await insert({ imagePath: null });
    const keep = await insert({ imagePath: path(bases[3]!) });
    const res = await request(app).get("/api/featured");
    expect(res.body.items.map((i: any) => i.id)).toEqual([keep]);
  });

  it("shows one item per picture: the most recently published", async () => {
    await insert({ title: "Viejo", imagePath: path(bases[0]!), at: "2026-01-01T00:00:00Z" });
    const newest = await insert({ title: "Nuevo", imagePath: path(bases[0]!), at: "2026-03-01T00:00:00Z" });
    await insert({ title: "Medio", imagePath: path(bases[0]!), at: "2026-02-01T00:00:00Z" });
    const res = await request(app).get("/api/featured");
    expect(res.body.items.map((i: any) => i.id)).toEqual([newest]);
  });

  it("follows the list and returns at most 5", async () => {
    const picked: Record<string, string> = {};
    for (const base of [...FEATURED_BASES].reverse()) picked[base] = await insert({ imagePath: path(base) });
    const res = await request(app).get("/api/featured");
    expect(res.body.items.length).toBeLessThanOrEqual(5);
    const expected = FEATURED_BASES.map((b) => picked[b]!).slice(0, 5);
    expect(res.body.items.map((i: any) => i.id)).toEqual(expected);
  });

  it("is an empty list when nothing is on sale with those photos", async () => {
    expect((await request(app).get("/api/featured")).body).toEqual({ items: [] });
  });

  it("answers an authenticated caller the same way (nothing private on it)", async () => {
    const id = await insert({ imagePath: path(bases[0]!) });
    const res = await request(app).get("/api/featured").set(bearer(vendedor));
    expect(res.body.items.map((i: any) => i.id)).toEqual([id]);
    expect(JSON.stringify(res.body)).not.toMatch(/reservedBy|conversationId|holdUntil|description/);
  });
});
