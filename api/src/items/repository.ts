import { Brackets, In, Not, type DataSource, type EntityManager, type FindOptionsWhere } from "typeorm";
import { closeConversations, ensureOpenConversation, openConversation } from "../conversations/lifecycle.ts";
import { ConversationEntity, ItemEntity, OutboxEventEntity, type ItemRecord } from "../db/entities.ts";
import { toItemDto, type ItemDto } from "./dto.ts";
import { excerpt } from "./excerpt.ts";
import { isRealTimestamp } from "../http/validation.ts";
import { checkInvariants, type CreateItemInput, type PatchItemInput } from "./schemas.ts";
import type { ValidationDetail } from "../http/errors.ts";

export interface Actor {
  id: string;
  role: "admin" | "user";
}

export type OutboxEventType =
  | "item.created"
  | "item.updated"
  | "item.published"
  | "item.paused"
  | "item.deleted"
  | "item.reserved"
  | "item.reservation_cancelled"
  | "item.reservation_expired"
  | "item.meeting_accepted"
  | "item.sold";

/** Statuses an owner may still edit, publish, pause or delete (not mid-reservation or sold). */
export const MUTABLE_STATUSES = ["draft", "published", "paused"] as const;
/** Statuses any reader may see. draft/paused are visible to the owner and admins only. */
const PUBLIC_STATUSES = ["published", "reserved", "sold"];

// The database clock stays the clock: timestamps are written with now(), never the Node clock.
export const dbNow = () => "now()";
export const bumpVersion = () => "version + 1";

const iso = (d: Date | null) => (d ? d.toISOString() : null);

/** Columns an UPDATE/INSERT/DELETE ... RETURNING must hand back: every mapped column of `items`. */
export function itemColumns(m: EntityManager): string[] {
  return m.connection.getMetadata(ItemEntity).columns.map((c) => c.propertyName);
}

/**
 * The one mapper from a raw RETURNING row (database column names) to an ItemRecord. It is
 * driven by the entity metadata, so it follows the schema instead of a hand-kept column list,
 * and it applies the driver's own hydration (timestamptz -> Date, text[] -> string[]).
 * Columns missing from the row stay undefined (partial RETURNING lists).
 */
export function rawToItem(m: EntityManager, raw: Record<string, unknown>): ItemRecord {
  const { columns } = m.connection.getMetadata(ItemEntity);
  const record: Record<string, unknown> = {};
  for (const column of columns) {
    if (column.databaseName in raw) {
      record[column.propertyName] = m.connection.driver.prepareHydratedValue(raw[column.databaseName], column);
    }
  }
  return record as unknown as ItemRecord;
}

/** Writes the outbox row on the caller's transaction: state change and event commit together. */
export async function insertOutbox(
  m: EntityManager,
  eventType: OutboxEventType,
  aggregateId: string,
  payload: unknown,
): Promise<void> {
  await m.insert(OutboxEventEntity, { aggregateType: "item", aggregateId, eventType, payload: payload as object });
}

export async function createItem(
  m: EntityManager,
  sellerId: string,
  input: CreateItemInput,
): Promise<ItemDto> {
  const result = await m
    .createQueryBuilder()
    .insert()
    .into(ItemEntity)
    .values({
      sellerId,
      title: input.title,
      description: input.description,
      category: input.category,
      brand: input.brand,
      model: input.model,
      condition: input.condition,
      priceCents: input.priceCents,
      originalPriceCents: input.originalPriceCents ?? null,
      city: input.city,
      status: input.status,
      publishedAt: input.status === "published" ? dbNow : null,
      imagePath: input.imagePath ?? null,
      size: input.size ?? null,
      fit: input.fit ?? null,
      color: input.color ?? null,
      material: input.material ?? null,
      occasion: input.occasion ?? null,
      sleeve: input.sleeve ?? null,
      colorFamily: input.colorFamily ?? null,
      techFeatures: input.techFeatures,
    })
    .returning(itemColumns(m))
    .updateEntity(false)
    .execute();
  const dto = toItemDto(rawToItem(m, result.raw[0]));
  await insertOutbox(m, "item.created", dto.id, dto);
  if (dto.status === "published") await insertOutbox(m, "item.published", dto.id, dto);
  return dto;
}

