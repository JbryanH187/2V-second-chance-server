import type { ConfirmChannel, ConsumeMessage } from "amqplib";
import { In, type DataSource } from "typeorm";
import { closeConversations } from "../conversations/lifecycle.ts";
import { ItemEntity } from "../db/entities.ts";
import { isUuid } from "../http/idempotency.ts";
import { bumpVersion, dbNow, insertOutbox, rawToItem } from "../items/repository.ts";
import { sleep } from "./relay.ts";
import type { TopologyNames } from "./topology.ts";

/** Payload of `item.reserved` (see reserveItem). Only these fields drive the expiry. */
export interface ReservedPayload {
  itemId: string;
  buyerId: string;
  reservedAt: string;
}

export type ExpiryResult = "expired" | "skipped";

/** The message can never succeed (bad JSON, wrong shape): it goes to the DLQ without retries. */
export class PoisonMessageError extends Error {}

/** Skew allowed between the broker clock and the database clock when judging hold_until. */
export const EXPIRY_TOLERANCE_MS = 1000;

/**
 * Releases one reservation if, and only if, it is still the one the event describes and its
 * hold has run out.
 *
 * The UPDATE matches the buyer and the exact reservation instant, so a reservation that was
 * cancelled, sold, or cancelled and taken again (by anyone, the same buyer included, whose new
 * reserved_at differs) is left untouched: 0 rows, no event. The WHERE is evaluated against the
 * committed row after waiting for any concurrent cancel/sell/reserve, which makes the handler
 * safe against races and against redelivery (the second application finds 0 rows).
 *
 * reserved_at is timestamptz with microseconds while the event carries milliseconds (a JS Date
 * ISO string), so it is matched within +-1 ms instead of by equality. Two reservations of the
 * same item are separated by a cancel and a new reserve, far more than 1 ms apart.
 *
 * The hold decides when: `hold_until <= now()` on the database clock, plus
 * `EXPIRY_TOLERANCE_MS` for the skew with the broker. A reservation whose meeting was accepted
 * has its hold moved to the meeting + 2 h, so the 15-minute message finds it not due and skips
 * it; a message left in a stale delay queue (another TTL) cannot expire anything early either.
 * The conversation closes in the same transaction.
 */
export async function expireReservation(
  dataSource: DataSource,
  payload: ReservedPayload,
): Promise<ExpiryResult> {
  const q = dataSource.createQueryRunner();
  await q.connect();
  try {
    await q.startTransaction();
    const m = q.manager;
    // Millisecond window and interval arithmetic on timestamptz against the database now()
    // have no QueryBuilder operator, so those two predicates are raw fragments inside the
    // builder; the statement stays ONE guarded UPDATE.
    const result = await m
      .createQueryBuilder()
      .update(ItemEntity)
      .set({
        status: "published",
        reservedBy: null,
        reservedAt: null,
        holdUntil: null,
        version: bumpVersion,
        updatedAt: dbNow,
      })
      .where({ id: payload.itemId, status: "reserved", reservedBy: payload.buyerId })
      .andWhere("reserved_at BETWEEN :at::timestamptz - interval '1 millisecond' AND :at::timestamptz + interval '1 millisecond'", {
        at: payload.reservedAt,
      })
      .andWhere("hold_until <= now() + :toleranceMs::int * interval '1 millisecond'", { toleranceMs: EXPIRY_TOLERANCE_MS })
      .returning(["version", "updatedAt"])
      .execute();
    const updated = result.raw[0] ? rawToItem(m, result.raw[0]) : undefined;
    if (!updated) {
      await q.rollbackTransaction();
      return "skipped";
    }
    await closeConversations(m, [payload.itemId]);
    await insertOutbox(m, "item.reservation_expired", payload.itemId, {
      itemId: payload.itemId,
      buyerId: payload.buyerId,
      expiredAt: updated.updatedAt.toISOString(),
      version: updated.version,
    });
    await q.commitTransaction();
    return "expired";
  } catch (err) {
    if (q.isTransactionActive) await q.rollbackTransaction().catch(() => undefined);
    throw err;
  } finally {
    await q.release();
  }
}

