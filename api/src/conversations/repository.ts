import type { DataSource, EntityManager } from "typeorm";
import {
  ConversationEntity,
  ItemEntity,
  MessageEntity,
  type ConversationRecord,
  type MessageRecord,
} from "../db/entities.ts";
import {
  bumpVersion,
  dbNow,
  insertOutbox,
  itemColumns,
  rawToItem,
} from "../items/repository.ts";

// Chat between the buyer and the seller of a reservation. Neither side ever sees the other's
// username, phone or email: the only thing that crosses is the display name.
//
// Lock order is item first, then conversation (accept, cancel, sell, expire, sweep). Posting
// and proposing lock only the conversation row, so they cannot close a cycle with those.

export const MESSAGE_PAGE = 200;
export const LIST_LIMIT = 50;
export const HOLD_AFTER_MEETING_MS = 2 * 3_600_000;
export const MAX_MEETING_AHEAD_MS = 7 * 24 * 3_600_000;

const iso = (d: Date | null) => (d ? d.toISOString() : null);

export interface Meeting {
  messageId: string;
  place: string;
  at: string;
  status: "proposed" | "accepted" | "superseded";
  mine: boolean;
}

export interface MessageDto {
  id: string;
  mine: boolean;
  kind: "text" | "meeting";
  body: string | null;
  meeting: Meeting | null;
  createdAt: string;
}

export function toMeeting(r: MessageRecord, me: string): Meeting {
  return {
    messageId: r.id,
    place: r.meetingPlace!,
    at: iso(r.meetingAt)!,
    status: r.meetingStatus!,
    mine: r.senderId === me,
  };
}

export function toMessage(r: MessageRecord, me: string): MessageDto {
  return {
    id: r.id,
    mine: r.senderId === me,
    kind: r.kind,
    body: r.body,
    meeting: r.kind === "meeting" ? toMeeting(r, me) : null,
    createdAt: r.createdAt.toISOString(),
  };
}

export interface ConversationView {
  id: string;
  role: "buyer" | "seller";
  counterpart: { displayName: string };
  item: { id: string; title: string; imagePath: string | null; priceCents: number; status: string };
  holdUntil: string | null;
  closedAt: string | null;
  meeting: Meeting | null;
  lastMessage: { body: string; createdAt: string; mine: boolean } | null;
  unread: number;
}

type Joined = ConversationRecord & Required<Pick<ConversationRecord, "item" | "buyer" | "seller">>;

/** Conversations of `me` with their item and both people, in the list's order. */
function joined(m: EntityManager, me: string) {
  return m
    .createQueryBuilder(ConversationEntity, "c")
    .innerJoinAndSelect("c.item", "i")
    .innerJoinAndSelect("c.buyer", "b")
    .innerJoinAndSelect("c.seller", "s")
    .where("(c.buyerId = :me OR c.sellerId = :me)", { me });
}

/**
 * Builds the contract view of each conversation for `me` with three more queries in total
 * (last message, current meeting, unread count), whatever the number of conversations.
 */
async function toViews(m: EntityManager, rows: Joined[], me: string): Promise<ConversationView[]> {
  if (rows.length === 0) return [];
  const ids = rows.map((r) => r.id);
  // DISTINCT ON the conversation, newest message first: the last message of each.
  const lastRows = await m
    .createQueryBuilder(MessageEntity, "m")
    .distinctOn(["m.conversationId"])
    .where("m.conversationId IN (:...ids)", { ids })
    .orderBy("m.conversationId")
    .addOrderBy("m.id", "DESC")
    .getMany();
  // The meeting in force: the newest accepted one; while there is none, the pending proposal.
  const meetingRows = await m
    .createQueryBuilder(MessageEntity, "m")
    .distinctOn(["m.conversationId"])
    .where("m.conversationId IN (:...ids)", { ids })
    .andWhere("m.kind = 'meeting' AND m.meetingStatus <> 'superseded'")
    .orderBy("m.conversationId")
    // 'accepted' sorts before 'proposed'.
    .addOrderBy("m.meetingStatus", "ASC")
    .addOrderBy("m.id", "DESC")
    .getMany();
  const unreadRows = await m
    .createQueryBuilder(MessageEntity, "m")
    .innerJoin("Conversation", "c", "c.id = m.conversationId")
    .select("m.conversationId", "conversation_id")
    .addSelect("count(*)::int", "n")
    .where("m.conversationId IN (:...ids)", { ids })
    .andWhere("m.senderId <> :me", { me })
    // Each side has its own read mark.
    .andWhere("m.id > CASE WHEN c.buyerId = :me THEN c.buyerLastReadId ELSE c.sellerLastReadId END")
    .groupBy("m.conversationId")
    .getRawMany<{ conversation_id: string; n: number }>();

  const last = new Map(lastRows.map((r) => [r.conversationId, r]));
  const meeting = new Map(meetingRows.map((r) => [r.conversationId, r]));
  const unread = new Map(unreadRows.map((r) => [r.conversation_id, r.n]));

  return rows.map((c) => {
    const isBuyer = c.buyerId === me;
    const lastMessage = last.get(c.id);
    const inForce = meeting.get(c.id);
    const holding = c.closedAt === null && c.item.status === "reserved" && c.item.reservedBy === c.buyerId;
    return {
      id: c.id,
      role: isBuyer ? "buyer" : "seller",
      counterpart: { displayName: (isBuyer ? c.seller : c.buyer).displayName },
      item: {
        id: c.item.id,
        title: c.item.title,
        imagePath: c.item.imagePath,
        priceCents: c.item.priceCents,
        status: c.item.status,
      },
      holdUntil: holding ? iso(c.item.holdUntil) : null,
      closedAt: iso(c.closedAt),
      meeting: inForce ? toMeeting(inForce, me) : null,
      lastMessage: lastMessage
        ? {
            // A meeting proposal reads as its place in a list.
            body: (lastMessage.kind === "meeting" ? lastMessage.meetingPlace : lastMessage.body)!,
            createdAt: lastMessage.createdAt.toISOString(),
            mine: lastMessage.senderId === me,
          }
        : null,
      unread: unread.get(c.id) ?? 0,
    };
  });
}

