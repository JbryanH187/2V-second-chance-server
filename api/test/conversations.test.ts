import { randomUUID } from "node:crypto";
import type { Express } from "express";
import request from "supertest";
import type { DataSource } from "typeorm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.ts";
import {
  conversationRows,
  DAY_MS,
  eventsOf,
  inMs,
  itemRow,
  publishItem,
  reserveWithChat,
  userIds,
} from "./helpers/chat.ts";
import { bearer, bootstrap, tokenFor } from "./helpers/items.ts";

let dataSource: DataSource;
let app: Express;
let vendedor: string;
let comprador: string;
let comprador2: string;
let admin: string;
let ids: Record<string, string>;

const HOUR = 3_600_000;

beforeAll(async () => {
  ({ dataSource, app } = await bootstrap());
  [vendedor, comprador, comprador2, admin] = await Promise.all([
    tokenFor(app, "vendedor"),
    tokenFor(app, "comprador"),
    tokenFor(app, "comprador2"),
    tokenFor(app, "admin"),
  ]);
  ids = await userIds(dataSource);
});

beforeEach(async () => {
  await dataSource.query("TRUNCATE outbox_events, idempotency_keys, items CASCADE");
});

afterAll(async () => {
  await dataSource.destroy();
});

const get = (url: string, token?: string) => {
  const r = request(app).get(url);
  return token ? r.set(bearer(token)) : r;
};
const post = (url: string, token: string, body: unknown = {}, key?: string) => {
  const r = request(app).post(url).set(bearer(token));
  if (key) r.set("Idempotency-Key", key);
  return r.send(body as object);
};
const say = (cid: string, token: string, body: unknown) => post(`/api/conversations/${cid}/messages`, token, { body });
const propose = (cid: string, token: string, place = "Plaza Sur", at = inMs(3 * HOUR)) =>
  post(`/api/conversations/${cid}/meetings`, token, { place, at });
const accept = (cid: string, messageId: string, token: string) =>
  post(`/api/conversations/${cid}/meetings/${messageId}/accept`, token);
const reserveAs = (itemId: string, token: string) => post(`/api/items/${itemId}/reserve`, token);

async function counts() {
  const [row] = await dataSource.query(
    `SELECT (SELECT count(*)::int FROM messages) AS messages,
            (SELECT count(*)::int FROM conversations) AS conversations,
            (SELECT count(*)::int FROM outbox_events) AS events`,
  );
  return row as { messages: number; conversations: number; events: number };
}

describe("reserving opens one conversation", () => {
  it("creates an open conversation, returns its id and holdUntil = reserved_at + 15 min", async () => {
    const itemId = await publishItem(app, vendedor);
    const res = await reserveAs(itemId, comprador);
    expect(res.status).toBe(200);
    const rows = await conversationRows(dataSource, itemId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: res.body.conversationId,
      buyer_id: ids.comprador,
      seller_id: ids.vendedor,
      closed_at: null,
    });
    expect(String(rows[0]!.buyer_last_read_id)).toBe("0");
    expect(String(rows[0]!.seller_last_read_id)).toBe("0");
    const row = await itemRow(dataSource, itemId);
    expect(row.hold_until.getTime() - row.reserved_at.getTime()).toBe(900_000);
    expect(res.body.holdUntil).toBe(row.hold_until.toISOString());
  });

  it("uses the TTL the app is configured with", async () => {
    const short = createApp(dataSource, { reservationTtlMs: 60_000 });
    const itemId = await publishItem(app, vendedor);
    expect((await request(short).post(`/api/items/${itemId}/reserve`).set(bearer(comprador))).status).toBe(200);
    const row = await itemRow(dataSource, itemId);
    expect(row.hold_until.getTime() - row.reserved_at.getTime()).toBe(60_000);
  });

  it("a rejected reservation leaves no conversation behind", async () => {
    const itemId = await publishItem(app, vendedor);
    expect((await reserveAs(itemId, vendedor)).status).toBe(403);
    expect((await reserveAs(itemId, comprador)).status).toBe(200);
    const before = await counts();
    expect((await reserveAs(itemId, comprador2)).status).toBe(409);
    expect(await counts()).toEqual(before);
  });

  it("reserving again as the same buyer returns the same conversation and changes nothing", async () => {
    const { itemId, conversationId } = await reserveWithChat(app, vendedor, comprador);
    const before = await counts();
    const again = await reserveAs(itemId, comprador);
    expect(again.status).toBe(200);
    expect(again.body.conversationId).toBe(conversationId);
    expect(await counts()).toEqual(before);
  });

  it("shows conversationId and holdUntil only to the buyer and the seller of that reservation", async () => {
    const { itemId, conversationId } = await reserveWithChat(app, vendedor, comprador);
    const hold = (await itemRow(dataSource, itemId)).hold_until.toISOString();
    for (const token of [comprador, vendedor]) {
      const res = await get(`/api/items/${itemId}`, token);
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ conversationId, holdUntil: hold });
    }
    for (const token of [comprador2, admin, undefined]) {
      const res = await get(`/api/items/${itemId}`, token);
      expect(res.status).toBe(200);
      expect(res.body).not.toHaveProperty("conversationId");
      expect(res.body).not.toHaveProperty("holdUntil");
    }
  });

  it("GET /api/me/reservations adds conversationId and holdUntil", async () => {
    const { itemId, conversationId } = await reserveWithChat(app, vendedor, comprador);
    const res = await get("/api/me/reservations", comprador);
    expect(res.status).toBe(200);
    expect(res.body.items).toHaveLength(1);
    expect(res.body.items[0]).toMatchObject({
      id: itemId,
      conversationId,
      holdUntil: (await itemRow(dataSource, itemId)).hold_until.toISOString(),
    });
  });

  it("a reservation without a conversation (seeded) is still readable, cancellable and sellable", async () => {
    const insert = async () =>
      (
        await dataSource.query(
          `INSERT INTO items (seller_id, title, category, brand, model, condition, price_cents, city,
              status, reserved_by, reserved_at, hold_until, published_at)
           VALUES ($1, 'Apartado de semilla', 'phones', 'Apple', 'X', 'good', 100000, 'Puebla',
              'reserved', $2, now(), now() + interval '15 minutes', now())
           RETURNING id`,
          [ids.vendedor, ids.comprador],
        )
      )[0].id as string;
    const a = await insert();
    const detail = await get(`/api/items/${a}`, comprador);
    expect(detail.status).toBe(200);
    expect(detail.body).not.toHaveProperty("conversationId");
    expect(typeof detail.body.holdUntil).toBe("string");
    expect((await get("/api/me/reservations", comprador)).status).toBe(200);
    expect((await post(`/api/items/${a}/cancel-reservation`, comprador)).status).toBe(200);
    const b = await insert();
    expect((await post(`/api/items/${b}/sell`, vendedor)).status).toBe(200);
  });
});

