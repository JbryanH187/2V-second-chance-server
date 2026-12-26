import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Express } from "express";
import request from "supertest";
import type { DataSource } from "typeorm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.ts";
import {
  DEFAULT_RATE_LIMITS,
  rateLimitsFromEnv,
  trustProxyFromEnv,
  type RateLimitsConfig,
} from "../src/http/rate-limits.ts";
import { inMs, publishItem, reserveWithChat } from "./helpers/chat.ts";
import { jpeg } from "./helpers/images.ts";
import { bearer, bootstrap, tokenFor, validItem } from "./helpers/items.ts";

let dataSource: DataSource;
let vendedor: string;
let comprador: string;
let admin: string;
let scratch: string;

const WINDOW = 60_000;
const limit = (max: number, windowMs = WINDOW) => ({ max, windowMs });
const appWith = (rateLimits: Partial<RateLimitsConfig>, trustProxy?: number | false): Express =>
  createApp(dataSource, { assetsDir: scratch, rateLimits, ...(trustProxy === undefined ? {} : { trustProxy }) });
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

beforeAll(async () => {
  ({ dataSource } = await bootstrap());
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "relevo-rate-"));
  const open = createApp(dataSource);
  [vendedor, comprador, admin] = await Promise.all([
    tokenFor(open, "vendedor"),
    tokenFor(open, "comprador"),
    tokenFor(open, "admin"),
  ]);
});

afterAll(async () => {
  await dataSource.destroy();
  fs.rmSync(scratch, { recursive: true, force: true });
});

const TOO_MANY = { error: "too_many_requests" };
function expectThrottled(res: request.Response) {
  expect(res.status).toBe(429);
  expect(res.body).toEqual(TOO_MANY);
  expect(res.headers["retry-after"]).toMatch(/^[1-9]\d*$/);
}

describe("configuration", () => {
  it("has generous defaults", () => {
    expect(DEFAULT_RATE_LIMITS).toEqual({
      login: { max: 30, windowMs: 15 * 60_000 },
      uploads: { max: 40, windowMs: 3_600_000 },
      messages: { max: 60, windowMs: 60_000 },
      proposals: { max: 20, windowMs: 10 * 60_000 },
      listings: { max: 60, windowMs: 3_600_000 },
    });
    expect(rateLimitsFromEnv({})).toEqual(DEFAULT_RATE_LIMITS);
  });

  it("reads the maximums from the environment and keeps the windows", () => {
    const limits = rateLimitsFromEnv({
      RATE_LOGIN_MAX: "5",
      RATE_UPLOADS_MAX: "6",
      RATE_MESSAGES_MAX: "7",
      RATE_PROPOSALS_MAX: "8",
      RATE_LISTINGS_MAX: "9",
    });
    expect(limits.login).toEqual({ ...DEFAULT_RATE_LIMITS.login, max: 5 });
    expect(limits.uploads.max).toBe(6);
    expect(limits.messages.max).toBe(7);
    expect(limits.proposals.max).toBe(8);
    expect(limits.listings.max).toBe(9);
    expect(rateLimitsFromEnv({ RATE_LOGIN_MAX: "" })).toEqual(DEFAULT_RATE_LIMITS);
  });

  it.each(["0", "-1", "1.5", "abc", "99999999999"])("rejects RATE_LOGIN_MAX=%s", (raw) => {
    expect(() => rateLimitsFromEnv({ RATE_LOGIN_MAX: raw })).toThrow(/RATE_LOGIN_MAX must be a positive integer/);
  });

  it("TRUST_PROXY is off by default and counts own proxies", () => {
    expect(trustProxyFromEnv({})).toBe(false);
    expect(trustProxyFromEnv({ TRUST_PROXY: "" })).toBe(false);
    expect(trustProxyFromEnv({ TRUST_PROXY: "0" })).toBe(false);
    expect(trustProxyFromEnv({ TRUST_PROXY: "2" })).toBe(2);
  });

  it.each(["true", "-1", "1.5", "loopback", "99"])("TRUST_PROXY=%s is refused", (raw) => {
    expect(() => trustProxyFromEnv({ TRUST_PROXY: raw })).toThrow(/TRUST_PROXY must be/);
  });
});

