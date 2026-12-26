import { randomUUID } from "node:crypto";
import type { Express } from "express";
import request from "supertest";
import type { DataSource } from "typeorm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  bearer,
  bootstrap,
  tokenFor,
  validClothing,
  validItem,
} from "./helpers/items.ts";

let dataSource: DataSource;
let app: Express;
let vendedor: string;
let comprador: string;
let admin: string;
let vendedorId: string;

async function count(table: "items" | "outbox_events" | "idempotency_keys"): Promise<number> {
  const rows = await dataSource.query(`SELECT count(*)::int AS n FROM ${table}`);
  return rows[0].n as number;
}

async function outbox(): Promise<
  { aggregate_type: string; aggregate_id: string; event_type: string; payload: any }[]
> {
  return dataSource.query(
    `SELECT aggregate_type, aggregate_id, event_type, payload FROM outbox_events ORDER BY id`,
  );
}

async function itemRow(id: string): Promise<Record<string, unknown>> {
  const rows = await dataSource.query(`SELECT * FROM items WHERE id = $1`, [id]);
  return rows[0];
}

async function create(token: string, body: Record<string, unknown> = validItem()) {
  return request(app).post("/api/items").set(bearer(token)).send(body);
}

async function createAs(token: string, body: Record<string, unknown> = validItem()) {
  const res = await create(token, body);
  expect(res.status).toBe(201);
  return res.body as { id: string; version: number; status: string };
}

/** Inserts a reserved/sold row directly: reservation flows belong to T7. */
async function insertStatusRow(status: "reserved" | "sold"): Promise<string> {
  const [{ id: buyerId }] = await dataSource.query(
    `SELECT id FROM users WHERE username = 'comprador'`,
  );
  const rows = await dataSource.query(
    `INSERT INTO items (seller_id, title, category, brand, model, condition, price_cents, city,
        status, reserved_by, reserved_at, published_at)
     VALUES ($1, 'Reservado demo', 'phones', 'Apple', 'X', 'good', 100000, 'Puebla',
        $2, CASE WHEN $2 = 'reserved' THEN $3::uuid END,
        CASE WHEN $2 = 'reserved' THEN now() END, now())
     RETURNING id`,
    [vendedorId, status, buyerId],
  );
  return rows[0].id as string;
}

beforeAll(async () => {
  ({ dataSource, app } = await bootstrap());
  [vendedor, comprador, admin] = await Promise.all([
    tokenFor(app, "vendedor"),
    tokenFor(app, "comprador"),
    tokenFor(app, "admin"),
  ]);
  const [row] = await dataSource.query(`SELECT id FROM users WHERE username = 'vendedor'`);
  vendedorId = row.id;
});

beforeEach(async () => {
  await dataSource.query("TRUNCATE outbox_events, idempotency_keys, items CASCADE");
});

afterAll(async () => {
  await dataSource.destroy();
});