export type CurrentState = Pick<ItemRecord, "id" | "sellerId" | "status" | "reservedBy" | "version" | "pausedByAdmin">;

async function readState(m: EntityManager, id: string): Promise<CurrentState | undefined> {
  const state = await m.findOne(ItemEntity, {
    select: { id: true, sellerId: true, status: true, reservedBy: true, version: true, pausedByAdmin: true },
    where: { id },
  });
  return state ?? undefined;
}

export type Denied =
  | { kind: "not_found" }
  | { kind: "forbidden" }
  | { kind: "paused_by_admin" }
  | { kind: "invalid_state"; status: string }
  | { kind: "invalid_transition"; from: string; to: string }
  | { kind: "version_conflict"; currentVersion: number };

/**
 * Shared "why did the conditional UPDATE touch 0 rows" read. Authorization is judged before
 * state, and a draft/paused item the actor may not see is reported as 404, never 403,
 * so existence does not leak.
 */
function denyAccess(state: CurrentState | undefined, actor: Actor, allowAdmin: boolean): Denied | null {
  if (!state) return { kind: "not_found" };
  const isOwner = state.sellerId === actor.id;
  const canSee = isOwner || actor.role === "admin" || PUBLIC_STATUSES.includes(state.status);
  if (!canSee) return { kind: "not_found" };
  if (!isOwner && !(allowAdmin && actor.role === "admin")) return { kind: "forbidden" };
  return null;
}

/** Invariant input for the row as it would look after applying the patch. */
function mergedInvariants(current: ItemRecord | undefined | null, patch: PatchItemInput) {
  return {
    category: current?.category ?? "",
    priceCents: patch.priceCents ?? current?.priceCents ?? 0,
    originalPriceCents:
      patch.originalPriceCents !== undefined ? patch.originalPriceCents : current?.originalPriceCents,
    size: patch.size !== undefined ? patch.size : current?.size,
    fit: patch.fit !== undefined ? patch.fit : current?.fit,
    color: patch.color !== undefined ? patch.color : current?.color,
    material: patch.material !== undefined ? patch.material : current?.material,
    occasion: patch.occasion !== undefined ? patch.occasion : current?.occasion,
    sleeve: patch.sleeve !== undefined ? patch.sleeve : current?.sleeve,
    colorFamily: patch.colorFamily !== undefined ? patch.colorFamily : current?.colorFamily,
    techFeatures: patch.techFeatures ?? current?.techFeatures,
  };
}

function invalidOutcome(details: ValidationDetail[]): UpdateOutcome {
  return {
    ok: false,
    invalid: details.length ? details : [{ path: "", message: "Resulting item is not valid" }],
  };
}

export type UpdateOutcome =
  | { ok: true; item: ItemDto }
  | { ok: false; denied: Denied }
  | { ok: false; invalid: ValidationDetail[] };

export async function updateItem(
  m: EntityManager,
  id: string,
  actor: Actor,
  expectedVersion: number,
  patch: PatchItemInput,
): Promise<UpdateOutcome> {
  // The row the UPDATE below would touch: same WHERE, so callers that may not edit it still
  // get 403/404/409 from the diagnostic path.
  const editable = { id, version: expectedVersion, sellerId: actor.id, status: In([...MUTABLE_STATUSES]) };
  // tech_features has no category CHECK in the DB (the array may legitimately be empty), so a
  // non-empty list for a non-clothing item is caught here.
  if (patch.techFeatures && patch.techFeatures.length > 0) {
    const current = await m.findOneBy(ItemEntity, editable);
    if (current && current.category !== "clothing") {
      return invalidOutcome(checkInvariants(mergedInvariants(current, patch)));
    }
  }
  // A nested EntityManager.transaction is a SAVEPOINT: a CHECK violation (merged result breaks
  // an invariant) rolls back only the UPDATE, so it can be turned into a 400 with details while
  // the outer transaction stays usable for the diagnostic read.
  let updated: ItemRecord | undefined;
  try {
    updated = await m.transaction(async (tx) => {
      const result = await tx
        .createQueryBuilder()
        .update(ItemEntity)
        .set({ ...patch, version: bumpVersion, updatedAt: dbNow })
        .where(editable)
        .returning(itemColumns(tx))
        .execute();
      return result.raw[0] ? rawToItem(tx, result.raw[0]) : undefined;
    });
  } catch (err) {
    if ((err as { driverError?: { code?: string } }).driverError?.code !== "23514") throw err;
    const current = await m.findOneBy(ItemEntity, editable);
    return invalidOutcome(checkInvariants(mergedInvariants(current, patch)));
  }
  if (updated) {
    const dto = toItemDto(updated);
    await insertOutbox(m, "item.updated", dto.id, dto);
    return { ok: true, item: dto };
  }
  const state = await readState(m, id);
  const denied = denyAccess(state, actor, false);
  if (denied) return { ok: false, denied };
  if (!(MUTABLE_STATUSES as readonly string[]).includes(state!.status)) {
    return { ok: false, denied: { kind: "invalid_state", status: state!.status } };
  }
  return { ok: false, denied: { kind: "version_conflict", currentVersion: state!.version } };
}

