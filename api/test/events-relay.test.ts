import { randomUUID } from "node:crypto";
import { DataSource } from "typeorm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { config } from "../src/config.ts";
import { createDataSource } from "../src/db/data-source.ts";
import { relayBatch, runRelayLoop, sleep, type EventPublisher, type OutboxMessage } from "../src/events/relay.ts";

let dataSource: DataSource;

/** Records what it was asked to publish; can be told to fail, and to be slow. */
class FakePublisher implements EventPublisher {
  published: OutboxMessage[] = [];
  failOnCall: number | null = null;
  delayMs = 0;
  private calls = 0;

  async publish(event: OutboxMessage): Promise<void> {
    const call = ++this.calls;
    if (this.delayMs) await sleep(this.delayMs);
    if (this.failOnCall === call) throw new Error("broker nack");
    this.published.push(event);
  }
}

async function insertEvents(n: number, type = "item.created"): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < n; i++) {
    const [row] = await dataSource.query(
      `INSERT INTO outbox_events (aggregate_type, aggregate_id, event_type, payload)
       VALUES ('item', $1, $2, $3::jsonb) RETURNING id::text AS id`,
      [randomUUID(), type, JSON.stringify({ n: i })],
    );
    ids.push(row.id);
  }
  return ids;
}

const unpublishedIds = async (): Promise<string[]> =>
  (await dataSource.query(`SELECT id::text AS id FROM outbox_events WHERE published_at IS NULL ORDER BY outbox_events.id`)).map(
    (r: { id: string }) => r.id,
  );

beforeAll(async () => {
  dataSource = createDataSource(config.testDatabaseUrl);
  await dataSource.initialize();
});

beforeEach(async () => {
  await dataSource.query("TRUNCATE outbox_events, idempotency_keys, items, users CASCADE");
});

afterAll(async () => {
  await dataSource.destroy();
});

describe("relayBatch", () => {
  it("publishes unpublished rows in id order with the documented envelope and marks them", async () => {
    const ids = await insertEvents(3, "item.reserved");
    const [raw] = await dataSource.query(
      `SELECT aggregate_id, payload, occurred_at FROM outbox_events WHERE id = $1`,
      [ids[0]],
    );
    const publisher = new FakePublisher();

    expect(await relayBatch(dataSource, publisher)).toBe(3);

    expect(publisher.published.map((e) => e.id)).toEqual(ids);
    expect(publisher.published[0]).toEqual({
      id: ids[0],
      type: "item.reserved",
      aggregateId: raw.aggregate_id,
      occurredAt: (raw.occurred_at as Date).toISOString(),
      payload: raw.payload,
    });
    expect(await unpublishedIds()).toEqual([]);
    const [{ n }] = await dataSource.query(
      `SELECT count(*)::int AS n FROM outbox_events WHERE published_at IS NOT NULL`,
    );
    expect(n).toBe(3);
  });

  it("returns 0 and publishes nothing when the outbox is drained, and never republishes", async () => {
    await insertEvents(2);
    const publisher = new FakePublisher();
    expect(await relayBatch(dataSource, publisher)).toBe(2);
    expect(await relayBatch(dataSource, publisher)).toBe(0);
    expect(publisher.published).toHaveLength(2);
  });

  it("claims at most `limit` rows, oldest first, and leaves the rest for the next batch", async () => {
    const ids = await insertEvents(5);
    const publisher = new FakePublisher();
    expect(await relayBatch(dataSource, publisher, 2)).toBe(2);
    expect(publisher.published.map((e) => e.id)).toEqual(ids.slice(0, 2));
    expect(await unpublishedIds()).toEqual(ids.slice(2));
  });

  it("leaves every row unpublished when a confirm fails (at-least-once) and delivers them next time", async () => {
    const ids = await insertEvents(4);
    const failing = new FakePublisher();
    failing.failOnCall = 3;

    await expect(relayBatch(dataSource, failing)).rejects.toThrow("broker nack");
    expect(await unpublishedIds()).toEqual(ids);
    const [{ n }] = await dataSource.query(
      `SELECT count(*)::int AS n FROM outbox_events WHERE published_at IS NOT NULL`,
    );
    expect(n).toBe(0);

    const healthy = new FakePublisher();
    expect(await relayBatch(dataSource, healthy)).toBe(4);
    expect(healthy.published.map((e) => e.id)).toEqual(ids);
    expect(await unpublishedIds()).toEqual([]);
  });

  it("never publishes the same row twice when two relays run concurrently (SKIP LOCKED)", async () => {
    const total = 60;
    const ids = await insertEvents(total);
    const second = createDataSource(config.testDatabaseUrl);
    await second.initialize();
    const a = new FakePublisher();
    const b = new FakePublisher();
    a.delayMs = b.delayMs = 40; // keeps both transactions open long enough to overlap

    async function drain(ds: DataSource, publisher: FakePublisher): Promise<void> {
      while ((await relayBatch(ds, publisher, 10)) > 0) {
        /* keep going until nothing is left to claim */
      }
    }
    try {
      await Promise.all([drain(dataSource, a), drain(second, b)]);
    } finally {
      await second.destroy();
    }

    const all = [...a.published, ...b.published].map((e) => e.id);
    expect(all).toHaveLength(total);
    expect(new Set(all).size).toBe(total);
    expect([...all].sort((x, y) => Number(x) - Number(y))).toEqual(ids);
    for (const p of [a, b]) {
      const own = p.published.map((e) => Number(e.id));
      expect(own).toEqual([...own].sort((x, y) => x - y)); // each relay saw its rows in id order
    }
    // Both really took part: otherwise this would not prove anything about SKIP LOCKED.
    expect(a.published.length).toBeGreaterThan(0);
    expect(b.published.length).toBeGreaterThan(0);
    expect(await unpublishedIds()).toEqual([]);
  });
});