describe("POST /api/items", () => {
  it("creates a draft owned by the caller and answers 201 with the camelCase DTO", async () => {
    const res = await create(vendedor);
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      sellerId: vendedorId,
      title: "iPhone 12 128 GB",
      description: "Muy buen estado, batería al 90 %",
      category: "phones",
      brand: "Apple",
      model: "iPhone 12",
      condition: "very_good",
      priceCents: 650000,
      originalPriceCents: 1100000,
      currency: "MXN",
      city: "Guadalajara",
      status: "draft",
      version: 1,
      imagePath: null,
      publishedAt: null,
      size: null,
      fit: null,
      color: null,
      material: null,
    });
    expect(res.body.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(res.body).not.toHaveProperty("reservedBy");
    expect(await count("items")).toBe(1);
  });

  it("requires authentication (401, nothing written)", async () => {
    const res = await request(app).post("/api/items").send(validItem());
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: "unauthorized" });
    expect(await count("items")).toBe(0);
    expect(await count("outbox_events")).toBe(0);
  });

  it("ignores sellerId, version, reservedBy, id and currency in the body (no mass assignment)", async () => {
    const [{ id: otherId }] = await dataSource.query(
      `SELECT id FROM users WHERE username = 'comprador'`,
    );
    const res = await create(
      vendedor,
      validItem({
        sellerId: otherId,
        reservedBy: otherId,
        version: 99,
        id: randomUUID(),
        currency: "USD",
        reservedAt: "2020-01-01T00:00:00Z",
      }),
    );
    expect(res.status).toBe(201);
    expect(res.body.sellerId).toBe(vendedorId);
    expect(res.body.version).toBe(1);
    expect(res.body.currency).toBe("MXN");
    const row = await itemRow(res.body.id);
    expect(row.seller_id).toBe(vendedorId);
    expect(row.reserved_by).toBeNull();
    expect(row.reserved_at).toBeNull();
  });

  it("published status sets publishedAt and writes created + published events", async () => {
    const res = await create(vendedor, validItem({ status: "published" }));
    expect(res.status).toBe(201);
    expect(res.body.status).toBe("published");
    expect(res.body.publishedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it.each([
    ["reserved", "status"],
    ["sold", "status"],
    ["paused", "status"],
  ])("rejects status=%s on create with 400", async (status) => {
    const res = await create(vendedor, validItem({ status }));
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("validation_error");
    expect(res.body.details.map((d: { path: string }) => d.path)).toContain("status");
    expect(await count("items")).toBe(0);
  });

  it.each([
    ["short title", { title: "ab" }, "title"],
    ["long title", { title: "x".repeat(121) }, "title"],
    ["long description", { description: "x".repeat(4001) }, "description"],
    ["unknown category", { category: "cars" }, "category"],
    ["unknown condition", { condition: "mint" }, "condition"],
    ["zero price", { priceCents: 0 }, "priceCents"],
    ["fractional price", { priceCents: 10.5 }, "priceCents"],
    ["string price", { priceCents: "100" }, "priceCents"],
    ["original below price", { priceCents: 1000, originalPriceCents: 999 }, "originalPriceCents"],
    ["missing city", { city: undefined }, "city"],
    ["size on non-clothing", { size: "M" }, "size"],
    ["fit on non-clothing", { fit: "men" }, "fit"],
  ])("rejects %s with 400 validation_error and writes nothing", async (_n, override, path) => {
    const res = await create(vendedor, validItem(override));
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("validation_error");
    expect(res.body.details.map((d: { path: string }) => d.path)).toContain(path);
    expect(await count("items")).toBe(0);
    expect(await count("outbox_events")).toBe(0);
  });

  it("creates a clothing item with every facet and returns them in the DTO (S11)", async () => {
    const res = await create(vendedor, validClothing());
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      category: "clothing",
      size: "M",
      fit: "men",
      color: "azul",
      material: "lino",
      occasion: "city",
      sleeve: "long",
      colorFamily: "sea",
      techFeatures: ["upf50", "vented"],
    });
    const row = await itemRow(res.body.id);
    expect(row).toMatchObject({
      occasion: "city",
      sleeve: "long",
      color_family: "sea",
      tech_features: ["upf50", "vented"],
    });
    expect(await count("outbox_events")).toBe(1);
  });

  it("defaults techFeatures to [] and returns null facets for non-clothing", async () => {
    const clothing = await create(vendedor, validClothing({ techFeatures: undefined }));
    expect(clothing.status).toBe(201);
    expect(clothing.body.techFeatures).toEqual([]);
    const phone = await create(vendedor);
    expect(phone.status).toBe(201);
    expect(phone.body).toMatchObject({
      occasion: null,
      sleeve: null,
      colorFamily: null,
      techFeatures: [],
    });
  });

  it.each(["occasion", "sleeve", "colorFamily"])(
    "rejects clothing without %s with 400 and writes nothing",
    async (field) => {
      const res = await create(vendedor, validClothing({ [field]: undefined }));
      expect(res.status).toBe(400);
      expect(res.body.error).toBe("validation_error");
      expect(res.body.details).toContainEqual({ path: field, message: "Required for clothing" });
      expect(await count("items")).toBe(0);
      expect(await count("outbox_events")).toBe(0);
    },
  );

  it.each([
    ["occasion", { occasion: "sea" }],
    ["sleeve", { sleeve: "long" }],
    ["colorFamily", { colorFamily: "neutral" }],
    ["techFeatures", { techFeatures: ["upf50"] }],
  ])("rejects %s on a non-clothing item with 400 and writes nothing", async (path, extra) => {
    const res = await create(vendedor, validItem(extra));
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("validation_error");
    expect(res.body.details.map((d: { path: string }) => d.path)).toContain(path);
    expect(await count("items")).toBe(0);
    expect(await count("outbox_events")).toBe(0);
  });

  it.each([
    ["unknown tech feature", { techFeatures: ["waterproof"] }, "techFeatures.0"],
    ["duplicate tech feature", { techFeatures: ["upf50", "upf50"] }, "techFeatures"],
    ["more than 4 tech features", { techFeatures: ["upf50", "vented", "quick_dry", "water_repellent", "upf50"] }, "techFeatures"],
    ["unknown occasion", { occasion: "mountain" }, "occasion"],
    ["unknown sleeve", { sleeve: "three_quarter" }, "sleeve"],
    ["unknown color family", { colorFamily: "pink" }, "colorFamily"],
  ])("rejects clothing with %s (400)", async (_n, override, path) => {
    const res = await create(vendedor, validClothing(override));
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("validation_error");
    expect(res.body.details.map((d: { path: string }) => d.path)).toContain(path);
    expect(await count("items")).toBe(0);
    expect(await count("outbox_events")).toBe(0);
  });

  it.each(["size", "fit", "color", "material"])("rejects clothing without %s", async (field) => {
    const res = await create(vendedor, validClothing({ [field]: undefined }));
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("validation_error");
    expect(res.body.details).toContainEqual({ path: field, message: "Required for clothing" });
    expect(await count("items")).toBe(0);
  });

  it("rejects malformed JSON with 400", async () => {
    const res = await request(app)
      .post("/api/items")
      .set(bearer(vendedor))
      .set("Content-Type", "application/json")
      .send("{nope");
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("validation_error");
  });
});

