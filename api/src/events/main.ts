import { createDataSource } from "../db/data-source.ts";
import { loadEventsConfig } from "./config.ts";
import { runEventsWorker } from "./worker.ts";

// Entry point of `npm run events`: a separate process from the API, so a broker outage or a
// crash here can never take the API down.

const config = loadEventsConfig();
const log = (message: string) => console.log(`[events] ${new Date().toISOString()} ${message}`);

const dataSource = createDataSource();
await dataSource.initialize();

const abort = new AbortController();
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    log(`${signal}: shutting down`);
    abort.abort();
  });
}

await runEventsWorker(dataSource, config, abort.signal, log);
await dataSource.destroy();
log("stopped");