export type TransitionOutcome = { ok: true; item: ItemDto } | { ok: false; denied: Denied };

/**
 * draft|paused -> published (owner) and published -> paused (owner or admin). A listing paused by
 * an admin who does not own it is the exception: only an admin publishes it again.
 */
export async function transitionItem(
  m: EntityManager,
  id: string,
  actor: Actor,
  action: "publish" | "pause",
): Promise<TransitionOutcome> {
  const spec =
    action === "publish"
      ? { from: ["draft", "paused"], to: "published" as const, allowAdmin: false, event: "item.published" as const }
      : { from: ["published"], to: "paused" as const, allowAdmin: true, event: "item.paused" as const };
  const isAdmin = actor.role === "admin";
  const mine = { id, status: In(spec.from), sellerId: actor.id };
  const where =
    action === "pause"
      ? isAdmin
        ? { id, status: In(spec.from) }
        : mine
      : isAdmin
        ? [mine, { id, status: "paused" as const, pausedByAdmin: true }]
        : { ...mine, pausedByAdmin: false };
  const result = await m
    .createQueryBuilder()
    .update(ItemEntity)
    .set({
      status: spec.to,
      version: bumpVersion,
      updatedAt: dbNow,
      // Publishing stamps published_at; pausing keeps the previous value.
      ...(spec.to === "published"
        ? { publishedAt: dbNow, pausedByAdmin: false }
        : { pausedByAdmin: isAdmin ? () => "seller_id <> :actorId" : false }),
    })
    .where(where)
    .setParameter("actorId", actor.id)
    .returning(itemColumns(m))
    .execute();
  if (result.raw[0]) {
    const dto = toItemDto(rawToItem(m, result.raw[0]));
    await insertOutbox(m, spec.event, dto.id, dto);
    return { ok: true, item: dto };
  }
  const state = await readState(m, id);
  const denied = denyAccess(state, actor, spec.allowAdmin);
  if (denied) return { ok: false, denied };
  if (action === "publish" && state!.pausedByAdmin) return { ok: false, denied: { kind: "paused_by_admin" } };
  return {
    ok: false,
    denied: { kind: "invalid_transition", from: state!.status, to: spec.to },
  };
}

export type DeleteOutcome = { ok: true } | { ok: false; denied: Denied };

export async function deleteItem(m: EntityManager, id: string, actor: Actor): Promise<DeleteOutcome> {
  const result = await m
    .createQueryBuilder()
    .delete()
    .from(ItemEntity)
    .where({ id, status: In([...MUTABLE_STATUSES]), ...(actor.role === "admin" ? {} : { sellerId: actor.id }) })
    .returning(["id", "version"])
    .execute();
  const deleted = result.raw[0] as { id: string; version: number } | undefined;
  if (deleted) {
    // The row is gone, so version + 1 is what an update would have produced: above every
    // earlier event of the item.
    await insertOutbox(m, "item.deleted", id, { id, version: deleted.version + 1 });
    return { ok: true };
  }
  const state = await readState(m, id);
  const denied = denyAccess(state, actor, true);
  if (denied) return { ok: false, denied };
  return { ok: false, denied: { kind: "invalid_state", status: state!.status } };
}

export interface ItemWithSeller extends ItemDto {
  excerpt: string | null;
  seller: { id: string; displayName: string; city: string };
}