describe("S4: NUL characters in client text", () => {
  it("rejects NUL in create and patch text fields with 400 and writes nothing", async () => {
    for (const field of ["title", "description", "brand", "model", "city", "imagePath", "color", "material"]) {
      const res = await create(vendedor, validItem({ [field]: "a\u0000b" }));
      expect(res.status, field).toBe(400);
      expect(res.body.error).toBe("validation_error");
      expect(res.body.details.map((d: { path: string }) => d.path)).toContain(field);
    }
    expect(await count("items")).toBe(0);
    expect(await count("outbox_events")).toBe(0);

    const { id } = await createAs(vendedor);
    const before = await itemRow(id);
    const events = await count("outbox_events");
    for (const field of ["title", "description", "brand", "model", "city", "imagePath", "color", "material"]) {
      const res = await request(app)
        .patch(`/api/items/${id}`)
        .set(bearer(vendedor))
        .set("If-Match", "1")
        .send({ [field]: "a\u0000b" });
      expect(res.status, field).toBe(400);
      expect(res.body.error).toBe("validation_error");
      expect(res.body.details.map((d: { path: string }) => d.path)).toContain(field);
    }
    expect(await itemRow(id)).toEqual(before);
    expect(await count("outbox_events")).toBe(events);
  });

  it.each([
    ["an impossible month and day", "2026-99-99T00:00:00.000000Z"],
    ["a day that does not exist", "2026-02-30T00:00:00.000000Z"],
    ["hour 99", "2026-01-01T99:00:00.000000Z"],
    ["hour 24", "2026-01-01T24:00:00.000000Z"],
    ["year 0", "0000-01-01T00:00:00.000000Z"],
  ])("rejects a /api/me/items cursor with %s as 400, not 500", async (_name, createdAt) => {
    const cursor = Buffer.from(JSON.stringify([createdAt, randomUUID()])).toString("base64url");
    const res = await request(app).get(`/api/me/items?cursor=${cursor}`).set(bearer(vendedor));
    expect(res.status).toBe(400);
    expect(res.body).toEqual({
      error: "validation_error",
      details: [{ path: "cursor", message: "Invalid cursor" }],
    });
  });
});

describe("GET /api/items/:id", () => {
  it("shows a draft to its owner and admin, hides it from others and anonymous (404)", async () => {
    const { id } = await createAs(vendedor);
    for (const token of [vendedor, admin]) {
      const ok = await request(app).get(`/api/items/${id}`).set(bearer(token));
      expect(ok.status).toBe(200);
      expect(ok.body.id).toBe(id);
    }
    for (const req of [
      request(app).get(`/api/items/${id}`).set(bearer(comprador)),
      request(app).get(`/api/items/${id}`),
    ]) {
      const res = await req;
      expect(res.status).toBe(404);
      expect(res.body).toEqual({ error: "not_found" });
    }
  });

  it("shows published items to anyone, with seller {id, displayName, city} from one JOIN", async () => {
    const { id } = await createAs(vendedor, validItem({ status: "published" }));
    const res = await request(app).get(`/api/items/${id}`);
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("published");
    expect(res.body.seller).toEqual({
      id: vendedorId,
      displayName: "Vendedor Demo",
      city: "Guadalajara",
    });
  });

  it("shows reserved and sold items to anonymous readers", async () => {
    for (const status of ["reserved", "sold"] as const) {
      const id = await insertStatusRow(status);
      const res = await request(app).get(`/api/items/${id}`);
      expect(res.status).toBe(200);
      expect(res.body.status).toBe(status);
      expect(res.body).not.toHaveProperty("reservedBy");
    }
  });

  it("hides a paused item from non-owners but not from the owner", async () => {
    const { id } = await createAs(vendedor, validItem({ status: "published" }));
    await request(app).post(`/api/items/${id}/pause`).set(bearer(vendedor)).expect(200);
    expect((await request(app).get(`/api/items/${id}`)).status).toBe(404);
    expect((await request(app).get(`/api/items/${id}`).set(bearer(comprador))).status).toBe(404);
    expect((await request(app).get(`/api/items/${id}`).set(bearer(vendedor))).status).toBe(200);
  });

  it("treats an invalid bearer token as anonymous instead of failing", async () => {
    const { id } = await createAs(vendedor, validItem({ status: "published" }));
    const res = await request(app).get(`/api/items/${id}`).set("Authorization", "Bearer garbage");
    expect(res.status).toBe(200);
  });

  it("answers 404 for an unknown id and for a non-uuid id", async () => {
    for (const id of [randomUUID(), "not-a-uuid"]) {
      const res = await request(app).get(`/api/items/${id}`);
      expect(res.status).toBe(404);
      expect(res.body).toEqual({ error: "not_found" });
    }
  });
});

