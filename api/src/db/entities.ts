import { EntitySchema } from "typeorm";

// Plain EntitySchema definitions (no decorators). The SQL migrations own the schema:
// constraints, partial/GIN indexes and the generated search_vector live there, and
// synchronize is never used.

export interface UserRecord {
  id: string;
  username: string;
  displayName: string;
  passwordHash: string;
  role: "admin" | "user";
  city: string;
  createdAt: Date;
}

export interface ItemRecord {
  id: string;
  sellerId: string;
  title: string;
  description: string;
  category: string;
  brand: string;
  model: string;
  condition: "like_new" | "very_good" | "good";
  priceCents: number;
  originalPriceCents: number | null;
  currency: string;
  city: string;
  status: "draft" | "published" | "paused" | "reserved" | "sold";
  reservedBy: string | null;
  reservedAt: Date | null;
  /** When the reservation lapses: reserved_at + TTL, or the meeting time + 2 h once accepted. */
  holdUntil: Date | null;
  /** Paused by a moderator: only an admin publishes it again. */
  pausedByAdmin: boolean;
  version: number;
  imagePath: string | null;
  imageCredit: string | null;
  publishedAt: Date | null;
  size: "XS" | "S" | "M" | "L" | "XL" | "XXL" | null;
  fit: "men" | "women" | "unisex" | null;
  color: string | null;
  material: string | null;
  // Clothing facets (L14): required for clothing, NULL otherwise; techFeatures defaults to [].
  occasion: "sea" | "trail" | "ranch" | "city" | null;
  sleeve: "long" | "short" | null;
  colorFamily: "sea" | "desert" | "sunset" | "neutral" | null;
  techFeatures: Array<"upf50" | "vented" | "quick_dry" | "water_repellent">;
  createdAt: Date;
  updatedAt: Date;
  /** Only present when a query joins the `seller` relation. */
  seller?: UserRecord;
  /** Only present when a query maps the item's open conversation (see items/repository.ts). */
  openConversation?: ConversationRecord | null;
}

export interface ConversationRecord {
  id: string;
  itemId: string;
  buyerId: string;
  sellerId: string;
  createdAt: Date;
  /** Last activity: creation or the latest message. */
  updatedAt: Date;
  closedAt: Date | null;
  /** bigint ids arrive as strings. */
  buyerLastReadId: string;
  sellerLastReadId: string;
  /** Only present when a query joins these relations. */
  item?: ItemRecord;
  buyer?: UserRecord;
  seller?: UserRecord;
}

export interface MessageRecord {
  id: string;
  conversationId: string;
  senderId: string;
  kind: "text" | "meeting";
  body: string | null;
  meetingPlace: string | null;
  meetingAt: Date | null;
  meetingStatus: "proposed" | "accepted" | "superseded" | null;
  createdAt: Date;
}

export interface OutboxEventRecord {
  id: string;
  aggregateType: string;
  aggregateId: string;
  eventType: string;
  payload: unknown;
  occurredAt: Date;
  publishedAt: Date | null;
}

export interface IdempotencyKeyRecord {
  userId: string;
  key: string;
  requestFingerprint: string;
  responseStatus: number;
  responseBody: unknown;
  createdAt: Date;
}

export const UserEntity = new EntitySchema<UserRecord>({
  name: "User",
  tableName: "users",
  columns: {
    id: { type: "uuid", primary: true, generated: "uuid" },
    username: { type: "text" },
    displayName: { type: "text", name: "display_name" },
    passwordHash: { type: "text", name: "password_hash", select: false },
    role: { type: "text" },
    city: { type: "text" },
    createdAt: { type: "timestamptz", name: "created_at", createDate: true },
  },
});