describe("POST /api/auth/login (per IP)", () => {
  const attempt = (app: Express, password: string, forwarded?: string, username = "vendedor") => {
    const r = request(app).post("/api/auth/login");
    if (forwarded) r.set("X-Forwarded-For", forwarded);
    return r.send({ username, password });
  };

  it("answers 429 after too many failed attempts, even with the right password", async () => {
    const app = appWith({ login: limit(3) });
    for (let i = 0; i < 3; i++) expect((await attempt(app, "wrong")).status).toBe(401);
    expectThrottled(await attempt(app, "wrong"));
    expectThrottled(await attempt(app, "vendedor"));
  });

  it("does not count successful logins (several people behind one address)", async () => {
    const app = appWith({ login: limit(2) });
    for (let i = 0; i < 6; i++) expect((await attempt(app, "vendedor")).status).toBe(200);
  });

  it("is not evaded by a spoofed X-Forwarded-For when TRUST_PROXY is off", async () => {
    const app = appWith({ login: limit(2) }, false);
    expect((await attempt(app, "wrong", "198.51.100.1")).status).toBe(401);
    expect((await attempt(app, "wrong", "198.51.100.2")).status).toBe(401);
    expectThrottled(await attempt(app, "wrong", "198.51.100.3"));
    expectThrottled(await attempt(app, "wrong", "198.51.100.4, 198.51.100.5"));
  });

  it("is not evaded by a spoofed X-Forwarded-For when TRUST_PROXY=1 (the proxy appends the real address)", async () => {
    const app = appWith({ login: limit(2) }, 1);
    expect((await attempt(app, "wrong", "1.1.1.1, 203.0.113.7")).status).toBe(401);
    expect((await attempt(app, "wrong", "2.2.2.2, 203.0.113.7")).status).toBe(401);
    expectThrottled(await attempt(app, "wrong", "3.3.3.3, 203.0.113.7"));
    // ...while another real address has its own allowance: the header the proxy wrote is honoured.
    expect((await attempt(app, "wrong", "3.3.3.3, 203.0.113.8")).status).toBe(401);
  });

  it("with two own proxies (Caddy then nginx) the address is the one Caddy saw; entries a client prepends are ignored", async () => {
    // The socket is nginx; nginx appends Caddy's address to what Caddy wrote (the client).
    const app = appWith({ login: limit(1) }, 2);
    expect((await attempt(app, "wrong", "203.0.113.7, 198.51.100.9")).status).toBe(401);
    expectThrottled(await attempt(app, "wrong", "203.0.113.7, 198.51.100.9"));
    expectThrottled(await attempt(app, "wrong", "9.9.9.9, 203.0.113.7, 198.51.100.9"));
    expect((await attempt(app, "wrong", "203.0.113.9, 198.51.100.9")).status).toBe(401);
  });

  it("never reports its own misconfiguration warnings on the console", async () => {
    const errors: unknown[][] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => void errors.push(args);
    try {
      const app = appWith({ login: limit(2) }, false);
      await attempt(app, "wrong", "198.51.100.1");
    } finally {
      console.error = original;
    }
    expect(errors).toEqual([]);
  });
});

describe("POST /api/uploads (per user)", () => {
  const upload = (app: Express, token: string | null) => {
    const r = request(app).post("/api/uploads").set("Content-Type", "image/jpeg");
    if (token) r.set(bearer(token));
    return r.send(jpeg());
  };

  it("throttles one user, not the next one, and never anonymous requests", async () => {
    const app = appWith({ uploads: limit(2) });
    expect((await upload(app, vendedor)).status).toBe(201);
    expect((await upload(app, vendedor)).status).toBe(201);
    expectThrottled(await upload(app, vendedor));
    expect((await upload(app, comprador)).status).toBe(201);
    for (let i = 0; i < 4; i++) expect((await upload(app, null)).status).toBe(401);
  });
});