/** Join condition of the reservation's open conversation (mapped onto `openConversation`). */
const OPEN_CONVERSATION = "c.itemId = i.id AND c.buyerId = i.reservedBy AND c.closedAt IS NULL";

function withSeller(row: ItemRecord, viewerId?: string): ItemWithSeller {
  const seller = row.seller!;
  const dto = toItemDto(row, viewerId);
  return {
    ...dto,
    // reservedBy is only set for the two sides of a reservation: nobody else learns the chat id.
    ...(dto.reservedBy !== undefined && row.openConversation ? { conversationId: row.openConversation.id } : {}),
    excerpt: excerpt(row.description),
    seller: { id: seller.id, displayName: seller.displayName, city: seller.city },
  };
}

/** One JOIN through the `seller` relation (no N+1). Draft/paused rows go only to their owner or an admin. */
export async function findItemForViewer(
  dataSource: DataSource,
  id: string,
  viewer: Actor | undefined,
): Promise<ItemWithSeller | null> {
  const qb = dataSource
    .getRepository(ItemEntity)
    .createQueryBuilder("i")
    .innerJoinAndSelect("i.seller", "u")
    .leftJoinAndMapOne("i.openConversation", "Conversation", "c", OPEN_CONVERSATION)
    .where("i.id = :id", { id });
  if (viewer?.role !== "admin") {
    qb.andWhere(
      new Brackets((visible) => {
        visible.where("i.status IN (:...publicStatuses)", { publicStatuses: PUBLIC_STATUSES });
        if (viewer) visible.orWhere("i.sellerId = :viewerId", { viewerId: viewer.id });
      }),
    );
  }
  const row = await qb.getOne();
  return row ? withSeller(row, viewer?.id) : null;
}

export interface Cursor {
  createdAt: string;
  id: string;
}

export function encodeCursor(c: Cursor): string {
  return Buffer.from(JSON.stringify([c.createdAt, c.id])).toString("base64url");
}

export function decodeCursor(raw: string): Cursor | null {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
    if (!Array.isArray(parsed) || parsed.length !== 2) return null;
    const [createdAt, id] = parsed;
    if (typeof createdAt !== "string" || typeof id !== "string") return null;
    if (!isRealTimestamp(createdAt)) return null;
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) return null;
    return { createdAt, id };
  } catch {
    return null;
  }
}

/** Keyset page over (created_at DESC, id DESC), served by items_seller_created_idx. */
export async function listOwnItems(
  dataSource: DataSource,
  sellerId: string,
  limit: number,
  cursor: Cursor | null,
): Promise<{ items: ItemDto[]; nextCursor: string | null }> {
  const qb = dataSource
    .getRepository(ItemEntity)
    .createQueryBuilder("i")
    // The cursor carries the timestamp at microsecond precision: a JS Date would truncate to
    // milliseconds and skip or repeat rows that share a millisecond.
    .addSelect(`to_char(i.createdAt AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`, "cursor_ts")
    .where("i.sellerId = :sellerId", { sellerId });
  if (cursor) {
    // Row-value comparison: the planner can only use the (seller_id, created_at DESC) index
    // for the keyset with a tuple, and the query builder has no tuple comparison of its own.
    qb.andWhere("(i.createdAt, i.id) < (:cursorAt::timestamptz, :cursorId::uuid)", {
      cursorAt: cursor.createdAt,
      cursorId: cursor.id,
    });
  }
  // limit(), not take(): no joins here, so take()'s two-query DISTINCT pagination is not needed.
  const { entities, raw } = await qb
    .orderBy("i.createdAt", "DESC")
    .addOrderBy("i.id", "DESC")
    .limit(limit + 1)
    .getRawAndEntities<{ cursor_ts: string }>();
  const page = entities.slice(0, limit);
  const last = page[page.length - 1];
  const nextCursor =
    entities.length > limit && last
      ? encodeCursor({ createdAt: raw[page.length - 1]!.cursor_ts, id: last.id })
      : null;
  return { items: page.map((row) => toItemDto(row)), nextCursor };
}

export type ReserveOutcome =
  | { ok: true; item: ItemDto; conversationId: string }
  | { ok: false; denied: ReserveDenied };

export type ReserveDenied =
  | { kind: "not_found" }
  | { kind: "own_item" }
  | { kind: "not_available"; status: string };

