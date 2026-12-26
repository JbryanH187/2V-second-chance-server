import type { ItemRecord } from "../db/entities.ts";

const iso = (d: Date | null) => (d ? d.toISOString() : null);

export interface ItemViewerFields {
  /** Present only when the request is authenticated. */
  reservedByMe?: boolean;
  /** Present only for the seller and the buyer of an active reservation. */
  reservedBy?: string;
  /** Same two people: when the reservation lapses (reserved_at + TTL, or the meeting + 2 h). */
  holdUntil?: string | null;
  /** Same two people, when the reservation has an open conversation. */
  conversationId?: string;
}

export type ItemDto = ReturnType<typeof baseDto> & ItemViewerFields;

/**
 * Item shape. Without a viewer (outbox payloads, create/update responses) it carries no
 * reservation identity. With a viewer it adds `reservedByMe`, and `reservedBy` only for the
 * two participants of a reservation (the seller and the buyer): never for anyone else.
 */
function baseDto(r: ItemRecord) {
  return {
    id: r.id,
    sellerId: r.sellerId,
    title: r.title,
    description: r.description,
    category: r.category,
    brand: r.brand,
    model: r.model,
    condition: r.condition,
    priceCents: r.priceCents,
    originalPriceCents: r.originalPriceCents,
    currency: r.currency,
    city: r.city,
    status: r.status,
    reservedAt: iso(r.reservedAt),
    version: r.version,
    imagePath: r.imagePath,
    imageCredit: r.imageCredit,
    publishedAt: iso(r.publishedAt),
    size: r.size,
    fit: r.fit,
    color: r.color,
    material: r.material,
    occasion: r.occasion,
    sleeve: r.sleeve,
    colorFamily: r.colorFamily,
    techFeatures: r.techFeatures,
    createdAt: iso(r.createdAt),
    updatedAt: iso(r.updatedAt),
    // Only when true, and only on a paused item: its owner and the admins are the ones who can read it.
    ...(r.pausedByAdmin ? { pausedByAdmin: true } : {}),
  };
}

export function toItemDto(r: ItemRecord, viewerId?: string | null): ItemDto {
  const base = baseDto(r);
  if (!viewerId) return base;
  const reservedByMe = r.reservedBy !== null && r.reservedBy === viewerId;
  const participant = reservedByMe || r.sellerId === viewerId;
  return r.reservedBy !== null && participant
    ? { ...base, reservedByMe, reservedBy: r.reservedBy, holdUntil: iso(r.holdUntil) }
    : { ...base, reservedByMe };
}