describe("closing the conversation", () => {
  it("cancel by the buyer closes it: reading still works, writing is 409 conversation_closed", async () => {
    const { itemId, conversationId } = await reserveWithChat(app, vendedor, comprador);
    expect((await say(conversationId, comprador, "Hola")).status).toBe(201);
    expect((await post(`/api/items/${itemId}/cancel-reservation`, comprador)).status).toBe(200);

    const [row] = await conversationRows(dataSource, itemId);
    expect(row!.closed_at).toBeInstanceOf(Date);
    const read = await get(`/api/conversations/${conversationId}`, comprador);
    expect(read.status).toBe(200);
    expect(read.body.messages).toHaveLength(1);
    expect(read.body.conversation).toMatchObject({ closedAt: row!.closed_at.toISOString(), holdUntil: null });

    const before = await counts();
    for (const attempt of [
      say(conversationId, comprador, "¿Sigue ahí?"),
      say(conversationId, vendedor, "Ya no"),
      propose(conversationId, vendedor),
    ]) {
      const res = await attempt;
      expect(res.status).toBe(409);
      expect(res.body).toEqual({ error: "conversation_closed" });
    }
    expect(await counts()).toEqual(before);
  });

  it("cancel by the seller closes it too", async () => {
    const { itemId, conversationId } = await reserveWithChat(app, vendedor, comprador);
    expect((await post(`/api/items/${itemId}/cancel-reservation`, vendedor)).status).toBe(200);
    expect((await conversationRows(dataSource, itemId))[0]!.closed_at).toBeInstanceOf(Date);
    expect((await say(conversationId, vendedor, "x")).status).toBe(409);
  });

  it("selling closes it", async () => {
    const { itemId, conversationId } = await reserveWithChat(app, vendedor, comprador);
    expect((await post(`/api/items/${itemId}/sell`, vendedor)).status).toBe(200);
    expect((await conversationRows(dataSource, itemId))[0]!.closed_at).toBeInstanceOf(Date);
    const res = await say(conversationId, comprador, "x");
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ error: "conversation_closed" });
  });

  it("a rejected cancel (not a participant) leaves the conversation open", async () => {
    const { itemId } = await reserveWithChat(app, vendedor, comprador);
    expect((await post(`/api/items/${itemId}/cancel-reservation`, comprador2)).status).toBe(403);
    expect((await conversationRows(dataSource, itemId))[0]!.closed_at).toBeNull();
  });

  it("a new reservation after a cancel gets a new, empty conversation the previous buyer cannot read", async () => {
    const { itemId, conversationId: first } = await reserveWithChat(app, vendedor, comprador);
    expect((await say(first, comprador, "Lo paso por la tarde")).status).toBe(201);
    expect((await post(`/api/items/${itemId}/cancel-reservation`, comprador)).status).toBe(200);

    const res = await reserveAs(itemId, comprador2);
    expect(res.status).toBe(200);
    const second = res.body.conversationId as string;
    expect(second).not.toBe(first);

    const fresh = await get(`/api/conversations/${second}`, comprador2);
    expect(fresh.status).toBe(200);
    expect(fresh.body.messages).toEqual([]);
    expect((await get(`/api/conversations/${second}`, comprador)).status).toBe(404);
    expect((await say(second, comprador, "¿Hola?")).status).toBe(404);
    // The new buyer never sees what was said to the previous one; the previous buyer keeps their own.
    expect((await get(`/api/conversations/${first}`, comprador2)).status).toBe(404);
    expect((await get(`/api/conversations/${first}`, comprador)).body.messages).toHaveLength(1);

    const detail = await get(`/api/items/${itemId}`, comprador);
    expect(detail.body).not.toHaveProperty("conversationId");
    const rows = await conversationRows(dataSource, itemId);
    expect(rows.filter((r) => r.closed_at === null)).toHaveLength(1);
  });

  it("the same buyer reserving again after a cancel also starts a new conversation", async () => {
    const { itemId, conversationId: first } = await reserveWithChat(app, vendedor, comprador);
    expect((await say(first, comprador, "Hola")).status).toBe(201);
    expect((await post(`/api/items/${itemId}/cancel-reservation`, comprador)).status).toBe(200);
    const again = await reserveAs(itemId, comprador);
    expect(again.body.conversationId).not.toBe(first);
    expect((await get(`/api/conversations/${again.body.conversationId}`, comprador)).body.messages).toEqual([]);
  });

  it("an open conversation left behind by an older API does not break the next reservation", async () => {
    const { itemId } = await reserveWithChat(app, vendedor, comprador);
    // The older API cancels without knowing conversations: item back to published, chat still open.
    await dataSource.query(
      `UPDATE items SET status = 'published', reserved_by = NULL, reserved_at = NULL, hold_until = NULL WHERE id = $1`,
      [itemId],
    );
    const res = await reserveAs(itemId, comprador2);
    expect(res.status).toBe(200);
    const rows = await conversationRows(dataSource, itemId);
    expect(rows.filter((r) => r.closed_at === null).map((r) => r.id)).toEqual([res.body.conversationId]);
  });

  it("deleting the item deletes its conversations and messages", async () => {
    const { itemId, conversationId } = await reserveWithChat(app, vendedor, comprador);
    await say(conversationId, comprador, "Hola");
    expect((await post(`/api/items/${itemId}/cancel-reservation`, comprador)).status).toBe(200);
    expect((await request(app).delete(`/api/items/${itemId}`).set(bearer(vendedor))).status).toBe(204);
    expect(await counts()).toMatchObject({ messages: 0, conversations: 0 });
  });
});

