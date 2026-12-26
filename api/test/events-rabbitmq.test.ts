import amqp, { type ChannelModel } from "amqplib";
import { randomBytes } from "node:crypto";
import type { Express } from "express";
import request from "supertest";
import type { DataSource } from "typeorm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.ts";
import { loadEventsConfig, type EventsConfig } from "../src/events/config.ts";
import { sleep } from "../src/events/relay.ts";
import { assertTopology, topologyNames } from "../src/events/topology.ts";
import { runEventsWorker } from "../src/events/worker.ts";
import { bearer, bootstrap, tokenFor, validItem } from "./helpers/items.ts";

// End-to-end against a REAL RabbitMQ. Skipped unless a broker answers at RABBITMQ_URL
// (default amqp://guest:guest@localhost:5672): start one with
// `docker compose --profile events up -d rabbitmq`.
const base = loadEventsConfig();

async function brokerReachable(url: string): Promise<boolean> {
  try {
    const connection = await amqp.connect(url);
    await connection.close();
    return true;
  } catch {
    return false;
  }
}

const reachable = await brokerReachable(base.rabbitmqUrl);
if (!reachable) {
  console.warn(`[events-rabbitmq] SKIPPED: no RabbitMQ reachable at ${base.rabbitmqUrl}`);
}
const describeIfBroker = describe.skipIf(!reachable);
const TTL_MS = 1500;

describeIfBroker(`events pipeline against RabbitMQ (${reachable ? "broker up" : "SKIPPED: RabbitMQ not reachable"})`, () => {
  let dataSource: DataSource;
  let app: Express;
  let vendedor: string;
  let comprador: string;
  let config: EventsConfig;
  let names: ReturnType<typeof topologyNames>;
  let admin: ChannelModel;
  let abort: AbortController;
  let worker: Promise<void>;

  const row = async (id: string) => (await dataSource.query(`SELECT * FROM items WHERE id = $1`, [id]))[0];
  const eventTypes = async (id: string): Promise<string[]> =>
    (await dataSource.query(`SELECT event_type FROM outbox_events WHERE aggregate_id = $1 ORDER BY id`, [id])).map(
      (r: { event_type: string }) => r.event_type,
    );

  async function waitFor(check: () => Promise<boolean>, timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await check()) return true;
      await sleep(100);
    }
    return check();
  }

  async function reservedItem(): Promise<string> {
    const created = await request(app).post("/api/items").set(bearer(vendedor)).send(validItem({ status: "published" }));
    expect(created.status).toBe(201);
    const id = created.body.id as string;
    expect((await request(app).post(`/api/items/${id}/reserve`).set(bearer(comprador))).status).toBe(200);
    return id;
  }

  async function startWorker(): Promise<void> {
    abort = new AbortController();
    let ready!: () => void;
    const up = new Promise<void>((resolve) => (ready = resolve));
    worker = runEventsWorker(dataSource, config, abort.signal, () => undefined, ready);
    await up;
  }

  beforeAll(async () => {
    ({ dataSource, app } = await bootstrap());
    // The hold is set by the API from the same TTL the worker's delay queue is declared with.
    app = createApp(dataSource, { reservationTtlMs: TTL_MS });
    [vendedor, comprador] = await Promise.all([tokenFor(app, "vendedor"), tokenFor(app, "comprador")]);
    admin = await amqp.connect(base.rabbitmqUrl);
  });

  beforeEach(async () => {
    await dataSource.query("TRUNCATE outbox_events, idempotency_keys, items CASCADE");
    // A fresh namespace per test: queues and exchanges never leak between tests, nor touch a
    // developer's real relevo.* topology on the same broker.
    config = {
      ...base,
      namespace: `test-${randomBytes(4).toString("hex")}.`,
      reservationTtlMs: TTL_MS,
      relayPollMs: 50,
      retryBaseMs: 50,
    };
    names = topologyNames(config.reservationTtlMs, config.namespace);
  });

  afterEach(async () => {
    abort?.abort();
    await worker?.catch(() => undefined);
    const ch = await admin.createChannel();
    for (const q of [names.delayQueue, names.expireQueue, names.deadLetterQueue]) await ch.deleteQueue(q).catch(() => undefined);
    ch.on("error", () => undefined);
    const ch2 = await admin.createChannel();
    for (const x of [names.eventsExchange, names.expiryExchange]) await ch2.deleteExchange(x).catch(() => undefined);
    await ch2.close().catch(() => undefined);
  });

  afterAll(async () => {
    await admin?.close().catch(() => undefined);
    await dataSource?.destroy();
  });

  it("expires a reservation after the TTL: item back to published and item.reservation_expired in the outbox", async () => {
    await startWorker();
    const startedAt = Date.now();
    const id = await reservedItem();
    expect((await row(id)).status).toBe("reserved");

    const released = await waitFor(async () => (await row(id)).status === "published", 5000);
    const elapsed = Date.now() - startedAt;
    expect(released).toBe(true);
    expect(elapsed).toBeGreaterThanOrEqual(TTL_MS - 200); // not before the TTL
    expect(await row(id)).toMatchObject({ status: "published", reserved_by: null, reserved_at: null, version: 3 });

    const types = await eventTypes(id);
    expect(types.filter((t) => t === "item.reservation_expired")).toHaveLength(1);
    expect(types).toEqual(["item.created", "item.published", "item.reserved", "item.reservation_expired"]);

    // The relay published item.reserved (and marked it) before the expiry could happen.
    const [reserved] = await dataSource.query(
      `SELECT published_at FROM outbox_events WHERE aggregate_id = $1 AND event_type = 'item.reserved'`,
      [id],
    );
    expect(reserved.published_at).toBeInstanceOf(Date);
  });

  it("does NOT re-publish an item whose reservation was cancelled before the TTL", async () => {
    await startWorker();
    const id = await reservedItem();
    expect((await request(app).post(`/api/items/${id}/cancel-reservation`).set(bearer(comprador))).status).toBe(200);
    const afterCancel = await row(id);
    expect(afterCancel).toMatchObject({ status: "published", version: 3 });

    // Wait until the delayed message has fired and been consumed (both queues empty).
    const ch = await admin.createChannel();
    await sleep(TTL_MS + 500);
    const drained = await waitFor(async () => {
      const delay = await ch.checkQueue(names.delayQueue);
      const expire = await ch.checkQueue(names.expireQueue).catch(() => ({ messageCount: -1 }));
      return delay.messageCount === 0 && expire.messageCount === 0;
    }, 5000);
    await ch.close();
    expect(drained).toBe(true);

    expect(await row(id)).toEqual(afterCancel);
    expect(await eventTypes(id)).not.toContain("item.reservation_expired");
  });

  it("sends a malformed message on reservations.expire to the DLQ instead of looping", async () => {
    await startWorker();
    const ch = await admin.createChannel();
    ch.publish(names.expiryExchange, names.expireRoutingKey, Buffer.from("{not json"), { persistent: true });
    const dead = await waitFor(async () => (await ch.checkQueue(names.deadLetterQueue)).messageCount === 1, 5000);
    const expire = await ch.checkQueue(names.expireQueue);
    await ch.close();
    expect(dead).toBe(true);
    expect(expire.messageCount).toBe(0);
  });

  it("declares the topology idempotently (asserting twice is harmless)", async () => {
    const ch = await admin.createChannel();
    await assertTopology(ch, names, config.reservationTtlMs);
    await assertTopology(ch, names, config.reservationTtlMs);
    expect((await ch.checkQueue(names.delayQueue)).consumerCount).toBe(0);
    await ch.close();
  });
});
