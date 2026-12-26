import { createHash } from "node:crypto";
import type { Request, Response } from "express";
import type { DataSource, EntityManager } from "typeorm";
import { IdempotencyKeyEntity } from "../db/entities.ts";
import { sendResult, validationError, type HttpResult } from "./errors.ts";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: string): boolean {
  return UUID_RE.test(value);
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value !== null && typeof value === "object") {
    const source = value as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(source)
        .sort()
        .map((k) => [k, canonicalize(source[k])]),
    );
  }
  return value;
}

/** sha256(method + path + canonical JSON body with sorted keys). */
export function requestFingerprint(req: Request): string {
  const path = req.originalUrl.split("?")[0] ?? "";
  const body = JSON.stringify(canonicalize(req.body ?? {}));
  return createHash("sha256").update(`${req.method}${path}${body}`).digest("hex");
}

/** Returns the normalised key, null when absent, or undefined when present but not a UUID. */
export function readIdempotencyKey(req: Request): string | null | undefined {
  const raw = req.header("idempotency-key");
  if (raw === undefined) return null;
  return isUuid(raw) ? raw.toLowerCase() : undefined;
}

/** Validates the Idempotency-Key header; sends the 400 itself and returns undefined on failure. */
export function idempotencyKeyOr400(req: Request, res: Response): string | null | undefined {
  const key = readIdempotencyKey(req);
  if (key === undefined) {
    sendResult(res, validationError([{ path: "Idempotency-Key", message: "Must be a UUID" }]));
  }
  return key;
}

type Handler = (m: EntityManager) => Promise<HttpResult>;

/**
 * Runs `handler` in ONE transaction. A 2xx result commits (state change, outbox event and
 * the stored idempotent response together); any other result rolls everything back, so a
 * rejected request leaves no trace and its Idempotency-Key can be retried.
 *
 * With an idempotency key the key row is claimed first (insert().orIgnore(): INSERT ... ON
 * CONFLICT DO NOTHING).
 * A concurrent request with the same key blocks on that row until the first transaction
 * ends, then replays its stored response (or runs itself if the first one rolled back).
 * The 409 idempotency_in_progress branch is therefore a defensive guard for a row that is
 * visible but has no stored response yet.
 */
export async function runMutation(
  dataSource: DataSource,
  req: Request,
  res: Response,
  idempotencyKey: string | null,
  handler: Handler,
): Promise<void> {
  const q = dataSource.createQueryRunner();
  await q.connect();
  // Everything below runs on the transaction's own connection: never the global data source.
  const m = q.manager;
  let result: HttpResult;
  try {
    await q.startTransaction();
    const userId = req.user!.id;

    if (idempotencyKey) {
      const fingerprint = requestFingerprint(req);
      // response_status/response_body are NOT NULL, so the claim stores a placeholder
      // (status 0) that is overwritten before commit and never visible to other transactions.
      const claim = await m
        .createQueryBuilder()
        .insert()
        .into(IdempotencyKeyEntity)
        .values({
          userId,
          key: idempotencyKey,
          requestFingerprint: fingerprint,
          responseStatus: 0,
          responseBody: {},
        })
        .orIgnore()
        .returning(["userId"])
        .updateEntity(false)
        .execute();
      if (claim.raw.length === 0) {
        const stored = await m.findOneBy(IdempotencyKeyEntity, { userId, key: idempotencyKey });
        await q.rollbackTransaction();
        if (!stored || stored.requestFingerprint !== fingerprint) {
          sendResult(res, { status: 422, body: { error: "idempotency_key_reused" } });
        } else if (stored.responseStatus === 0) {
          sendResult(res, { status: 409, body: { error: "idempotency_in_progress" } });
        } else {
          res.setHeader("Idempotent-Replayed", "true");
          sendResult(res, { status: stored.responseStatus, body: stored.responseBody });
        }
        return;
      }
    }

    result = await handler(m);

    if (result.status >= 200 && result.status < 300) {
      if (idempotencyKey) {
        await m.update(
          IdempotencyKeyEntity,
          { userId, key: idempotencyKey },
          {
            responseStatus: result.status,
            // A bodiless 2xx (204) is stored as JSON null: a bare JS null would be SQL NULL.
            responseBody: result.body === undefined ? () => "'null'::jsonb" : (result.body as object),
          },
        );
      }
      await q.commitTransaction();
    } else {
      await q.rollbackTransaction();
    }
  } catch (err) {
    if (q.isTransactionActive) await q.rollbackTransaction().catch(() => undefined);
    throw err;
  } finally {
    await q.release();
  }
  sendResult(res, result);
}