/**
 * Reserves a published item for `buyerId`. The conditional UPDATE is the lock: Postgres
 * serialises concurrent writers on the row, and the losers re-check `status = 'published'`
 * against the committed winner and touch 0 rows. There is no read-then-write and no
 * in-process lock (hence one UPDATE ... RETURNING through the QueryBuilder, not a find + save).
 * The `item.reserved` event and the reservation's new, empty conversation are written on the
 * same transaction. hold_until (now + `ttlMs`) is what expires the reservation, whether the
 * API's sweep or the worker (on the `item.reserved` message) gets there first.
 */
export async function reserveItem(
  m: EntityManager,
  id: string,
  buyerId: string,
  ttlMs: number,
): Promise<ReserveOutcome> {
  // The follow-up read can, in theory, see 'published' again if the winner was cancelled
  // between our UPDATE and that read; the item is then reservable, so try the UPDATE again.
  for (let attempt = 0; attempt < 3; attempt++) {
    const result = await m
      .createQueryBuilder()
      .update(ItemEntity)
      .set({
        status: "reserved",
        reservedBy: buyerId,
        reservedAt: dbNow,
        // interval arithmetic on the database clock has no QueryBuilder operator: a fragment
        // inside the one UPDATE, with the TTL as a bind parameter.
        holdUntil: () => "now() + :ttlMs::int * interval '1 millisecond'",
        version: bumpVersion,
        updatedAt: dbNow,
      })
      .where({ id, status: "published", sellerId: Not(buyerId) })
      .setParameter("ttlMs", ttlMs)
      .returning(itemColumns(m))
      .execute();
    if (result.raw[0]) {
      const updated = rawToItem(m, result.raw[0]);
      // An older API may have left a chat open on this item: it ends with that reservation.
      await closeConversations(m, [id]);
      const conversationId = await openConversation(m, updated, buyerId);
      await insertOutbox(m, "item.reserved", id, {
        itemId: id,
        buyerId,
        sellerId: updated.sellerId,
        reservedAt: iso(updated.reservedAt),
        version: updated.version,
      });
      return { ok: true, item: toItemDto(updated, buyerId), conversationId };
    }
    const state = await readState(m, id);
    // draft/paused are not publicly visible: 404 even for the owner.
    if (!state || !PUBLIC_STATUSES.includes(state.status)) {
      return { ok: false, denied: { kind: "not_found" } };
    }
    if (state.sellerId === buyerId) return { ok: false, denied: { kind: "own_item" } };
    if (state.status === "reserved" && state.reservedBy === buyerId) {
      // Idempotent re-reserve: same buyer, no new event. The item row is locked so a cancel
      // cannot slip in between this check and the conversation lookup.
      const current = await m.findOne(ItemEntity, {
        where: { id, status: "reserved", reservedBy: buyerId },
        lock: { mode: "pessimistic_write" },
      });
      if (current) {
        const conversationId = await ensureOpenConversation(m, current, buyerId);
        return { ok: true, item: toItemDto(current, buyerId), conversationId };
      }
      continue;
    }
    if (state.status !== "published") {
      return { ok: false, denied: { kind: "not_available", status: state.status } };
    }
  }
  const state = await readState(m, id);
  return { ok: false, denied: { kind: "not_available", status: state?.status ?? "published" } };
}

/**
 * Judges a 0-row reservation UPDATE (cancel/sell). An item the actor cannot see is 404, in
 * line with the other transitions. With `stateFirst` (cancel) a visible item that is not
 * `reserved` is a 409 for anyone: there is no reservation to authorize, and sell may have
 * just cleared reserved_by, which must not turn the legitimate buyer into a 403. Otherwise
 * authorization comes first.
 */
function denyReservationChange(
  state: CurrentState | undefined,
  actor: Actor,
  to: string,
  isParticipant: (s: CurrentState) => boolean,
  stateFirst = false,
): Denied {
  if (!state) return { kind: "not_found" };
  const canSee =
    state.sellerId === actor.id || actor.role === "admin" || PUBLIC_STATUSES.includes(state.status);
  if (!canSee) return { kind: "not_found" };
  if (!(stateFirst && state.status !== "reserved") && !isParticipant(state)) {
    return { kind: "forbidden" };
  }
  return { kind: "invalid_transition", from: state.status, to };
}