describe("POST /api/items (per user)", () => {
  it("throttles creating listings per user and does not store the refused one", async () => {
    const app = appWith({ listings: limit(2) });
    const create = (token: string, title: string) =>
      request(app).post("/api/items").set(bearer(token)).set("Idempotency-Key", randomUUID()).send(validItem({ title }));
    expect((await create(vendedor, "Primero")).status).toBe(201);
    expect((await create(vendedor, "Segundo")).status).toBe(201);
    const before = (await dataSource.query(`SELECT count(*)::int AS n FROM items`))[0].n as number;
    expectThrottled(await create(vendedor, "Tercero"));
    expect((await dataSource.query(`SELECT count(*)::int AS n FROM items`))[0].n).toBe(before);
    expect((await create(comprador, "De otro usuario")).status).toBe(201);
  });

  it("does not throttle edits, reads or the other routes with the same limit exhausted", async () => {
    const app = appWith({ listings: limit(1) });
    const first = await request(app).post("/api/items").set(bearer(vendedor)).send(validItem({ status: "published" }));
    expect(first.status).toBe(201);
    for (let i = 0; i < 3; i++) expect((await request(app).get(`/api/items/${first.body.id}`)).status).toBe(200);
    expect((await request(app).get("/api/items")).status).toBe(200);
    expect((await request(app).get("/api/me/items").set(bearer(vendedor))).status).toBe(200);
  });
});

describe("chat (per user)", () => {
  it("throttles messages by user, not by address, without storing the refused one", async () => {
    const app = appWith({ messages: limit(2) });
    const { conversationId } = await reserveWithChat(app, vendedor, comprador);
    const say = (token: string, body: string, key = randomUUID()) =>
      request(app).post(`/api/conversations/${conversationId}/messages`).set(bearer(token)).set("Idempotency-Key", key).send({ body });
    expect((await say(comprador, "uno")).status).toBe(201);
    expect((await say(comprador, "dos")).status).toBe(201);
    const refusedKey = randomUUID();
    expectThrottled(await say(comprador, "tres", refusedKey));
    // Same address (supertest), another person: their own allowance.
    expect((await say(vendedor, "respuesta")).status).toBe(201);

    const stored = await dataSource.query(`SELECT body FROM messages WHERE conversation_id = $1 ORDER BY id`, [conversationId]);
    expect(stored.map((m: { body: string }) => m.body)).toEqual(["uno", "dos", "respuesta"]);
    expect(await dataSource.query(`SELECT 1 FROM idempotency_keys WHERE key = $1`, [refusedKey])).toEqual([]);
  });

  it("a throttled message can be retried with the same Idempotency-Key once the window passes", async () => {
    const app = appWith({ messages: limit(1, 1000) });
    const { conversationId } = await reserveWithChat(app, vendedor, comprador);
    const say = (key: string, body: string) =>
      request(app).post(`/api/conversations/${conversationId}/messages`).set(bearer(comprador)).set("Idempotency-Key", key).send({ body });
    expect((await say(randomUUID(), "primero")).status).toBe(201);
    const key = randomUUID();
    expectThrottled(await say(key, "segundo"));
    await sleep(1100);
    const retry = await say(key, "segundo");
    expect(retry.status).toBe(201);
    expect(retry.body.body).toBe("segundo");
    // The replay is a request like any other: it waits for its own window.
    await sleep(1100);
    const again = await say(key, "segundo");
    expect(again.status).toBe(201);
    expect(again.body.id).toBe(retry.body.id);
  });

  it("throttles meeting proposals by user, and accepting one stays free", async () => {
    const app = appWith({ proposals: limit(1) });
    const { conversationId } = await reserveWithChat(app, vendedor, comprador);
    const propose = (token: string, place: string) =>
      request(app).post(`/api/conversations/${conversationId}/meetings`).set(bearer(token)).send({ place, at: inMs(3_600_000) });
    const first = await propose(comprador, "Plaza Sur");
    expect(first.status).toBe(201);
    expectThrottled(await propose(comprador, "Plaza Norte"));
    const accepted = await request(app)
      .post(`/api/conversations/${conversationId}/meetings/${first.body.id}/accept`)
      .set(bearer(vendedor));
    expect(accepted.status).toBe(200);
    // An administrator is a user like any other here.
    expect((await request(app).post(`/api/conversations/${conversationId}/meetings`).set(bearer(admin)).send({ place: "x y z", at: inMs(60_000) })).status).toBe(404);
  });

  it("keeps the other chat routes unthrottled", async () => {
    const app = appWith({ messages: limit(1), proposals: limit(1) });
    const { conversationId } = await reserveWithChat(app, vendedor, comprador);
    for (let i = 0; i < 5; i++) {
      expect((await request(app).get(`/api/conversations/${conversationId}`).set(bearer(comprador))).status).toBe(200);
    }
    await publishItem(app, vendedor);
  });
});
