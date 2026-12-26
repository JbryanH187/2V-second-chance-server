import type { ConfirmChannel } from "amqplib";
import { In, type DataSource } from "typeorm";
import { OutboxEventEntity } from "../db/entities.ts";

/** One outbox row as it travels on the bus. */
export interface OutboxMessage {
  /** Outbox id (bigserial, as text). Also the AMQP messageId: consumers can dedupe on it. */
  id: string;
  type: string;
  aggregateId: string;
  occurredAt: string;
  payload: unknown;
}

/** Publishes one event and resolves only once the broker has confirmed it. */
export interface EventPublisher {
  publish(event: OutboxMessage): Promise<void>;
}

/**
 * Relays one batch: claims up to `limit` unpublished rows, publishes them, waits for the
 * confirms and only then marks them published, all in a single transaction.
 *
 * - FOR UPDATE SKIP LOCKED: concurrent relays claim disjoint rows, so running several is safe.
 * - If any publish or confirm fails the transaction rolls back and every row stays unpublished.
 *   Some of them may already be on the broker: that is the at-least-once contract, and the
 *   consumers are idempotent. A crash between the confirms and the COMMIT does the same.
 * - Ordering is by id within a batch. Across relays, or across transactions that commit out of
 *   id order, it is not guaranteed; no consumer here depends on it.
 *
 * Returns the number of rows published.
 */
export async function relayBatch(
  dataSource: DataSource,
  publisher: EventPublisher,
  limit = 100,
): Promise<number> {
  const q = dataSource.createQueryRunner();
  await q.connect();
  try {
    await q.startTransaction();
    const m = q.manager;
    // setLock + skip_locked renders FOR UPDATE SKIP LOCKED. The sort is on the bigint column
    // itself (numeric: 9 before 10), and the driver hands the bigint back as a string, which is
    // what the envelope and the AMQP messageId carry.
    const batch = await m
      .createQueryBuilder(OutboxEventEntity, "o")
      .setLock("pessimistic_write")
      .setOnLocked("skip_locked")
      .where("o.publishedAt IS NULL")
      .orderBy("o.id", "ASC")
      .limit(limit)
      .getMany();
    if (batch.length === 0) {
      await q.rollbackTransaction();
      return 0;
    }

    // publish() is called for every row, in id order, before any confirm is awaited, so the
    // channel sends them in order and the batch costs one round trip instead of N.
    const settled = await Promise.allSettled(
      batch.map((row) =>
        publisher.publish({
          id: row.id,
          type: row.eventType,
          aggregateId: row.aggregateId,
          occurredAt: row.occurredAt.toISOString(),
          payload: row.payload,
        }),
      ),
    );
    const failed = settled.find((r): r is PromiseRejectedResult => r.status === "rejected");
    if (failed) throw failed.reason;

    await m.update(OutboxEventEntity, { id: In(batch.map((row) => row.id)) }, { publishedAt: () => "now()" });
    await q.commitTransaction();
    return batch.length;
  } catch (err) {
    if (q.isTransactionActive) await q.rollbackTransaction().catch(() => undefined);
    throw err;
  } finally {
    await q.release();
  }
}

export interface RelayLoopOptions {
  batchSize: number;
  pollMs: number;
  signal: AbortSignal;
  /** Called with every batch/DB/broker error; the loop then backs off and keeps going. */
  onError?: (err: unknown) => void;
  /** Longest wait after consecutive errors. */
  maxBackoffMs?: number;
}

/** Sleeps `ms`, or less if the signal aborts. Never rejects. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });
}

/**
 * Polls the outbox until the signal aborts: immediately again after a full batch, after
 * `pollMs` when idle, and with exponential backoff after errors (broker down, DB blip).
 */
export async function runRelayLoop(
  dataSource: DataSource,
  publisher: EventPublisher,
  options: RelayLoopOptions,
): Promise<void> {
  const { batchSize, pollMs, signal, onError, maxBackoffMs = 30_000 } = options;
  let failures = 0;
  while (!signal.aborted) {
    try {
      const published = await relayBatch(dataSource, publisher, batchSize);
      failures = 0;
      if (published >= batchSize) continue;
      await sleep(pollMs, signal);
    } catch (err) {
      failures++;
      onError?.(err);
      await sleep(Math.min(pollMs * 2 ** failures, maxBackoffMs), signal);
    }
  }
}

/** Publisher on a RabbitMQ confirm channel: resolves on the broker's ack, rejects on nack/close. */
export function createAmqpPublisher(
  channel: ConfirmChannel,
  exchange: string,
  confirmTimeoutMs = 10_000,
): EventPublisher {
  return {
    publish(event) {
      return new Promise<void>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error(`no broker confirm for outbox event ${event.id} in ${confirmTimeoutMs} ms`)),
          confirmTimeoutMs,
        );
        const body = Buffer.from(JSON.stringify(event));
        try {
          channel.publish(
            exchange,
            event.type,
            body,
            {
              persistent: true,
              messageId: event.id,
              contentType: "application/json",
              type: event.type,
              timestamp: Math.floor(Date.parse(event.occurredAt) / 1000),
            },
            (err) => {
              clearTimeout(timer);
              if (err) reject(err instanceof Error ? err : new Error(String(err)));
              else resolve();
            },
          );
        } catch (err) {
          clearTimeout(timer);
          reject(err);
        }
      });
    },
  };
}