describe("GET /api/me/items", () => {
  it("requires authentication", async () => {
    const res = await request(app).get("/api/me/items");
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: "unauthorized" });
  });

  it("returns only the caller's items, in every status, with nextCursor null at the end", async () => {
    const draft = await createAs(vendedor);
    const published = await createAs(vendedor, validItem({ status: "published" }));
    const reserved = await insertStatusRow("reserved");
    await createAs(comprador);
    const res = await request(app).get("/api/me/items").set(bearer(vendedor));
    expect(res.status).toBe(200);
    expect(res.body.nextCursor).toBeNull();
    expect(res.body.items.map((i: { id: string }) => i.id).sort()).toEqual(
      [draft.id, published.id, reserved].sort(),
    );
  });

  it("paginates by (created_at, id) desc across 2 pages without duplicates", async () => {
    // 5 items created in a single statement share created_at, so the id tie-break is exercised.
    await dataSource.query(
      `INSERT INTO items (seller_id, title, category, brand, model, condition, price_cents, city)
       SELECT $1, 'Item ' || g, 'phones', 'Apple', 'X', 'good', 1000 + g, 'Puebla'
         FROM generate_series(1, 5) g`,
      [vendedorId],
    );
    await createAs(vendedor);
    const page1 = await request(app).get("/api/me/items?limit=4").set(bearer(vendedor));
    expect(page1.status).toBe(200);
    expect(page1.body.items).toHaveLength(4);
    expect(typeof page1.body.nextCursor).toBe("string");
    expect(page1.body.nextCursor).toMatch(/^[A-Za-z0-9_-]+$/);
    const page2 = await request(app)
      .get(`/api/me/items?limit=4&cursor=${page1.body.nextCursor}`)
      .set(bearer(vendedor));
    expect(page2.status).toBe(200);
    expect(page2.body.items).toHaveLength(2);
    expect(page2.body.nextCursor).toBeNull();
    const ids = [...page1.body.items, ...page2.body.items].map((i: { id: string }) => i.id);
    expect(new Set(ids).size).toBe(6);
    const all = await dataSource.query(
      `SELECT id FROM items ORDER BY created_at DESC, id DESC`,
    );
    expect(ids).toEqual(all.map((r: { id: string }) => r.id));
  });

  it("defaults to 20 items per page and caps limit at 50", async () => {
    await dataSource.query(
      `INSERT INTO items (seller_id, title, category, brand, model, condition, price_cents, city)
       SELECT $1, 'Item ' || g, 'phones', 'Apple', 'X', 'good', 1000 + g, 'Puebla'
         FROM generate_series(1, 25) g`,
      [vendedorId],
    );
    const def = await request(app).get("/api/me/items").set(bearer(vendedor));
    expect(def.body.items).toHaveLength(20);
    expect(def.body.nextCursor).not.toBeNull();
    for (const limit of [0, 51, "abc"]) {
      const res = await request(app).get(`/api/me/items?limit=${limit}`).set(bearer(vendedor));
      expect(res.status).toBe(400);
      expect(res.body.error).toBe("validation_error");
    }
    const max = await request(app).get("/api/me/items?limit=50").set(bearer(vendedor));
    expect(max.body.items).toHaveLength(25);
    expect(max.body.nextCursor).toBeNull();
  });

  it.each(["!!!", Buffer.from("[1,2]").toString("base64url"), Buffer.from("nope").toString("base64url")])(
    "rejects invalid cursor %s with 400",
    async (cursor) => {
      const res = await request(app).get(`/api/me/items?cursor=${cursor}`).set(bearer(vendedor));
      expect(res.status).toBe(400);
      expect(res.body.error).toBe("validation_error");
      expect(res.body.details).toContainEqual({ path: "cursor", message: "Invalid cursor" });
    },
  );
});

