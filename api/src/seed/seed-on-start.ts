import path from "node:path";
import { fileURLToPath } from "node:url";
import type { DataSource } from "typeorm";
import { ItemEntity } from "../db/entities.ts";
import { createDataSource } from "../db/data-source.ts";
import { seedUsers } from "../db/seed-users.ts";
import { seedItems } from "./seed-items.ts";

export interface SeedOnStartResult {
  seeded: boolean;
  items: number;
}

export interface SeedOnStartOptions {
  env?: NodeJS.ProcessEnv;
  /** Repo root that holds tools/catalog and assets/items (see seedItems). */
  root?: string;
}

/**
 * Bootstrap of a clean clone (S10): `docker compose up` migrates, then calls this before the API
 * starts. It never replaces data that is already there:
 *
 * - SEED_ON_START=false (the exact string) disables it completely.
 * - The 4 demo users are upserted on every start (idempotent), so login works after any restart.
 * - The 1,000 items are inserted only when `items` has 0 rows. seedItems deletes the seed users'
 *   items before inserting, so it must never run against a table that has data.
 */
export async function seedIfEmpty(
  dataSource: DataSource,
  options: SeedOnStartOptions = {},
): Promise<SeedOnStartResult> {
  const env = options.env ?? process.env;
  if (env.SEED_ON_START === "false") return { seeded: false, items: 0 };

  await seedUsers(dataSource, env);

  const existing = await dataSource
    .getRepository(ItemEntity)
    .createQueryBuilder("i")
    .getCount();
  if (existing > 0) return { seeded: false, items: 0 };

  const { items } = await seedItems(dataSource, options.root);
  return { seeded: true, items };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const dataSource = createDataSource();
  await dataSource.initialize();
  try {
    const { seeded, items } = await seedIfEmpty(dataSource);
    console.log(
      process.env.SEED_ON_START === "false"
        ? "seed-on-start: disabled (SEED_ON_START=false)"
        : seeded
          ? `seed-on-start: empty database, inserted ${items} items and the demo users`
          : "seed-on-start: items already present, nothing to do (demo users ensured)",
    );
  } finally {
    await dataSource.destroy();
  }
}