export const SWEEP_BATCH = 20;

/**
 * Releases every reservation whose hold has run out, in small batches. Each batch is its own
 * transaction: it locks the due rows with FOR UPDATE SKIP LOCKED (a row an accept, a cancel or
 * another sweep holds is left to them), releases them, writes the same
 * `item.reservation_expired` event as the worker and closes their conversations. Item rows are
 * locked before conversations, like every other writer. Reservations without a conversation
 * (seeded) are released all the same. Returns how many were released.
 */
export async function sweepDueReservations(dataSource: DataSource, batchSize = SWEEP_BATCH): Promise<number> {
  let released = 0;
  for (;;) {
    const count = await sweepBatch(dataSource, batchSize);
    released += count;
    if (count < batchSize) return released;
  }
}

async function sweepBatch(dataSource: DataSource, batchSize: number): Promise<number> {
  const q = dataSource.createQueryRunner();
  await q.connect();
  try {
    await q.startTransaction();
    const m = q.manager;
    const due = await m
      .createQueryBuilder(ItemEntity, "i")
      .setLock("pessimistic_write")
      .setOnLocked("skip_locked")
      .where("i.status = 'reserved' AND i.holdUntil <= now()")
      .orderBy("i.holdUntil", "ASC")
      .addOrderBy("i.id", "ASC")
      .limit(batchSize)
      .getMany();
    if (due.length === 0) {
      await q.rollbackTransaction();
      return 0;
    }
    const ids = due.map((i) => i.id);
    const result = await m
      .createQueryBuilder()
      .update(ItemEntity)
      .set({ status: "published", reservedBy: null, reservedAt: null, holdUntil: null, version: bumpVersion, updatedAt: dbNow })
      .where({ id: In(ids) })
      .returning(["id", "version", "updatedAt"])
      .execute();
    const updated = new Map(
      (result.raw as Array<Record<string, unknown>>).map((raw) => {
        const row = rawToItem(m, raw);
        return [row.id, row] as const;
      }),
    );
    await closeConversations(m, ids);
    for (const item of due) {
      const row = updated.get(item.id)!;
      await insertOutbox(m, "item.reservation_expired", item.id, {
        itemId: item.id,
        buyerId: item.reservedBy,
        expiredAt: row.updatedAt.toISOString(),
        version: row.version,
      });
    }
    await q.commitTransaction();
    return due.length;
  } catch (err) {
    if (q.isTransactionActive) await q.rollbackTransaction().catch(() => undefined);
    throw err;
  } finally {
    await q.release();
  }
}

export interface SweepLoopOptions {
  intervalMs: number;
  signal: AbortSignal;
  log?: (message: string) => void;
}

/**
 * Runs `sweep` now and then every `intervalMs` until the signal aborts. A failed sweep is
 * logged and the loop goes on: one database blip must not stop reservations from expiring.
 * Resolves when the loop has stopped (an abort also ends the wait at once).
 */
