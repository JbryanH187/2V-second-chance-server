import amqp, { type ChannelModel, type ConfirmChannel } from "amqplib";
import type { DataSource } from "typeorm";
import type { EventsConfig } from "./config.ts";
import { startExpiryConsumer } from "./expiry.ts";
import { createAmqpPublisher, runRelayLoop, sleep } from "./relay.ts";
import { assertTopology, topologyNames } from "./topology.ts";

// One process runs both the outbox relay and the expiry consumer, each on its own channel of
// one connection. They share the database pool, the broker connection, the reconnect loop and
// the lifecycle; splitting them would double the compose services for no isolation gain, since
// both are tiny and both are useless without the other. Scale by running more processes: the
// relay is SKIP LOCKED-safe and the consumer is idempotent.

/** Connects, wires topology + relay + consumer, and resolves when the connection drops or `signal` aborts. */
async function runOnce(
  dataSource: DataSource,
  config: EventsConfig,
  signal: AbortSignal,
  log: (message: string) => void,
  onReady?: () => void,
): Promise<void> {
  const names = topologyNames(config.reservationTtlMs, config.namespace);
  const connection: ChannelModel = await amqp.connect(config.rabbitmqUrl);
  const closed = new Promise<void>((resolve) => connection.on("close", () => resolve()));
  // Without a listener an 'error' event would crash the process; 'close' follows anyway.
  connection.on("error", (err: Error) => log(`broker connection error: ${err.message}`));
  const stopped = new Promise<void>((resolve) => {
    if (signal.aborted) resolve();
    else signal.addEventListener("abort", () => resolve(), { once: true });
  });
  const stopRelay = new AbortController();
  try {
    const publishChannel: ConfirmChannel = await connection.createConfirmChannel();
    publishChannel.on("error", (err: Error) => log(`publish channel error: ${err.message}`));
    const consumeChannel: ConfirmChannel = await connection.createConfirmChannel();
    consumeChannel.on("error", (err: Error) => log(`consume channel error: ${err.message}`));

    await assertTopology(publishChannel, names, config.reservationTtlMs);
    await startExpiryConsumer(consumeChannel, dataSource, names, {
      maxAttempts: config.maxAttempts,
      retryBaseMs: config.retryBaseMs,
      signal,
      log,
    });
    log(`connected; relaying outbox to ${names.eventsExchange}, reservation TTL ${config.reservationTtlMs} ms`);
    onReady?.();

    const relay = runRelayLoop(dataSource, createAmqpPublisher(publishChannel, names.eventsExchange), {
      batchSize: config.relayBatchSize,
      pollMs: config.relayPollMs,
      signal: stopRelay.signal,
      onError: (err) => log(`relay error: ${err instanceof Error ? err.message : err}`),
    });
    await Promise.race([closed, stopped]);
    stopRelay.abort();
    await relay;
  } finally {
    stopRelay.abort();
    await connection.close().catch(() => undefined);
  }
}

/**
 * Runs the relay + expiry consumer until `signal` aborts, reconnecting with exponential backoff
 * (1 s doubling to 30 s) whenever the broker is unreachable or drops the connection. It never
 * throws for broker problems: an outage only delays events, the API and the database are
 * unaffected.
 */
export async function runEventsWorker(
  dataSource: DataSource,
  config: EventsConfig,
  signal: AbortSignal,
  log: (message: string) => void = () => undefined,
  onReady?: () => void,
): Promise<void> {
  let failures = 0;
  while (!signal.aborted) {
    try {
      await runOnce(dataSource, config, signal, log, () => {
        failures = 0;
        onReady?.();
      });
    } catch (err) {
      failures++;
      log(`broker unavailable: ${err instanceof Error ? err.message : err}`);
    }
    if (signal.aborted) break;
    const delay = Math.min(1000 * 2 ** Math.min(failures, 5), 30_000);
    log(`reconnecting in ${delay} ms`);
    await sleep(delay, signal);
  }
}