/** Open ones first, then the closed ones; the newest activity first within each. */
export async function listConversations(dataSource: DataSource, me: string): Promise<{ items: ConversationView[] }> {
  const rows = await joined(dataSource.manager, me)
    .addSelect("c.closedAt IS NOT NULL", "is_closed")
    .orderBy("is_closed", "ASC")
    .addOrderBy("c.updatedAt", "DESC")
    .addOrderBy("c.id", "DESC")
    .limit(LIST_LIMIT)
    .getMany();
  return { items: await toViews(dataSource.manager, rows as Joined[], me) };
}

/** The conversation as `me` sees it, or null when `me` is neither side (the admin included). */
export async function conversationView(m: EntityManager, id: string, me: string): Promise<ConversationView | null> {
  const row = await joined(m, me).andWhere("c.id = :id", { id }).getOne();
  return row ? (await toViews(m, [row as Joined], me))[0]! : null;
}

/** The conversation row when `me` is the buyer or the seller; null for everyone else. */
export function findParticipating(m: EntityManager, id: string, me: string, lock = false) {
  return m.findOne(ConversationEntity, {
    where: [
      { id, buyerId: me },
      { id, sellerId: me },
    ],
    ...(lock ? { lock: { mode: "pessimistic_write" as const } } : {}),
  });
}

/**
 * One page of messages after `after` (exclusive), oldest first, and the reader's mark moves up
 * to the last one returned (never back). A reader paging from an old cursor loses nothing.
 */
export async function readMessages(
  dataSource: DataSource,
  conversation: ConversationRecord,
  me: string,
  after: string,
): Promise<MessageDto[]> {
  const rows = await dataSource
    .getRepository(MessageEntity)
    .createQueryBuilder("m")
    .where("m.conversationId = :id AND m.id > :after::bigint", { id: conversation.id, after })
    .orderBy("m.id", "ASC")
    .limit(MESSAGE_PAGE)
    .getMany();
  const last = rows[rows.length - 1];
  if (last) {
    const column = conversation.buyerId === me ? "buyer_last_read_id" : "seller_last_read_id";
    await dataSource
      .createQueryBuilder()
      .update(ConversationEntity)
      .set(
        conversation.buyerId === me
          ? { buyerLastReadId: () => `GREATEST(${column}, :lastId::bigint)` }
          : { sellerLastReadId: () => `GREATEST(${column}, :lastId::bigint)` },
      )
      .where({ id: conversation.id })
      .setParameter("lastId", last.id)
      .execute();
  }
  return rows.map((r) => toMessage(r, me));
}

/**
 * How every proposal of the conversation stands, oldest first. An incremental read only brings new
 * messages, so this is how a reader learns that an older proposal was accepted or replaced.
 */
export async function readMeetings(m: EntityManager, conversationId: string, me: string): Promise<Meeting[]> {
  const rows = await m.find(MessageEntity, { where: { conversationId, kind: "meeting" }, order: { id: "DESC" }, take: MESSAGE_PAGE });
  return rows.reverse().map((r) => toMeeting(r, me));
}

export type MessageOutcome =
  | { ok: true; message: MessageDto }
  | { ok: false; denied: "not_found" | "closed" | "forbidden" | "not_pending" }
  | { ok: false; invalid: { path: string; message: string } };

/** The database clock (the transaction's now()), so a "future" check never uses the Node clock. */
async function databaseNow(m: EntityManager, conversationId: string): Promise<number> {
  const row = await m
    .createQueryBuilder(ConversationEntity, "c")
    .select("now()", "now")
    .where("c.id = :conversationId", { conversationId })
    .getRawOne<{ now: Date }>();
  return new Date(row!.now).getTime();
}

async function touch(m: EntityManager, id: string): Promise<void> {
  await m.createQueryBuilder().update(ConversationEntity).set({ updatedAt: dbNow }).where({ id }).execute();
}