export const ItemEntity = new EntitySchema<ItemRecord>({
  name: "Item",
  tableName: "items",
  columns: {
    id: { type: "uuid", primary: true, generated: "uuid" },
    sellerId: { type: "uuid", name: "seller_id" },
    title: { type: "text" },
    description: { type: "text" },
    category: { type: "text" },
    brand: { type: "text" },
    model: { type: "text" },
    condition: { type: "text" },
    priceCents: { type: "integer", name: "price_cents" },
    originalPriceCents: { type: "integer", name: "original_price_cents", nullable: true },
    currency: { type: "text" },
    city: { type: "text" },
    status: { type: "text" },
    reservedBy: { type: "uuid", name: "reserved_by", nullable: true },
    reservedAt: { type: "timestamptz", name: "reserved_at", nullable: true },
    holdUntil: { type: "timestamptz", name: "hold_until", nullable: true },
    pausedByAdmin: { type: "boolean", name: "paused_by_admin", default: false },
    // Deliberately NOT `version: true`: that makes UpdateQueryBuilder append its own
    // `version = version + 1`. Every write bumps it explicitly (see items/repository.ts), so it
    // rises by exactly 1 and the DB CHECK (version >= 1) stays the only other rule.
    version: { type: "integer" },
    imagePath: { type: "text", name: "image_path", nullable: true },
    imageCredit: { type: "text", name: "image_credit", nullable: true },
    publishedAt: { type: "timestamptz", name: "published_at", nullable: true },
    // Clothing attributes (S11): required for category=clothing, NULL size/fit otherwise.
    size: { type: "text", nullable: true },
    fit: { type: "text", nullable: true },
    color: { type: "text", nullable: true },
    material: { type: "text", nullable: true },
    occasion: { type: "text", nullable: true },
    sleeve: { type: "text", nullable: true },
    colorFamily: { type: "text", name: "color_family", nullable: true },
    techFeatures: { type: "text", name: "tech_features", array: true, default: () => "'{}'" },
    createdAt: { type: "timestamptz", name: "created_at", createDate: true },
    // updateDate makes UpdateQueryBuilder add `updated_at = CURRENT_TIMESTAMP` unless the
    // update sets it; repositories always set it to the database `now()` explicitly.
    updatedAt: { type: "timestamptz", name: "updated_at", updateDate: true },
  },
  relations: {
    // Shares the seller_id column with `sellerId`; exists to join the seller in one query.
    seller: { type: "many-to-one", target: "User", joinColumn: { name: "seller_id" }, nullable: false },
  },
});

export const OutboxEventEntity = new EntitySchema<OutboxEventRecord>({
  name: "OutboxEvent",
  tableName: "outbox_events",
  columns: {
    id: { type: "bigint", primary: true, generated: "increment" },
    aggregateType: { type: "text", name: "aggregate_type" },
    aggregateId: { type: "uuid", name: "aggregate_id" },
    eventType: { type: "text", name: "event_type" },
    payload: { type: "jsonb" },
    occurredAt: { type: "timestamptz", name: "occurred_at", createDate: true },
    publishedAt: { type: "timestamptz", name: "published_at", nullable: true },
  },
});

export const IdempotencyKeyEntity = new EntitySchema<IdempotencyKeyRecord>({
  name: "IdempotencyKey",
  tableName: "idempotency_keys",
  columns: {
    userId: { type: "uuid", name: "user_id", primary: true },
    key: { type: "text", primary: true },
    requestFingerprint: { type: "text", name: "request_fingerprint" },
    responseStatus: { type: "integer", name: "response_status" },
    responseBody: { type: "jsonb", name: "response_body" },
    createdAt: { type: "timestamptz", name: "created_at", createDate: true },
  },
});

export const ConversationEntity = new EntitySchema<ConversationRecord>({
  name: "Conversation",
  tableName: "conversations",
  columns: {
    id: { type: "uuid", primary: true, generated: "uuid" },
    itemId: { type: "uuid", name: "item_id" },
    buyerId: { type: "uuid", name: "buyer_id" },
    sellerId: { type: "uuid", name: "seller_id" },
    createdAt: { type: "timestamptz", name: "created_at", createDate: true },
    // Set explicitly to the database now() when a message arrives (no updateDate magic).
    updatedAt: { type: "timestamptz", name: "updated_at" },
    closedAt: { type: "timestamptz", name: "closed_at", nullable: true },
    buyerLastReadId: { type: "bigint", name: "buyer_last_read_id", default: 0 },
    sellerLastReadId: { type: "bigint", name: "seller_last_read_id", default: 0 },
  },
  relations: {
    // Share the *_id columns above; they exist to join the item and both people in one query.
    item: { type: "many-to-one", target: "Item", joinColumn: { name: "item_id" }, nullable: false },
    buyer: { type: "many-to-one", target: "User", joinColumn: { name: "buyer_id" }, nullable: false },
    seller: { type: "many-to-one", target: "User", joinColumn: { name: "seller_id" }, nullable: false },
  },
});

export const MessageEntity = new EntitySchema<MessageRecord>({
  name: "Message",
  tableName: "messages",
  columns: {
    id: { type: "bigint", primary: true, generated: "increment" },
    conversationId: { type: "uuid", name: "conversation_id" },
    senderId: { type: "uuid", name: "sender_id" },
    kind: { type: "text" },
    body: { type: "text", nullable: true },
    meetingPlace: { type: "text", name: "meeting_place", nullable: true },
    meetingAt: { type: "timestamptz", name: "meeting_at", nullable: true },
    meetingStatus: { type: "text", name: "meeting_status", nullable: true },
    createdAt: { type: "timestamptz", name: "created_at", createDate: true },
  },
});

export const entities = [
  UserEntity,
  ItemEntity,
  OutboxEventEntity,
  IdempotencyKeyEntity,
  ConversationEntity,
  MessageEntity,
];