export async function runSweepLoop(sweep: () => Promise<number>, options: SweepLoopOptions): Promise<void> {
  const { intervalMs, signal, log = () => undefined } = options;
  while (!signal.aborted) {
    try {
      const released = await sweep();
      if (released > 0) log(`released ${released} due reservation(s)`);
    } catch (err) {
      log(`sweep failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    await sleep(intervalMs, signal);
  }
}

/** Reads the relay's envelope and validates the `item.reserved` payload. */
export function parseReservedMessage(content: Buffer): ReservedPayload {
  let envelope: any;
  try {
    envelope = JSON.parse(content.toString("utf8"));
  } catch {
    throw new PoisonMessageError("body is not valid JSON");
  }
  const p = envelope?.payload;
  if (
    envelope?.type !== "item.reserved" ||
    typeof p?.itemId !== "string" || !isUuid(p.itemId) ||
    typeof p?.buyerId !== "string" || !isUuid(p.buyerId) ||
    typeof p?.reservedAt !== "string" || Number.isNaN(Date.parse(p.reservedAt))
  ) {
    throw new PoisonMessageError("not a well-formed item.reserved event");
  }
  return { itemId: p.itemId, buyerId: p.buyerId, reservedAt: p.reservedAt };
}

export interface ExpiryConsumerOptions {
  prefetch?: number;
  maxAttempts: number;
  retryBaseMs: number;
  signal?: AbortSignal;
  log?: (message: string) => void;
}

const ATTEMPTS_HEADER = "x-attempts";

function attemptsOf(msg: ConsumeMessage): number {
  const value = msg.properties.headers?.[ATTEMPTS_HEADER];
  return typeof value === "number" ? value : 0;
}

function confirmedSend(channel: ConfirmChannel, queue: string, msg: ConsumeMessage, headers: Record<string, unknown>) {
  return new Promise<void>((resolve, reject) => {
    channel.sendToQueue(
      queue,
      msg.content,
      {
        persistent: true,
        contentType: msg.properties.contentType,
        messageId: msg.properties.messageId,
        headers: { ...msg.properties.headers, ...headers },
      },
      (err) => (err ? reject(err instanceof Error ? err : new Error(String(err))) : resolve()),
    );
  });
}

/**
 * Consumes `reservations.expire` with manual acks and a prefetch of 10.
 *
 * Success or no-op: ack after the transaction committed. Failure (DB down, deadlock): wait an
 * exponential backoff, re-send the message to the same queue with `x-attempts` + 1 and wait for
 * the broker's confirm, then ack the original. Re-send-before-ack means a crash in between
 * duplicates the message, never loses it, and duplicates are harmless. From the
 * `maxAttempts`-th failure on (or at once for a poison message) it goes to the DLQ instead.
 * Plain nack/requeue would loop forever: classic queues keep no delivery count.
 */
export async function startExpiryConsumer(
  channel: ConfirmChannel,
  dataSource: DataSource,
  names: TopologyNames,
  options: ExpiryConsumerOptions,
): Promise<{ consumerTag: string }> {
  const { prefetch = 10, maxAttempts, retryBaseMs, signal, log = () => undefined } = options;
  await channel.prefetch(prefetch);

  async function handle(msg: ConsumeMessage): Promise<void> {
    const attempts = attemptsOf(msg) + 1;
    try {
      const payload = parseReservedMessage(msg.content);
      const result = await expireReservation(dataSource, payload);
      log(`item ${payload.itemId}: reservation ${result === "expired" ? "expired" : "no longer current or hold not over, skipped"}`);
      channel.ack(msg);
      return;
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      const poison = err instanceof PoisonMessageError;
      if (poison || attempts >= maxAttempts) {
        log(`message ${msg.properties.messageId ?? "?"} to DLQ after ${attempts} attempt(s): ${reason}`);
        await confirmedSend(channel, names.deadLetterQueue, msg, {
          [ATTEMPTS_HEADER]: attempts,
          "x-failure-reason": reason.slice(0, 500),
        });
      } else {
        log(`message ${msg.properties.messageId ?? "?"} failed (attempt ${attempts}/${maxAttempts}): ${reason}`);
        await sleep(retryBaseMs * 2 ** (attempts - 1), signal);
        await confirmedSend(channel, names.expireQueue, msg, { [ATTEMPTS_HEADER]: attempts });
      }
      channel.ack(msg);
    }
  }

  return channel.consume(names.expireQueue, (msg) => {
    if (!msg) return; // consumer cancelled by the broker
    handle(msg).catch((err) => {
      // The channel is gone or the re-send failed: leave the message unacked. The broker
      // redelivers it when the channel closes, and the handler is idempotent.
      log(`could not settle message ${msg.properties.messageId ?? "?"}: ${err instanceof Error ? err.message : err}`);
    });
  });
}