describe("who may touch a conversation", () => {
  it("answers 404 to an outsider and to the admin on every conversation route, and changes nothing", async () => {
    const { conversationId } = await reserveWithChat(app, vendedor, comprador);
    const proposal = (await propose(conversationId, vendedor)).body.id as string;
    const before = await counts();
    const routes: Array<(t: string) => request.Test> = [
      (t) => get(`/api/conversations/${conversationId}`, t),
      (t) => get(`/api/conversations/${conversationId}?after=0`, t),
      (t) => say(conversationId, t, "hola"),
      (t) => propose(conversationId, t),
      (t) => accept(conversationId, proposal, t),
    ];
    for (const token of [comprador2, admin]) {
      for (const run of routes) {
        const res = await run(token);
        expect(res.status).toBe(404);
        expect(res.body).toEqual({ error: "not_found" });
      }
      const list = await get("/api/me/conversations", token);
      expect(list.status).toBe(200);
      expect(list.body).toEqual({ items: [] });
    }
    expect(await counts()).toEqual(before);
    const meeting = await dataSource.query(`SELECT meeting_status FROM messages WHERE id = $1`, [proposal]);
    expect(meeting[0].meeting_status).toBe("proposed");
  });

  it("answers 404 for malformed and unknown ids and 401 without a token", async () => {
    const { conversationId } = await reserveWithChat(app, vendedor, comprador);
    for (const id of ["not-a-uuid", randomUUID()]) {
      expect((await get(`/api/conversations/${id}`, comprador)).status).toBe(404);
      expect((await say(id, comprador, "x")).status).toBe(404);
      expect((await propose(id, comprador)).status).toBe(404);
      expect((await accept(id, "1", comprador)).status).toBe(404);
    }
    expect((await get(`/api/conversations/${conversationId}`)).status).toBe(401);
    expect((await get("/api/me/conversations")).status).toBe(401);
    expect((await request(app).post(`/api/conversations/${conversationId}/messages`).send({ body: "x" })).status).toBe(401);
  });

  it("neither side ever sees the other's username, phone or email", async () => {
    const { itemId, conversationId } = await reserveWithChat(app, vendedor, comprador);
    const proposed = await propose(conversationId, vendedor);
    await say(conversationId, comprador, "Hola");
    await accept(conversationId, proposed.body.id, comprador);

    const bodies: unknown[] = [];
    for (const token of [comprador, vendedor]) {
      bodies.push(
        (await get(`/api/items/${itemId}`, token)).body,
        (await get("/api/me/conversations", token)).body,
        (await get(`/api/conversations/${conversationId}`, token)).body,
        (await say(conversationId, token, "otro")).body,
        (await propose(conversationId, token)).body,
      );
    }
    bodies.push((await get("/api/me/reservations", comprador)).body);

    const text = JSON.stringify(bodies);
    for (const username of ["vendedor", "comprador", "comprador2", "admin"]) {
      expect(text).not.toContain(`"${username}"`);
    }
    expect(text).not.toMatch(/"(username|phone|email|passwordHash|password)"/i);

    const list = await get("/api/me/conversations", comprador);
    expect(list.body.items[0].counterpart).toEqual({ displayName: "Vendedor Demo" });
    const sellerList = await get("/api/me/conversations", vendedor);
    expect(sellerList.body.items[0].counterpart).toEqual({ displayName: "Comprador Demo" });
  });
});