describe("PATCH /api/items/:id", () => {
  const patch = (token: string, id: string, version: number | string | undefined, body: object) => {
    const r = request(app).patch(`/api/items/${id}`).set(bearer(token));
    if (version !== undefined) r.set("If-Match", String(version));
    return r.send(body);
  };

  it("requires If-Match: 428 precondition_required, item untouched", async () => {
    const { id } = await createAs(vendedor);
    const before = await itemRow(id);
    const events = await count("outbox_events");
    const res = await patch(vendedor, id, undefined, { title: "Nuevo título" });
    expect(res.status).toBe(428);
    expect(res.body).toEqual({ error: "precondition_required" });
    expect(await itemRow(id)).toEqual(before);
    expect(await count("outbox_events")).toBe(events);
  });

  it("updates editable fields, bumps version and refreshes updated_at", async () => {
    const { id } = await createAs(vendedor);
    const before = await itemRow(id);
    const res = await patch(vendedor, id, 1, {
      title: "iPhone 12 128 GB reacondicionado",
      priceCents: 600000,
      imagePath: "items/iphone-12.webp",
    });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      id,
      title: "iPhone 12 128 GB reacondicionado",
      priceCents: 600000,
      imagePath: "items/iphone-12.webp",
      version: 2,
      status: "draft",
    });
    const after = await itemRow(id);
    expect(after.version).toBe(2);
    expect((after.updated_at as Date).getTime()).toBeGreaterThanOrEqual(
      (before.updated_at as Date).getTime(),
    );
  });

  it("accepts a quoted If-Match value", async () => {
    const { id } = await createAs(vendedor);
    const res = await patch(vendedor, id, '"1"', { city: "Puebla" });
    expect(res.status).toBe(200);
    expect(res.body.city).toBe("Puebla");
  });

  it("rejects a malformed If-Match with 400", async () => {
    const { id } = await createAs(vendedor);
    const res = await patch(vendedor, id, "abc", { city: "Puebla" });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("validation_error");
  });

  it("answers 409 version_conflict with currentVersion and changes nothing", async () => {
    const { id } = await createAs(vendedor);
    await patch(vendedor, id, 1, { city: "Puebla" }).expect(200);
    const before = await itemRow(id);
    const events = await count("outbox_events");
    const res = await patch(vendedor, id, 1, { city: "Monterrey" });
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ error: "version_conflict", currentVersion: 2 });
    expect(await itemRow(id)).toEqual(before);
    expect(await count("outbox_events")).toBe(events);
  });

  it("ignores non-editable fields in the body (status, sellerId, version, category)", async () => {
    const { id } = await createAs(vendedor);
    const res = await patch(vendedor, id, 1, {
      city: "Puebla",
      status: "sold",
      sellerId: randomUUID(),
      version: 50,
      category: "laptops",
      reservedBy: randomUUID(),
    });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      status: "draft",
      sellerId: vendedorId,
      version: 2,
      category: "phones",
    });
    expect((await itemRow(id)).reserved_by).toBeNull();
  });

  it("rejects an empty or invalid patch with 400 and leaves the row alone", async () => {
    const { id } = await createAs(vendedor);
    const before = await itemRow(id);
    for (const body of [{}, { status: "sold" }, { title: "ab" }, { priceCents: -1 }]) {
      const res = await patch(vendedor, id, 1, body);
      expect(res.status).toBe(400);
      expect(res.body.error).toBe("validation_error");
    }
    expect(await itemRow(id)).toEqual(before);
    expect(await count("outbox_events")).toBe(1);
  });

  it("revalidates invariants on the merged result (400), not only the DB CHECK", async () => {
    const phone = await createAs(vendedor);
    // Inserted through SQL with every clothing facet so the row is valid whatever the API accepts.
    const [{ id: clothingId }] = await dataSource.query(
      `INSERT INTO items (seller_id, title, category, brand, model, condition, price_cents, city,
          size, fit, color, material, occasion, sleeve, color_family)
       VALUES ($1, 'Camisa de lino azul', 'clothing', 'Zara', 'Lino slim', 'good', 45000,
          'Puebla', 'M', 'men', 'azul', 'lino', 'sea', 'long', 'sea')
       RETURNING id`,
      [vendedorId],
    );
    const clothing = { id: clothingId as string };
    const cases: [string, number, object, string][] = [
      [phone.id, 1, { size: "M" }, "size"],
      [phone.id, 1, { originalPriceCents: 1 }, "originalPriceCents"],
      [phone.id, 1, { priceCents: 2000000 }, "originalPriceCents"],
      [clothing.id, 1, { size: null }, "size"],
      [clothing.id, 1, { material: null }, "material"],
    ];
    for (const [id, version, body, path] of cases) {
      const before = await itemRow(id);
      const res = await patch(vendedor, id, version, body);
      expect(res.status).toBe(400);
      expect(res.body.error).toBe("validation_error");
      expect(res.body.details.map((d: { path: string }) => d.path)).toContain(path);
      expect(await itemRow(id)).toEqual(before);
    }
    expect(await count("outbox_events")).toBe(1);
  });

  it("patches clothing facets with If-Match: 200, version bumped, tech features replaced (S11)", async () => {
    const { id } = await createAs(vendedor, validClothing());
    const res = await patch(vendedor, id, 1, {
      sleeve: "short",
      techFeatures: ["quick_dry"],
      occasion: "sea",
      colorFamily: "sunset",
    });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      sleeve: "short",
      techFeatures: ["quick_dry"],
      occasion: "sea",
      colorFamily: "sunset",
      version: 2,
    });
    expect(await itemRow(id)).toMatchObject({
      sleeve: "short",
      tech_features: ["quick_dry"],
      occasion: "sea",
      color_family: "sunset",
      version: 2,
    });
    expect(await count("outbox_events")).toBe(2);
  });

  it("rejects facet patches that break invariants (400) and leaves the row alone", async () => {
    const phone = await createAs(vendedor);
    const clothing = await createAs(vendedor, validClothing());
    const cases: [string, number, object, string][] = [
      [phone.id, 1, { colorFamily: "sea" }, "colorFamily"],
      [phone.id, 1, { sleeve: "long" }, "sleeve"],
      [phone.id, 1, { occasion: "city" }, "occasion"],
      [phone.id, 1, { techFeatures: ["upf50"] }, "techFeatures"],
      [clothing.id, 1, { occasion: null }, "occasion"],
      [clothing.id, 1, { sleeve: null }, "sleeve"],
      [clothing.id, 1, { colorFamily: null }, "colorFamily"],
      [clothing.id, 1, { sleeve: "sleeveless" }, "sleeve"],
      [clothing.id, 1, { techFeatures: ["nope"] }, "techFeatures.0"],
    ];
    const events = await count("outbox_events");
    for (const [id, version, body, path] of cases) {
      const before = await itemRow(id);
      const res = await patch(vendedor, id, version, body);
      expect(res.status).toBe(400);
      expect(res.body.error).toBe("validation_error");
      expect(res.body.details.map((d: { path: string }) => d.path)).toContain(path);
      expect(await itemRow(id)).toEqual(before);
    }
    expect(await count("outbox_events")).toBe(events);
  });

  it("non-owner PATCH of a published item is 403; of another user's draft is 404", async () => {
    const published = await createAs(vendedor, validItem({ status: "published" }));
    const draft = await createAs(vendedor);
    const events = await count("outbox_events");
    const beforePublished = await itemRow(published.id);
    const beforeDraft = await itemRow(draft.id);

    const forbiddenRes = await patch(comprador, published.id, 1, { city: "Puebla" });
    expect(forbiddenRes.status).toBe(403);
    expect(forbiddenRes.body).toEqual({ error: "forbidden" });

    const hidden = await patch(comprador, draft.id, 1, { city: "Puebla" });
    expect(hidden.status).toBe(404);
    expect(hidden.body).toEqual({ error: "not_found" });

    expect(await itemRow(published.id)).toEqual(beforePublished);
    expect(await itemRow(draft.id)).toEqual(beforeDraft);
    expect(await count("outbox_events")).toBe(events);
  });

  it("admin PATCH is 403 (admin moderates through pause/delete, never edits content)", async () => {
    const { id } = await createAs(vendedor, validItem({ status: "published" }));
    const before = await itemRow(id);
    const res = await patch(admin, id, 1, { title: "Editado por admin" });
    expect(res.status).toBe(403);
    expect(res.body).toEqual({ error: "forbidden" });
    expect(await itemRow(id)).toEqual(before);
  });

  it("answers 404 for an unknown id and 401 without a token", async () => {
    const res = await patch(vendedor, randomUUID(), 1, { city: "Puebla" });
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: "not_found" });
    const anon = await request(app).patch(`/api/items/${randomUUID()}`).set("If-Match", "1").send({});
    expect(anon.status).toBe(401);
  });

  it("answers 409 invalid_state for reserved and sold items", async () => {
    for (const status of ["reserved", "sold"] as const) {
      const id = await insertStatusRow(status);
      const before = await itemRow(id);
      const res = await patch(vendedor, id, 1, { city: "Puebla" });
      expect(res.status).toBe(409);
      expect(res.body).toEqual({ error: "invalid_state", status });
      expect(await itemRow(id)).toEqual(before);
    }
  });
});

