import { createApp } from "./app.ts";
import { config, jwtSecretWarning } from "./config.ts";
import { createDataSource } from "./db/data-source.ts";
import { reservationSweepMs } from "./events/config.ts";
import { runSweepLoop, sweepDueReservations } from "./events/expiry.ts";

const warning = jwtSecretWarning();
if (warning) console.warn(warning);

const dataSource = createDataSource();
await dataSource.initialize();

const server = createApp(dataSource).listen(config.port, () => {
  console.log(`api listening on :${config.port}`);
});

// Reservations lapse even when the events profile is not running: the API releases the ones
// whose hold has run out. It is safe next to the worker and next to other API instances.
const sweepEveryMs = reservationSweepMs();
const stopSweep = new AbortController();
const sweeping =
  sweepEveryMs > 0
    ? runSweepLoop(() => sweepDueReservations(dataSource), {
        intervalMs: sweepEveryMs,
        signal: stopSweep.signal,
        log: (message) => console.log(`[sweep] ${message}`),
      })
    : Promise.resolve();

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    stopSweep.abort();
    server.close(() => {
      // The sweep stops before the pool closes, so no sweep runs on a destroyed data source.
      void sweeping.finally(() => dataSource.destroy()).finally(() => process.exit(0));
    });
  });
}
