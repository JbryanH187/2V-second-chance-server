import { createDataSource } from "./data-source.ts";

const dataSource = createDataSource();
await dataSource.initialize();
try {
  const executed = await dataSource.runMigrations();
  console.log(`migrations: ${executed.length} applied`);
} finally {
  await dataSource.destroy();
}