describe("publish and pause", () => {
  const act = (token: string, id: string, action: "publish" | "pause") =>
    request(app).post(`/api/items/${id}/${action}`).set(bearer(token));

  it("publishes a draft (owner), setting published_at and bumping version", async () => {
    const { id } = await createAs(vendedor);
    const res = await act(vendedor, id, "publish");
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id, status: "published", version: 2 });
    expect(res.body.publishedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it("re-publish after pause sets a fresh published_at", async () => {
    const { id } = await createAs(vendedor, validItem({ status: "published" }));
    await dataSource.query(`UPDATE items SET published_at = now() - interval '10 days' WHERE id = $1`, [id]);
    await act(vendedor, id, "pause").expect(200);
    const res = await act(vendedor, id, "publish");
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: "published", version: 3 });
    expect(Date.now() - new Date(res.body.publishedAt).getTime()).toBeLessThan(60_000);
  });

  it("pauses a published item as owner or admin", async () => {
    const a = await createAs(vendedor, validItem({ status: "published" }));
    const b = await createAs(vendedor, validItem({ status: "published" }));
    const own = await act(vendedor, a.id, "pause");
    expect(own.status).toBe(200);
    expect(own.body).toMatchObject({ status: "paused", version: 2 });
    const mod = await act(admin, b.id, "pause");
    expect(mod.status).toBe(200);
    expect(mod.body).toMatchObject({ status: "paused", version: 2 });
  });

  it("what an admin paused only an admin publishes again; the owner is told why", async () => {
    const { id } = await createAs(vendedor, validItem({ status: "published" }));
    const paused = await act(admin, id, "pause").expect(200);
    expect(paused.body.pausedByAdmin).toBe(true);
    const mine = await request(app).get("/api/me/items").set(bearer(vendedor)).expect(200);
    expect(mine.body.items.find((i: any) => i.id === id).pausedByAdmin).toBe(true);

    const before = await itemRow(id);
    const events = await count("outbox_events");
    const denied = await act(vendedor, id, "publish");
    expect(denied.status).toBe(403);
    expect(denied.body).toEqual({ error: "paused_by_admin" });
    expect(await itemRow(id)).toEqual(before);
    expect(await count("outbox_events")).toBe(events);
    // Somebody else learns nothing about it.
    expect((await act(comprador, id, "publish")).status).toBe(404);

    const back = await act(admin, id, "publish").expect(200);
    expect(back.body).toMatchObject({ status: "published", version: 3 });
    expect(back.body).not.toHaveProperty("pausedByAdmin");
    // From here on it is the owner's again.
    expect((await act(vendedor, id, "pause").expect(200)).body).not.toHaveProperty("pausedByAdmin");
    await act(vendedor, id, "publish").expect(200);
  });

  it("an edit does not lift an admin's pause, and an admin cannot publish what the owner paused", async () => {
    const a = await createAs(vendedor, validItem({ status: "published" }));
    await act(admin, a.id, "pause").expect(200);
    await request(app).patch(`/api/items/${a.id}`).set(bearer(vendedor)).set("If-Match", "2").send({ city: "Puebla" }).expect(200);
    expect((await act(vendedor, a.id, "publish")).status).toBe(403);
    const b = await createAs(vendedor, validItem({ status: "published" }));
    await act(vendedor, b.id, "pause").expect(200);
    expect((await act(admin, b.id, "publish")).body).toEqual({ error: "forbidden" });
  });

  it("answers 409 invalid_transition with from/to and changes nothing", async () => {
    const draft = await createAs(vendedor);
    const published = await createAs(vendedor, validItem({ status: "published" }));
    const reserved = await insertStatusRow("reserved");
    const events = await count("outbox_events");
    const cases: [string, "publish" | "pause", string, string][] = [
      [draft.id, "pause", "draft", "paused"],
      [published.id, "publish", "published", "published"],
      [reserved, "publish", "reserved", "published"],
      [reserved, "pause", "reserved", "paused"],
    ];
    for (const [id, action, from, to] of cases) {
      const before = await itemRow(id);
      const res = await act(vendedor, id, action);
      expect(res.status).toBe(409);
      expect(res.body).toEqual({ error: "invalid_transition", from, to });
      expect(await itemRow(id)).toEqual(before);
    }
    expect(await count("outbox_events")).toBe(events);
  });

  it("non-owner publish/pause: 403 on visible items, 404 on hidden drafts; admin cannot publish", async () => {
    const draft = await createAs(vendedor);
    const published = await createAs(vendedor, validItem({ status: "published" }));
    const events = await count("outbox_events");
    expect((await act(comprador, published.id, "pause")).body).toEqual({ error: "forbidden" });
    expect((await act(comprador, published.id, "pause")).status).toBe(403);
    expect((await act(comprador, draft.id, "publish")).status).toBe(404);
    // Admin can see the draft but publishing content is the owner's call.
    const adminPublish = await act(admin, draft.id, "publish");
    expect(adminPublish.status).toBe(403);
    expect(adminPublish.body).toEqual({ error: "forbidden" });
    expect((await itemRow(draft.id)).status).toBe("draft");
    expect((await itemRow(published.id)).status).toBe("published");
    expect(await count("outbox_events")).toBe(events);
  });

  it("answers 404 for unknown/invalid ids and 401 without a token", async () => {
    expect((await act(vendedor, randomUUID(), "publish")).status).toBe(404);
    expect((await act(vendedor, "nope", "pause")).status).toBe(404);
    const anon = await request(app).post(`/api/items/${randomUUID()}/publish`);
    expect(anon.status).toBe(401);
  });
});