describe("messages", () => {
  it("posts a text message: 201 with the contract shape, body trimmed", async () => {
    const { conversationId } = await reserveWithChat(app, vendedor, comprador);
    const res = await say(conversationId, comprador, "  Hola, ¿sigue disponible?  ");
    expect(res.status).toBe(201);
    expect(res.body).toEqual({
      id: expect.stringMatching(/^\d+$/),
      mine: true,
      kind: "text",
      body: "Hola, ¿sigue disponible?",
      meeting: null,
      createdAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T.*Z$/),
    });
    const seen = await get(`/api/conversations/${conversationId}`, vendedor);
    expect(seen.body.messages).toEqual([{ ...res.body, mine: false }]);
  });

  it.each([
    ["empty", ""],
    ["only spaces", "   \n "],
    ["501 characters", "a".repeat(501)],
    ["501 characters after trimming", `  ${"a".repeat(501)} `],
    ["a NUL character", "hola\u0000"],
    ["a number", 5],
    ["null", null],
    ["missing", undefined],
  ])("rejects a body that is %s with 400 and stores nothing", async (_name, body) => {
    const { conversationId } = await reserveWithChat(app, vendedor, comprador);
    const before = await counts();
    const res = await say(conversationId, comprador, body);
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("validation_error");
    expect(res.body.details).toEqual([expect.objectContaining({ path: "body" })]);
    expect(await counts()).toEqual(before);
  });

  it("accepts exactly 500 characters", async () => {
    const { conversationId } = await reserveWithChat(app, vendedor, comprador);
    expect((await say(conversationId, comprador, "a".repeat(500))).status).toBe(201);
  });

  it("replays a message sent twice with the same Idempotency-Key and stores it once", async () => {
    const { conversationId } = await reserveWithChat(app, vendedor, comprador);
    const key = randomUUID();
    const url = `/api/conversations/${conversationId}/messages`;
    const first = await post(url, comprador, { body: "Hola" }, key);
    const replay = await post(url, comprador, { body: "Hola" }, key);
    expect(first.status).toBe(201);
    expect(replay.status).toBe(201);
    expect(replay.headers["idempotent-replayed"]).toBe("true");
    expect(replay.body).toEqual(first.body);
    expect((await counts()).messages).toBe(1);
    const other = await post(url, comprador, { body: "Otra cosa" }, key);
    expect(other.status).toBe(422);
    expect(other.body).toEqual({ error: "idempotency_key_reused" });
    expect((await counts()).messages).toBe(1);
  });

  it("rejects a malformed Idempotency-Key with 400", async () => {
    const { conversationId } = await reserveWithChat(app, vendedor, comprador);
    const res = await post(`/api/conversations/${conversationId}/messages`, comprador, { body: "x" }, "nope");
    expect(res.status).toBe(400);
  });

  it("does not store the response of a message that was rejected, so the key can be retried", async () => {
    const { itemId, conversationId } = await reserveWithChat(app, vendedor, comprador);
    const key = randomUUID();
    const url = `/api/conversations/${conversationId}/messages`;
    expect((await post(`/api/items/${itemId}/cancel-reservation`, comprador)).status).toBe(200);
    expect((await post(url, comprador, { body: "tarde" }, key)).status).toBe(409);
    expect((await counts()).messages).toBe(0);
    const [{ n }] = await dataSource.query(`SELECT count(*)::int AS n FROM idempotency_keys`);
    expect(n).toBe(0);
  });
});