describe("relayBatch concurrency", () => {
  it("a second relay claims the OTHER rows while the first still holds its batch (not blocked)", async () => {
    const ids = await insertEvents(4);
    const second = createDataSource(config.testDatabaseUrl);
    await second.initialize();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let claimed!: () => void;
    const firstHasBatch = new Promise<void>((resolve) => (claimed = resolve));
    const slow: EventPublisher = {
      async publish() {
        claimed();
        await gate; // the first relay keeps its transaction (and row locks) open
      },
    };
    const fast = new FakePublisher();
    try {
      const first = relayBatch(dataSource, slow, 2);
      await firstHasBatch;
      // Without SKIP LOCKED this would wait for the first relay and hit the timeout.
      const secondResult = await Promise.race([
        relayBatch(second, fast, 2),
        sleep(3000).then(() => "blocked" as const),
      ]);
      expect(secondResult).toBe(2);
      expect(fast.published.map((e) => e.id)).toEqual(ids.slice(2));
      release();
      expect(await first).toBe(2);
    } finally {
      release();
      await second.destroy();
    }
    expect(await unpublishedIds()).toEqual([]);
  });
});

describe("runRelayLoop", () => {
  it("keeps going after a failing batch (backoff) and stops on abort", async () => {
    const ids = await insertEvents(3);
    const publisher = new FakePublisher();
    publisher.failOnCall = 1;
    const errors: unknown[] = [];
    const abort = new AbortController();

    const loop = runRelayLoop(dataSource, publisher, {
      batchSize: 100,
      pollMs: 10,
      signal: abort.signal,
      onError: (err) => errors.push(err),
    });
    const deadline = Date.now() + 5000;
    while ((await unpublishedIds()).length > 0 && Date.now() < deadline) await sleep(20);
    abort.abort();
    await loop;

    expect(errors).toHaveLength(1);
    expect(await unpublishedIds()).toEqual([]);
    // The failed batch had already sent 2 of the 3 before the nack (duplicates by design),
    // then the whole batch was retried: every id arrives, in order, at least once.
    expect(publisher.published.map((e) => e.id)).toEqual([ids[1], ids[2], ...ids]);
  });

  it("picks up rows inserted while idle", async () => {
    const publisher = new FakePublisher();
    const abort = new AbortController();
    const loop = runRelayLoop(dataSource, publisher, { batchSize: 100, pollMs: 10, signal: abort.signal });
    await sleep(50);
    const ids = await insertEvents(1);
    const deadline = Date.now() + 5000;
    while (publisher.published.length < 1 && Date.now() < deadline) await sleep(20);
    abort.abort();
    await loop;
    expect(publisher.published.map((e) => e.id)).toEqual(ids);
  });
});