describe("DELETE /api/items/:id", () => {
  it("lets the owner delete a draft, published or paused item (204, row gone)", async () => {
    const draft = await createAs(vendedor);
    const published = await createAs(vendedor, validItem({ status: "published" }));
    const paused = await createAs(vendedor, validItem({ status: "published" }));
    await request(app).post(`/api/items/${paused.id}/pause`).set(bearer(vendedor)).expect(200);
    for (const { id } of [draft, published, paused]) {
      const res = await request(app).delete(`/api/items/${id}`).set(bearer(vendedor));
      expect(res.status).toBe(204);
      expect(res.text).toBe("");
      expect(await dataSource.query(`SELECT 1 FROM items WHERE id = $1`, [id])).toHaveLength(0);
    }
  });

  it("lets an admin delete someone else's item", async () => {
    const { id } = await createAs(vendedor, validItem({ status: "published" }));
    const res = await request(app).delete(`/api/items/${id}`).set(bearer(admin));
    expect(res.status).toBe(204);
    expect(await count("items")).toBe(0);
  });

  it("answers 409 invalid_state for reserved and sold items and keeps the row", async () => {
    for (const status of ["reserved", "sold"] as const) {
      const id = await insertStatusRow(status);
      const events = await count("outbox_events");
      const res = await request(app).delete(`/api/items/${id}`).set(bearer(vendedor));
      expect(res.status).toBe(409);
      expect(res.body).toEqual({ error: "invalid_state", status });
      expect(await itemRow(id)).toBeDefined();
      expect(await count("outbox_events")).toBe(events);
    }
  });

  it("answers 403 for a non-owner on a published item, 404 on a hidden draft and unknown ids", async () => {
    const published = await createAs(vendedor, validItem({ status: "published" }));
    const draft = await createAs(vendedor);
    const events = await count("outbox_events");
    const forbiddenRes = await request(app).delete(`/api/items/${published.id}`).set(bearer(comprador));
    expect(forbiddenRes.status).toBe(403);
    expect(forbiddenRes.body).toEqual({ error: "forbidden" });
    expect((await request(app).delete(`/api/items/${draft.id}`).set(bearer(comprador))).status).toBe(404);
    expect((await request(app).delete(`/api/items/${randomUUID()}`).set(bearer(vendedor))).status).toBe(404);
    expect((await request(app).delete(`/api/items/${draft.id}`)).status).toBe(401);
    expect(await count("items")).toBe(2);
    expect(await count("outbox_events")).toBe(events);
  });
});

describe("outbox (S9)", () => {
  it("writes exactly one event per successful mutation, in order, with the right payload", async () => {
    const created = await createAs(vendedor);
    const id = created.id;
    const updated = await request(app)
      .patch(`/api/items/${id}`)
      .set(bearer(vendedor))
      .set("If-Match", "1")
      .send({ title: "Título actualizado" })
      .expect(200);
    const published = await request(app).post(`/api/items/${id}/publish`).set(bearer(vendedor)).expect(200);
    const paused = await request(app).post(`/api/items/${id}/pause`).set(bearer(admin)).expect(200);
    await request(app).delete(`/api/items/${id}`).set(bearer(vendedor)).expect(204);

    const events = await outbox();
    expect(events.map((e) => e.event_type)).toEqual([
      "item.created",
      "item.updated",
      "item.published",
      "item.paused",
      "item.deleted",
    ]);
    for (const e of events) {
      expect(e.aggregate_type).toBe("item");
      expect(e.aggregate_id).toBe(id);
    }
    expect(events[0]!.payload).toEqual(created);
    expect(events[1]!.payload).toEqual(updated.body);
    expect(events[2]!.payload).toEqual(published.body);
    expect(events[3]!.payload).toEqual(paused.body);
    // S6: the deleted row had version 4, so the event carries 5, above every earlier event.
    expect(events[4]!.payload).toEqual({ id, version: 5 });
  });

  it("creating directly as published writes item.created then item.published", async () => {
    const created = await createAs(vendedor, validItem({ status: "published" }));
    const events = await outbox();
    expect(events.map((e) => e.event_type)).toEqual(["item.created", "item.published"]);
    expect(events[0]!.payload).toEqual(created);
  });

  it("rolls the item change back when the transaction fails after the write", async () => {
    // A trigger that rejects outbox inserts proves the item write and event share a transaction.
    await dataSource.query(`
      CREATE FUNCTION fail_outbox() RETURNS trigger LANGUAGE plpgsql AS
        $$ BEGIN RAISE EXCEPTION 'outbox down'; END $$`);
    await dataSource.query(
      `CREATE TRIGGER fail_outbox BEFORE INSERT ON outbox_events FOR EACH ROW EXECUTE FUNCTION fail_outbox()`,
    );
    try {
      const res = await create(vendedor);
      expect(res.status).toBe(500);
      expect(res.body).toEqual({ error: "internal_error" });
      expect(await count("items")).toBe(0);
    } finally {
      await dataSource.query(`DROP TRIGGER fail_outbox ON outbox_events`);
      await dataSource.query(`DROP FUNCTION fail_outbox()`);
    }
  });
});