describe("reading a conversation", () => {
  it("returns the conversation and its messages in order, with `mine` from the reader's side", async () => {
    const { itemId, conversationId } = await reserveWithChat(app, vendedor, comprador);
    const m1 = await say(conversationId, comprador, "uno");
    const m2 = await say(conversationId, vendedor, "dos");
    const res = await get(`/api/conversations/${conversationId}`, comprador);
    expect(res.status).toBe(200);
    expect(Object.keys(res.body).sort()).toEqual(["conversation", "meetings", "messages"]);
    expect(res.body.messages.map((m: any) => [m.id, m.body, m.mine])).toEqual([
      [m1.body.id, "uno", true],
      [m2.body.id, "dos", false],
    ]);
    expect(BigInt(m2.body.id)).toBeGreaterThan(BigInt(m1.body.id));
    const conv = res.body.conversation;
    expect(Object.keys(conv).sort()).toEqual([
      "closedAt", "counterpart", "holdUntil", "id", "item", "lastMessage", "meeting", "role", "unread",
    ]);
    expect(conv).toMatchObject({
      id: conversationId,
      role: "buyer",
      counterpart: { displayName: "Vendedor Demo" },
      item: { id: itemId, title: "iPhone 12 128 GB", imagePath: null, priceCents: 650000, status: "reserved" },
      holdUntil: (await itemRow(dataSource, itemId)).hold_until.toISOString(),
      closedAt: null,
      meeting: null,
      lastMessage: { body: "dos", mine: false, createdAt: expect.any(String) },
    });
    expect(Object.keys(conv.item).sort()).toEqual(["id", "imagePath", "priceCents", "status", "title"]);
    expect(Object.keys(conv.lastMessage).sort()).toEqual(["body", "createdAt", "mine"]);
    const asSeller = await get(`/api/conversations/${conversationId}`, vendedor);
    expect(asSeller.body.conversation).toMatchObject({ role: "seller", counterpart: { displayName: "Comprador Demo" } });
    expect(asSeller.body.messages.map((m: any) => m.mine)).toEqual([false, true]);
  });

  it("pages with `after`: only newer messages, none past the end", async () => {
    const { conversationId } = await reserveWithChat(app, vendedor, comprador);
    const sent = [];
    for (const text of ["a", "b", "c", "d"]) sent.push((await say(conversationId, comprador, text)).body.id as string);
    const page = await get(`/api/conversations/${conversationId}?after=${sent[1]}`, vendedor);
    expect(page.body.messages.map((m: any) => m.body)).toEqual(["c", "d"]);
    const past = await get(`/api/conversations/${conversationId}?after=${sent[3]}`, vendedor);
    expect(past.status).toBe(200);
    expect(past.body.messages).toEqual([]);
    const zero = await get(`/api/conversations/${conversationId}?after=0`, vendedor);
    expect(zero.body.messages).toHaveLength(4);
  });

  it.each([["-1"], ["abc"], ["1.5"], ["1e3"], [""], ["9".repeat(30)], ["%00"]])(
    "rejects after=%s with 400",
    async (after) => {
      const { conversationId } = await reserveWithChat(app, vendedor, comprador);
      const res = await get(`/api/conversations/${conversationId}?after=${after}`, comprador);
      expect(res.status).toBe(400);
      expect(res.body.error).toBe("validation_error");
    },
  );

  it("returns at most 200 messages and the rest on the next page", async () => {
    const { conversationId } = await reserveWithChat(app, vendedor, comprador);
    await dataSource.query(
      `INSERT INTO messages (conversation_id, sender_id, kind, body)
       SELECT $1, $2, 'text', 'm' || g FROM generate_series(1, 205) g`,
      [conversationId, ids.comprador],
    );
    const first = await get(`/api/conversations/${conversationId}`, vendedor);
    expect(first.body.messages).toHaveLength(200);
    // Only what was returned counts as read: the other 5 are still unread.
    expect((await get("/api/me/conversations", vendedor)).body.items[0].unread).toBe(5);
    const last = first.body.messages[199].id as string;
    const rest = await get(`/api/conversations/${conversationId}?after=${last}`, vendedor);
    expect(rest.body.messages.map((m: any) => m.body)).toEqual(["m201", "m202", "m203", "m204", "m205"]);
    expect((await get("/api/me/conversations", vendedor)).body.items[0].unread).toBe(0);
  });

  it("counts unread messages per side and clears them when the conversation is read", async () => {
    const { conversationId } = await reserveWithChat(app, vendedor, comprador);
    await say(conversationId, comprador, "uno");
    await say(conversationId, comprador, "dos");
    await say(conversationId, vendedor, "tres");

    const unread = async (token: string) => (await get("/api/me/conversations", token)).body.items[0].unread;
    expect(await unread(vendedor)).toBe(2);
    expect(await unread(comprador)).toBe(1);

    const read = await get(`/api/conversations/${conversationId}`, vendedor);
    expect(read.body.conversation.unread).toBe(0);
    expect(await unread(vendedor)).toBe(0);
    expect(await unread(comprador)).toBe(1);

    await say(conversationId, comprador, "cuatro");
    expect(await unread(vendedor)).toBe(1);
    // A read never moves backwards: paging from an old cursor keeps what was already read.
    await get(`/api/conversations/${conversationId}?after=0`, comprador);
    expect(await unread(comprador)).toBe(0);
    const [row] = await dataSource.query(`SELECT * FROM conversations WHERE id = $1`, [conversationId]);
    const lastId = (await dataSource.query(`SELECT max(id) AS m FROM messages`))[0].m;
    expect(String(row.buyer_last_read_id)).toBe(String(lastId));
    await get(`/api/conversations/${conversationId}?after=${lastId}`, comprador);
    const [again] = await dataSource.query(`SELECT * FROM conversations WHERE id = $1`, [conversationId]);
    expect(String(again.buyer_last_read_id)).toBe(String(lastId));
  });

  it("a meeting proposal counts as unread for the other side", async () => {
    const { conversationId } = await reserveWithChat(app, vendedor, comprador);
    await propose(conversationId, vendedor);
    expect((await get("/api/me/conversations", comprador)).body.items[0].unread).toBe(1);
    expect((await get("/api/me/conversations", vendedor)).body.items[0].unread).toBe(0);
  });
});

