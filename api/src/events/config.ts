// Configuration of the events process (relay + expiry consumer). Dev defaults only:
// the repo carries no dotenv files (L8), so everything comes from process.env with fallbacks.

export interface EventsConfig {
  rabbitmqUrl: string;
  /** How long a reservation lives before it is expired. Part of the delay queue's name. */
  reservationTtlMs: number;
  /** Prefix of every exchange/queue name. Empty in production; tests use a random one. */
  namespace: string;
  /** Idle poll interval of the outbox relay. */
  relayPollMs: number;
  /** Rows the relay claims per transaction. */
  relayBatchSize: number;
  /** Failed processing attempts before a message goes to the DLQ. */
  maxAttempts: number;
  /** Base of the exponential backoff between retries of a failed message. */
  retryBaseMs: number;
}

export const DEFAULT_RESERVATION_TTL_MS = 900_000; // 15 minutes
export const DEFAULT_RESERVATION_SWEEP_MS = 15_000;

function integer(name: string, raw: string | undefined, fallback: number, min: number): number {
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > 2_147_483_647) {
    throw new Error(`${name} must be ${min > 0 ? "a positive" : "a non-negative"} integer (at most 2147483647), got "${raw}"`);
  }
  return value;
}
const positiveInt = (name: string, raw: string | undefined, fallback: number) => integer(name, raw, fallback, 1);

/**
 * How long a reservation lives without a meeting agreed. The one definition: the API sets
 * items.hold_until with it and the events process names its delay queue after it.
 */
export function reservationTtlMs(env: NodeJS.ProcessEnv = process.env): number {
  return positiveInt("RESERVATION_TTL_MS", env.RESERVATION_TTL_MS, DEFAULT_RESERVATION_TTL_MS);
}

/** Interval of the API's sweep of due reservations; 0 turns the sweep off. */
export function reservationSweepMs(env: NodeJS.ProcessEnv = process.env): number {
  return integer("RESERVATION_SWEEP_MS", env.RESERVATION_SWEEP_MS, DEFAULT_RESERVATION_SWEEP_MS, 0);
}

export function loadEventsConfig(env: NodeJS.ProcessEnv = process.env): EventsConfig {
  return {
    rabbitmqUrl: env.RABBITMQ_URL || "amqp://guest:guest@localhost:5672",
    reservationTtlMs: reservationTtlMs(env),
    namespace: env.EVENTS_NAMESPACE ?? "",
    relayPollMs: positiveInt("EVENTS_POLL_MS", env.EVENTS_POLL_MS, 500),
    relayBatchSize: positiveInt("EVENTS_BATCH_SIZE", env.EVENTS_BATCH_SIZE, 100),
    maxAttempts: positiveInt("EVENTS_MAX_ATTEMPTS", env.EVENTS_MAX_ATTEMPTS, 5),
    retryBaseMs: positiveInt("EVENTS_RETRY_BASE_MS", env.EVENTS_RETRY_BASE_MS, 1000),
  };
}
