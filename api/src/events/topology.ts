import type { Channel } from "amqplib";

/**
 * Broker topology, in one place:
 *
 *   relevo.events (topic) --item.reserved--> reservations.delay.<ttl>   (no consumers)
 *                                               | message TTL elapses, dead-lettered with key "expire"
 *                                               v
 *   relevo.expiry (direct) --expire--> reservations.expire --(5 failures)--> reservations.expire.dlq
 *
 * The delay queue has no consumer: a message simply sits there for the TTL and RabbitMQ
 * dead-letters it into `reservations.expire`, which is what the worker consumes.
 *
 * The TTL is a queue argument (`x-message-ttl`), and RabbitMQ refuses to re-declare a queue with
 * different arguments (PRECONDITION_FAILED). So the TTL is part of the queue name:
 * `reservations.delay.900000`. Changing RESERVATION_TTL_MS declares a new queue instead of
 * crashing on the old one. Caveat: the old queue stays bound to `item.reserved` and keeps
 * receiving copies until it is deleted (management UI or `rabbitmqctl delete_queue`). Those
 * copies are harmless: the expiry UPDATE only fires once reserved_at + the configured TTL has
 * elapsed on the database clock, so a message from a stale (shorter) queue is skipped and the
 * one from the current queue expires the reservation. A stale queue with a LONGER TTL just
 * delivers after the reservation is gone (no-op). Still wasteful: delete the stale queue after
 * changing the TTL.
 */
export interface TopologyNames {
  eventsExchange: string;
  expiryExchange: string;
  delayQueue: string;
  expireQueue: string;
  deadLetterQueue: string;
  reservedRoutingKey: string;
  expireRoutingKey: string;
}

export function topologyNames(ttlMs: number, namespace = ""): TopologyNames {
  return {
    eventsExchange: `${namespace}relevo.events`,
    expiryExchange: `${namespace}relevo.expiry`,
    delayQueue: `${namespace}reservations.delay.${ttlMs}`,
    expireQueue: `${namespace}reservations.expire`,
    deadLetterQueue: `${namespace}reservations.expire.dlq`,
    reservedRoutingKey: "item.reserved",
    expireRoutingKey: "expire",
  };
}

/** Idempotent: every assert is a no-op when the entity already exists with the same arguments. */
export async function assertTopology(channel: Channel, names: TopologyNames, ttlMs: number): Promise<void> {
  await channel.assertExchange(names.eventsExchange, "topic", { durable: true });
  await channel.assertExchange(names.expiryExchange, "direct", { durable: true });

  await channel.assertQueue(names.expireQueue, { durable: true });
  await channel.bindQueue(names.expireQueue, names.expiryExchange, names.expireRoutingKey);
  await channel.assertQueue(names.deadLetterQueue, { durable: true });

  await channel.assertQueue(names.delayQueue, {
    durable: true,
    arguments: {
      "x-message-ttl": ttlMs,
      "x-dead-letter-exchange": names.expiryExchange,
      "x-dead-letter-routing-key": names.expireRoutingKey,
    },
  });
  await channel.bindQueue(names.delayQueue, names.eventsExchange, names.reservedRoutingKey);
}