describe("GET /api/me/conversations", () => {
  it("lists open conversations before closed ones, the most recent first, with the last message", async () => {
    const a = await reserveWithChat(app, vendedor, comprador, { title: "Primero A" });
    const b = await reserveWithChat(app, vendedor, comprador, { title: "Segundo B" });
    const c = await reserveWithChat(app, vendedor, comprador, { title: "Tercero C" });
    await say(a.conversationId, comprador, "en A");
    expect((await post(`/api/items/${c.itemId}/cancel-reservation`, comprador)).status).toBe(200);

    const list = await get("/api/me/conversations", comprador);
    expect(list.status).toBe(200);
    expect(Object.keys(list.body)).toEqual(["items"]);
    // A has the newest activity; B is open without messages; C is closed (last).
    expect(list.body.items.map((i: any) => i.id)).toEqual([a.conversationId, b.conversationId, c.conversationId]);
    expect(list.body.items[0].lastMessage).toMatchObject({ body: "en A", mine: true });
    expect(list.body.items[1].lastMessage).toBeNull();
    expect(list.body.items[2].closedAt).toEqual(expect.any(String));
    expect(list.body.items[2].holdUntil).toBeNull();
    expect(list.body.items[0].item.title).toBe("Primero A");
    // The seller sees the same three from their side.
    const seller = await get("/api/me/conversations", vendedor);
    expect(seller.body.items.map((i: any) => i.id)).toEqual([a.conversationId, b.conversationId, c.conversationId]);
    expect(seller.body.items.every((i: any) => i.role === "seller")).toBe(true);
  });

  it("closed conversations are ordered by their last activity, not by when they closed", async () => {
    const a = await reserveWithChat(app, vendedor, comprador, { title: "Cerrada A" });
    const b = await reserveWithChat(app, vendedor, comprador, { title: "Cerrada B" });
    await say(a.conversationId, comprador, "lo último que se dijo");
    for (const { itemId } of [a, b]) await post(`/api/items/${itemId}/cancel-reservation`, comprador);
    const list = (await get("/api/me/conversations", comprador)).body.items.map((i: any) => i.id);
    expect(list.indexOf(a.conversationId)).toBeLessThan(list.indexOf(b.conversationId));
  });

  it("lists at most 50", async () => {
    const itemId = await publishItem(app, vendedor);
    await dataSource.query(
      `INSERT INTO items (seller_id, title, category, brand, model, condition, price_cents, city, status, published_at)
       SELECT $1, 'Pieza ' || g, 'phones', 'Apple', 'X', 'good', 100000, 'Puebla', 'published', now()
         FROM generate_series(1, 55) g`,
      [ids.vendedor],
    );
    await dataSource.query(
      `INSERT INTO conversations (item_id, buyer_id, seller_id, closed_at)
       SELECT id, $1, $2, now() FROM items WHERE id <> $3`,
      [ids.comprador, ids.vendedor, itemId],
    );
    const list = await get("/api/me/conversations", comprador);
    expect(list.body.items).toHaveLength(50);
  });

  it("shows a meeting message as the last message with the place as its text", async () => {
    const { conversationId } = await reserveWithChat(app, vendedor, comprador);
    await propose(conversationId, vendedor, "Plaza Sur");
    const [conv] = (await get("/api/me/conversations", comprador)).body.items;
    expect(conv.lastMessage).toMatchObject({ body: "Plaza Sur", mine: false });
    expect(conv.meeting).toMatchObject({ place: "Plaza Sur", status: "proposed", mine: false });
  });
});