async function insertMessage(
  m: EntityManager,
  values: Pick<MessageRecord, "conversationId" | "senderId" | "kind"> &
    Partial<Pick<MessageRecord, "body" | "meetingPlace" | "meetingAt" | "meetingStatus">>,
): Promise<MessageRecord> {
  const { identifiers } = await m.insert(MessageEntity, values);
  return m.findOneByOrFail(MessageEntity, { id: identifiers[0]!.id as string });
}

export async function postMessage(
  m: EntityManager,
  conversationId: string,
  me: string,
  body: string,
): Promise<MessageOutcome> {
  // The row lock is the check: a close that commits first is seen as closed_at, and a close
  // that comes later waits until this message is stored.
  const conversation = await findParticipating(m, conversationId, me, true);
  if (!conversation) return { ok: false, denied: "not_found" };
  if (conversation.closedAt) return { ok: false, denied: "closed" };
  const message = await insertMessage(m, { conversationId, senderId: me, kind: "text", body });
  await touch(m, conversationId);
  return { ok: true, message: toMessage(message, me) };
}

export async function proposeMeeting(
  m: EntityManager,
  conversationId: string,
  me: string,
  place: string,
  at: Date,
): Promise<MessageOutcome> {
  const conversation = await findParticipating(m, conversationId, me, true);
  if (!conversation) return { ok: false, denied: "not_found" };
  if (conversation.closedAt) return { ok: false, denied: "closed" };
  const now = await databaseNow(m, conversationId);
  if (at.getTime() <= now) return { ok: false, invalid: { path: "at", message: "Must be in the future" } };
  if (at.getTime() > now + MAX_MEETING_AHEAD_MS) {
    return { ok: false, invalid: { path: "at", message: "Must be within 7 days" } };
  }
  // A new proposal replaces the pending one; accepted meetings stay as they are.
  await m
    .createQueryBuilder()
    .update(MessageEntity)
    .set({ meetingStatus: "superseded" })
    .where({ conversationId, kind: "meeting", meetingStatus: "proposed" })
    .execute();
  const message = await insertMessage(m, {
    conversationId,
    senderId: me,
    kind: "meeting",
    meetingPlace: place,
    meetingAt: at,
    meetingStatus: "proposed",
  });
  await touch(m, conversationId);
  return { ok: true, message: toMessage(message, me) };
}

/**
 * The other person accepts a proposal: the item's hold moves to the meeting + 2 h and
 * `item.meeting_accepted` is recorded with the new item version. The item row is locked first
 * and must still be reserved by this buyer, so a cancel, a sale or an expiry that got there
 * first is a 409 and one that comes later waits for this transaction.
 */
export async function acceptMeeting(
  m: EntityManager,
  conversationId: string,
  messageId: string,
  me: string,
): Promise<MessageOutcome> {
  const seen = await findParticipating(m, conversationId, me);
  if (!seen) return { ok: false, denied: "not_found" };
  const item = await m.findOne(ItemEntity, { where: { id: seen.itemId }, lock: { mode: "pessimistic_write" } });
  const conversation = await findParticipating(m, conversationId, me, true);
  if (!item || !conversation) return { ok: false, denied: "not_found" };
  const message = await m.findOne(MessageEntity, {
    where: { id: messageId, conversationId, kind: "meeting" },
    lock: { mode: "pessimistic_write" },
  });
  if (!message) return { ok: false, denied: "not_found" };
  if (message.senderId === me) return { ok: false, denied: "forbidden" };
  if (conversation.closedAt || item.status !== "reserved" || item.reservedBy !== conversation.buyerId) {
    return { ok: false, denied: "closed" };
  }
  // Accepting twice is the same as accepting once.
  if (message.meetingStatus === "accepted") return { ok: true, message: toMessage(message, me) };
  if (message.meetingStatus !== "proposed" || message.meetingAt!.getTime() <= (await databaseNow(m, conversationId))) {
    return { ok: false, denied: "not_pending" };
  }

  await m.createQueryBuilder().update(MessageEntity).set({ meetingStatus: "accepted" }).where({ id: messageId }).execute();
  const result = await m
    .createQueryBuilder()
    .update(ItemEntity)
    .set({
      // interval arithmetic has no QueryBuilder operator: a fragment with bind parameters.
      holdUntil: () => ":meetingAt::timestamptz + :holdMs::int * interval '1 millisecond'",
      version: bumpVersion,
      updatedAt: dbNow,
    })
    .where({ id: item.id })
    .setParameters({ meetingAt: message.meetingAt, holdMs: HOLD_AFTER_MEETING_MS })
    .returning(itemColumns(m))
    .execute();
  const updated = rawToItem(m, result.raw[0]);
  await insertOutbox(m, "item.meeting_accepted", item.id, {
    itemId: item.id,
    buyerId: conversation.buyerId,
    sellerId: conversation.sellerId,
    meetingAt: iso(message.meetingAt),
    holdUntil: iso(updated.holdUntil),
    version: updated.version,
  });
  await touch(m, conversationId);
  return { ok: true, message: toMessage({ ...message, meetingStatus: "accepted" }, me) };
}