/**
 * Locks the reservation row (SELECT ... FOR UPDATE) when it is `reserved` and `canChange` holds,
 * so the UPDATE that follows runs against a row no other writer can change. Under READ COMMITTED
 * a writer that waited for the lock re-evaluates the WHERE against the committed row, so a
 * cancel/sell that lost the race to a sell/cancel finds nothing and is judged as a 409/403.
 * The locked read also carries the previous buyer, which the UPDATE clears.
 */
function lockReservation(m: EntityManager, id: string, canChange: Array<FindOptionsWhere<ItemRecord>>) {
  return m.findOne(ItemEntity, {
    where: canChange.map((who) => ({ id, status: "reserved" as const, ...who })),
    lock: { mode: "pessimistic_write" },
  });
}

/** The UPDATE of a reservation change (and the end of its conversation), on the row `lockReservation` just locked. */
async function releaseReservation(
  m: EntityManager,
  id: string,
  status: "published" | "sold",
): Promise<ItemRecord> {
  const result = await m
    .createQueryBuilder()
    .update(ItemEntity)
    .set({ status, reservedBy: null, reservedAt: null, holdUntil: null, version: bumpVersion, updatedAt: dbNow })
    .where({ id })
    .returning(itemColumns(m))
    .execute();
  // Item row first (above), then the conversation: the same order as every other writer.
  await closeConversations(m, [id]);
  return rawToItem(m, result.raw[0]);
}

/**
 * reserved -> published. Allowed for the buyer, the seller and admins; the actor predicate is
 * part of the locked read's WHERE, so a non-participant never locks the row.
 */
export async function cancelReservation(
  m: EntityManager,
  id: string,
  actor: Actor,
): Promise<TransitionOutcome> {
  const locked = await lockReservation(
    m,
    id,
    actor.role === "admin" ? [{}] : [{ reservedBy: actor.id }, { sellerId: actor.id }],
  );
  if (locked) {
    const updated = await releaseReservation(m, id, "published");
    const reason =
      locked.reservedBy === actor.id ? "buyer" : updated.sellerId === actor.id ? "seller" : "admin";
    await insertOutbox(m, "item.reservation_cancelled", id, {
      itemId: id,
      by: actor.id,
      reason,
      version: updated.version,
    });
    return { ok: true, item: toItemDto(updated, actor.id) };
  }
  const state = await readState(m, id);
  return {
    ok: false,
    denied: denyReservationChange(
      state,
      actor,
      "published",
      (s) => s.sellerId === actor.id || s.reservedBy === actor.id || actor.role === "admin",
      true,
    ),
  };
}

/**
 * reserved -> sold, seller only. The CHECK ties reserved_by to status = 'reserved', so the
 * reservation columns are cleared and the buyer travels in the `item.sold` payload.
 */
export async function sellItem(m: EntityManager, id: string, actor: Actor): Promise<TransitionOutcome> {
  const locked = await lockReservation(m, id, [{ sellerId: actor.id }]);
  if (locked) {
    const updated = await releaseReservation(m, id, "sold");
    await insertOutbox(m, "item.sold", id, {
      itemId: id,
      buyerId: locked.reservedBy,
      sellerId: updated.sellerId,
      version: updated.version,
    });
    return { ok: true, item: toItemDto(updated, actor.id) };
  }
  const state = await readState(m, id);
  return {
    ok: false,
    denied: denyReservationChange(state, actor, "sold", (s) => s.sellerId === actor.id),
  };
}

/** Items currently reserved by `buyerId`, newest reservation first. One JOIN, no N+1. */
export async function listReservations(
  dataSource: DataSource,
  buyerId: string,
): Promise<{ items: ItemWithSeller[] }> {
  const found = await dataSource
    .getRepository(ItemEntity)
    .createQueryBuilder("i")
    .innerJoinAndSelect("i.seller", "u")
    .leftJoinAndMapOne("i.openConversation", "Conversation", "c", OPEN_CONVERSATION)
    .where("i.reservedBy = :buyerId AND i.status = 'reserved'", { buyerId })
    .orderBy("i.reservedAt", "DESC")
    .addOrderBy("i.id", "DESC")
    .getMany();
  return { items: found.map((row) => withSeller(row, buyerId)) };
}