describe("Idempotency-Key (S8)", () => {
  const post = (token: string, key: string | undefined, body: object = validItem()) => {
    const r = request(app).post("/api/items").set(bearer(token));
    if (key !== undefined) r.set("Idempotency-Key", key);
    return r.send(body);
  };

  it("rejects a key that is not a UUID with 400", async () => {
    const res = await post(vendedor, "not-a-uuid");
    expect(res.status).toBe(400);
    expect(res.body).toEqual({
      error: "validation_error",
      details: [{ path: "Idempotency-Key", message: "Must be a UUID" }],
    });
    expect(await count("items")).toBe(0);
    expect(await count("idempotency_keys")).toBe(0);
  });

  it("replays the identical status and body without creating a second item or event", async () => {
    const key = randomUUID();
    const first = await post(vendedor, key);
    expect(first.status).toBe(201);
    const second = await post(vendedor, key);
    expect(second.status).toBe(201);
    expect(second.body).toEqual(first.body);
    expect(await count("items")).toBe(1);
    expect(await count("outbox_events")).toBe(1);
    expect(await count("idempotency_keys")).toBe(1);
  });

  it("treats a reordered body as the same request (canonical JSON)", async () => {
    const key = randomUUID();
    const body = validItem();
    const reordered = Object.fromEntries(Object.entries(body).reverse());
    const first = await post(vendedor, key, body);
    const second = await post(vendedor, key, reordered);
    expect(second.status).toBe(201);
    expect(second.body).toEqual(first.body);
    expect(await count("items")).toBe(1);
  });

  it("answers 422 idempotency_key_reused when the same key carries a different body", async () => {
    const key = randomUUID();
    const first = await post(vendedor, key);
    const res = await post(vendedor, key, validItem({ title: "Otro anuncio distinto" }));
    expect(res.status).toBe(422);
    expect(res.body).toEqual({ error: "idempotency_key_reused" });
    expect(await count("items")).toBe(1);
    expect(await count("outbox_events")).toBe(1);
    const [row] = await dataSource.query(`SELECT response_body FROM idempotency_keys`);
    expect(row.response_body).toEqual(first.body);
  });

  it("scopes keys per user: the same key from another user creates its own item", async () => {
    const key = randomUUID();
    const a = await post(vendedor, key);
    const b = await post(comprador, key);
    expect(a.status).toBe(201);
    expect(b.status).toBe(201);
    expect(b.body.id).not.toBe(a.body.id);
    expect(await count("items")).toBe(2);
  });

  it("does not store failures: a 400 leaves the key reusable", async () => {
    const key = randomUUID();
    const bad = await post(vendedor, key, validItem({ priceCents: 0 }));
    expect(bad.status).toBe(400);
    expect(await count("idempotency_keys")).toBe(0);
    const ok = await post(vendedor, key);
    expect(ok.status).toBe(201);
    expect(await count("items")).toBe(1);
  });

  it("rolls back the claimed key on a 4xx produced inside the transaction", async () => {
    const { id } = await createAs(vendedor);
    const key = randomUUID();
    const patch = (version: number, city: string) =>
      request(app)
        .patch(`/api/items/${id}`)
        .set(bearer(vendedor))
        .set("If-Match", String(version))
        .set("Idempotency-Key", key)
        .send({ city });
    const stale = await patch(7, "Puebla");
    expect(stale.status).toBe(409);
    expect(stale.body).toEqual({ error: "version_conflict", currentVersion: 1 });
    expect(await count("idempotency_keys")).toBe(0);
    const retry = await patch(1, "Puebla");
    expect(retry.status).toBe(200);
    expect(retry.body.version).toBe(2);
  });

  it("makes PATCH idempotent: a replay returns the stored 200 and does not bump the version twice", async () => {
    const { id } = await createAs(vendedor);
    const key = randomUUID();
    const send = () =>
      request(app)
        .patch(`/api/items/${id}`)
        .set(bearer(vendedor))
        .set("If-Match", "1")
        .set("Idempotency-Key", key)
        .send({ city: "Puebla" });
    const first = await send();
    const second = await send();
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(second.body).toEqual(first.body);
    expect((await itemRow(id)).version).toBe(2);
    expect(await count("outbox_events")).toBe(2);
    const reused = await request(app)
      .patch(`/api/items/${id}`)
      .set(bearer(vendedor))
      .set("If-Match", "1")
      .set("Idempotency-Key", key)
      .send({ city: "Monterrey" });
    expect(reused.status).toBe(422);
    expect(reused.body).toEqual({ error: "idempotency_key_reused" });
  });

  it("two concurrent POSTs with the same key create exactly one item", async () => {
    const key = randomUUID();
    const results = await Promise.all([post(vendedor, key), post(vendedor, key)]);
    expect(results.map((r) => r.status)).toEqual([201, 201]);
    expect(results[1]!.body).toEqual(results[0]!.body);
    expect(await count("items")).toBe(1);
    expect(await count("outbox_events")).toBe(1);
    expect(await count("idempotency_keys")).toBe(1);
  });

  it("many concurrent POSTs with the same key still create exactly one item", async () => {
    const key = randomUUID();
    const results = await Promise.all(Array.from({ length: 8 }, () => post(vendedor, key)));
    expect(results.every((r) => r.status === 201)).toBe(true);
    expect(new Set(results.map((r) => r.body.id)).size).toBe(1);
    expect(await count("items")).toBe(1);
  });

  it("requests without a key are never deduplicated", async () => {
    await post(vendedor, undefined);
    await post(vendedor, undefined);
    expect(await count("items")).toBe(2);
    expect(await count("idempotency_keys")).toBe(0);
  });
});
