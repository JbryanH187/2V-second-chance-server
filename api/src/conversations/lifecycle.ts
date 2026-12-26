import { In, IsNull, type EntityManager } from "typeorm";
import { ConversationEntity } from "../db/entities.ts";

// How a conversation starts and ends with its reservation. Callers hold the item row lock
// already (reserve, cancel, sell, expire, sweep and accept all lock the item first, then touch
// the conversation), so the two never wait on each other in the opposite order.

/** Closes the open conversation of each item, in the caller's transaction. */
export async function closeConversations(m: EntityManager, itemIds: string[]): Promise<void> {
  if (itemIds.length === 0) return;
  await m
    .createQueryBuilder()
    .update(ConversationEntity)
    .set({ closedAt: () => "now()" })
    .where({ itemId: In(itemIds), closedAt: IsNull() })
    .execute();
}

/** Opens the (new, empty) conversation of a reservation and returns its id. */
export async function openConversation(
  m: EntityManager,
  item: { id: string; sellerId: string },
  buyerId: string,
): Promise<string> {
  const result = await m
    .createQueryBuilder()
    .insert()
    .into(ConversationEntity)
    .values({ itemId: item.id, buyerId, sellerId: item.sellerId, updatedAt: () => "now()" })
    .returning(["id"])
    .updateEntity(false)
    .execute();
  return result.raw[0].id as string;
}

/**
 * The open conversation of a reservation, created when there is none (a seeded reservation
 * never had one). One left open for someone else by an older API is closed first.
 */
export async function ensureOpenConversation(
  m: EntityManager,
  item: { id: string; sellerId: string },
  buyerId: string,
): Promise<string> {
  const open = await m.findOne(ConversationEntity, {
    select: { id: true },
    where: { itemId: item.id, buyerId, closedAt: IsNull() },
  });
  if (open) return open.id;
  await closeConversations(m, [item.id]);
  return openConversation(m, item, buyerId);
}