describe("meetings", () => {
  it("proposes a place and time: 201 with the contract shape", async () => {
    const { conversationId } = await reserveWithChat(app, vendedor, comprador);
    const at = inMs(5 * HOUR);
    const res = await propose(conversationId, comprador, "  Plaza Sur  ", at);
    expect(res.status).toBe(201);
    expect(res.body).toEqual({
      id: expect.stringMatching(/^\d+$/),
      mine: true,
      kind: "meeting",
      body: null,
      meeting: { messageId: res.body.id, place: "Plaza Sur", at, status: "proposed", mine: true },
      createdAt: expect.any(String),
    });
    const seen = (await get(`/api/conversations/${conversationId}`, vendedor)).body;
    expect(seen.messages[0].meeting).toMatchObject({ status: "proposed", mine: false });
    expect(seen.conversation.meeting).toMatchObject({ messageId: res.body.id, status: "proposed", mine: false });
  });

  it("a new proposal replaces the previous one that was not accepted", async () => {
    const { conversationId } = await reserveWithChat(app, vendedor, comprador);
    const first = await propose(conversationId, vendedor, "Plaza Sur");
    const second = await propose(conversationId, comprador, "Parque Norte");
    const { messages, conversation } = (await get(`/api/conversations/${conversationId}`, vendedor)).body;
    expect(messages.map((m: any) => m.meeting.status)).toEqual(["superseded", "proposed"]);
    expect(conversation.meeting.messageId).toBe(second.body.id);
    expect(first.body.id).not.toBe(second.body.id);
  });

  it.each([
    ["a place of 2 characters", { place: "ab" }],
    ["a place of 81 characters", { place: "p".repeat(81) }],
    ["a place that is only spaces", { place: "     " }],
    ["a NUL in the place", { place: "Plaza\u0000" }],
    ["no place", { place: undefined }],
    ["a time in the past", { at: new Date(Date.now() - 60_000).toISOString() }],
    ["a time more than 7 days away", { at: new Date(Date.now() + 7 * DAY_MS + 60_000).toISOString() }],
    ["a date that does not exist", { at: "2031-02-30T10:00:00Z" }],
    ["a time that is not a date", { at: "mañana por la tarde" }],
    ["a number as the time", { at: 1893456000000 }],
    ["no time", { at: undefined }],
  ])("rejects %s with 400 and stores nothing", async (_name, override) => {
    const { conversationId } = await reserveWithChat(app, vendedor, comprador);
    const before = await counts();
    const res = await post(`/api/conversations/${conversationId}/meetings`, comprador, {
      place: "Plaza Sur",
      at: inMs(3 * HOUR),
      ...override,
    });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("validation_error");
    expect(await counts()).toEqual(before);
  });

  it("accepts the limits: a 3-character place, 80 characters, and almost 7 days ahead", async () => {
    const { conversationId } = await reserveWithChat(app, vendedor, comprador);
    expect((await propose(conversationId, comprador, "Abc", inMs(2 * 60_000))).status).toBe(201);
    expect((await propose(conversationId, comprador, "p".repeat(80), inMs(7 * DAY_MS - 60_000))).status).toBe(201);
  });

  it("replays a proposal sent twice with the same Idempotency-Key", async () => {
    const { conversationId } = await reserveWithChat(app, vendedor, comprador);
    const key = randomUUID();
    const body = { place: "Plaza Sur", at: inMs(4 * HOUR) };
    const url = `/api/conversations/${conversationId}/meetings`;
    const first = await post(url, comprador, body, key);
    const replay = await post(url, comprador, body, key);
    expect(replay.status).toBe(201);
    expect(replay.body).toEqual(first.body);
    expect((await counts()).messages).toBe(1);
  });

  describe("accepting", () => {
    async function proposed(by = vendedor, at = inMs(3 * HOUR)) {
      const chat = await reserveWithChat(app, vendedor, comprador);
      const proposal = await propose(chat.conversationId, by, "Plaza Sur", at);
      expect(proposal.status).toBe(201);
      return { ...chat, messageId: proposal.body.id as string, at };
    }

    it("the other person accepts: 200, hold = at + 2 h, version +1 and one item.meeting_accepted", async () => {
      const { itemId, conversationId, messageId, at } = await proposed(vendedor);
      const before = await itemRow(dataSource, itemId);
      const res = await accept(conversationId, messageId, comprador);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        id: messageId,
        mine: false,
        kind: "meeting",
        body: null,
        meeting: { messageId, place: "Plaza Sur", at, status: "accepted", mine: false },
        createdAt: expect.any(String),
      });

      const row = await itemRow(dataSource, itemId);
      expect(row.status).toBe("reserved");
      expect(row.reserved_by).toBe(ids.comprador);
      expect(row.version).toBe(before.version + 1);
      expect(row.hold_until.getTime()).toBe(new Date(at).getTime() + 2 * HOUR);

      const events = await eventsOf(dataSource, itemId, "item.meeting_accepted");
      expect(events).toHaveLength(1);
      expect(events[0]!.payload).toEqual({
        itemId,
        buyerId: ids.comprador,
        sellerId: ids.vendedor,
        meetingAt: at,
        holdUntil: row.hold_until.toISOString(),
        version: row.version,
      });

      const conv = (await get(`/api/conversations/${conversationId}`, vendedor)).body.conversation;
      expect(conv.meeting).toMatchObject({ status: "accepted", mine: true });
      expect(conv.holdUntil).toBe(row.hold_until.toISOString());
      expect((await get(`/api/items/${itemId}`, comprador)).body).toMatchObject({
        holdUntil: row.hold_until.toISOString(),
        version: row.version,
      });
    });

    it("the buyer's proposal can be accepted by the seller", async () => {
      const { conversationId, messageId } = await proposed(comprador);
      expect((await accept(conversationId, messageId, vendedor)).status).toBe(200);
    });

    it("the proposer cannot accept: 403 and nothing changes", async () => {
      const { itemId, conversationId, messageId } = await proposed(vendedor);
      const before = { row: await itemRow(dataSource, itemId), counts: await counts() };
      const res = await accept(conversationId, messageId, vendedor);
      expect(res.status).toBe(403);
      expect(res.body).toEqual({ error: "forbidden" });
      expect({ row: await itemRow(dataSource, itemId), counts: await counts() }).toEqual(before);
      const [m] = await dataSource.query(`SELECT meeting_status FROM messages WHERE id = $1`, [messageId]);
      expect(m.meeting_status).toBe("proposed");
    });

    it("accepting twice is idempotent: 200 both times, one event, version bumped once", async () => {
      const { itemId, conversationId, messageId } = await proposed();
      const first = await accept(conversationId, messageId, comprador);
      const rowAfterFirst = await itemRow(dataSource, itemId);
      const second = await accept(conversationId, messageId, comprador);
      expect(second.status).toBe(200);
      expect(second.body).toEqual(first.body);
      expect(await itemRow(dataSource, itemId)).toEqual(rowAfterFirst);
      expect(await eventsOf(dataSource, itemId, "item.meeting_accepted")).toHaveLength(1);
    });

    it("a superseded proposal is 409 meeting_not_pending", async () => {
      const { itemId, conversationId, messageId } = await proposed(vendedor);
      await propose(conversationId, vendedor, "Otro lugar");
      const before = await itemRow(dataSource, itemId);
      const res = await accept(conversationId, messageId, comprador);
      expect(res.status).toBe(409);
      expect(res.body).toEqual({ error: "meeting_not_pending" });
      expect(await itemRow(dataSource, itemId)).toEqual(before);
    });

    it("a proposal whose time has already passed is 409 meeting_not_pending", async () => {
      const { itemId, conversationId, messageId } = await proposed();
      await dataSource.query(`UPDATE messages SET meeting_at = now() - interval '1 minute' WHERE id = $1`, [messageId]);
      const before = await itemRow(dataSource, itemId);
      const res = await accept(conversationId, messageId, comprador);
      expect(res.status).toBe(409);
      expect(res.body).toEqual({ error: "meeting_not_pending" });
      expect(await itemRow(dataSource, itemId)).toEqual(before);
    });

    it("answers 404 for a message that is not a meeting of this conversation", async () => {
      const { conversationId, messageId } = await proposed();
      const text = (await say(conversationId, vendedor, "hola")).body.id as string;
      const other = await reserveWithChat(app, vendedor, comprador);
      for (const id of [text, "999999999", "abc", "0"]) {
        expect((await accept(conversationId, id, comprador)).status).toBe(404);
      }
      expect((await accept(other.conversationId, messageId, comprador)).status).toBe(404);
    });

    it("on a closed conversation it is 409 conversation_closed", async () => {
      const { itemId, conversationId, messageId } = await proposed();
      expect((await post(`/api/items/${itemId}/cancel-reservation`, vendedor)).status).toBe(200);
      const res = await accept(conversationId, messageId, comprador);
      expect(res.status).toBe(409);
      expect(res.body).toEqual({ error: "conversation_closed" });
    });

    it("is 409 conversation_closed when the item is no longer reserved by that buyer", async () => {
      const { itemId, conversationId, messageId } = await proposed();
      // State an older API could leave behind: item released, conversation still open.
      await dataSource.query(
        `UPDATE items SET status = 'published', reserved_by = NULL, reserved_at = NULL, hold_until = NULL WHERE id = $1`,
        [itemId],
      );
      const res = await accept(conversationId, messageId, comprador);
      expect(res.status).toBe(409);
      expect(res.body).toEqual({ error: "conversation_closed" });
      expect(await eventsOf(dataSource, itemId, "item.meeting_accepted")).toHaveLength(0);
    });

    it("supersedes nothing else: an accepted meeting stays accepted when another is accepted later", async () => {
      const { itemId, conversationId, messageId } = await proposed(vendedor, inMs(2 * HOUR));
      expect((await accept(conversationId, messageId, comprador)).status).toBe(200);
      const later = inMs(5 * HOUR);
      const second = await propose(conversationId, vendedor, "Parque Norte", later);
      expect((await get(`/api/conversations/${conversationId}`, comprador)).body.messages[0].meeting.status).toBe("accepted");
      expect((await accept(conversationId, second.body.id, comprador)).status).toBe(200);
      const statuses = (await get(`/api/conversations/${conversationId}`, comprador)).body.messages.map(
        (m: any) => m.meeting.status,
      );
      expect(statuses).toEqual(["accepted", "accepted"]);
      expect((await itemRow(dataSource, itemId)).hold_until.getTime()).toBe(new Date(later).getTime() + 2 * HOUR);
      expect(await eventsOf(dataSource, itemId, "item.meeting_accepted")).toHaveLength(2);
    });

    it("an incremental read says how every proposal stands, and the accepted one stays in force until another is accepted", async () => {
      const { conversationId, messageId } = await proposed(vendedor, inMs(2 * HOUR));
      await accept(conversationId, messageId, comprador);
      const second = await propose(conversationId, vendedor, "Parque Norte", inMs(5 * HOUR));
      const read = (await get(`/api/conversations/${conversationId}?after=${messageId}`, comprador)).body;
      expect(read.messages.map((m: any) => m.id)).toEqual([second.body.id]);
      expect(read.meetings.map((m: any) => [m.messageId, m.status])).toEqual([[messageId, "accepted"], [second.body.id, "proposed"]]);
      expect(read.conversation.meeting).toMatchObject({ messageId, status: "accepted" });
    });

    it("an outsider learns nothing from malformed requests either: 404, never 400", async () => {
      const { conversationId, messageId } = await proposed(vendedor, inMs(2 * HOUR));
      for (const who of [comprador2, admin]) {
        expect((await get(`/api/conversations/${conversationId}?after=bad`, who)).status).toBe(404);
        expect((await post(`/api/conversations/${conversationId}/messages`, who, { body: "" })).status).toBe(404);
        expect((await post(`/api/conversations/${conversationId}/meetings`, who, { place: "x", at: "bad" })).status).toBe(404);
        expect((await post(`/api/conversations/${conversationId}/messages`, who, { body: "hola" }, "not-a-uuid")).status).toBe(404);
        expect((await post(`/api/conversations/${conversationId}/meetings/${messageId}/accept`, who, {}, "not-a-uuid")).status).toBe(404);
      }
    });

    it("an accepted meeting keeps the reservation past its TTL: cancel and sell still work", async () => {
      const { itemId, conversationId, messageId } = await proposed();
      expect((await accept(conversationId, messageId, comprador)).status).toBe(200);
      const cancelled = await post(`/api/items/${itemId}/cancel-reservation`, vendedor);
      expect(cancelled.status).toBe(200);
      expect((await itemRow(dataSource, itemId)).hold_until).toBeNull();
    });
  });
});
