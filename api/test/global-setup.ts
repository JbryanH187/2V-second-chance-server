import { DataSource } from "typeorm";
import { config } from "../src/config.ts";
import { createDataSource } from "../src/db/data-source.ts";

// Runs once before the suite: rebuild the relevo_test schema from scratch so the
// migrations (and their down paths) are exercised against a clean database.
/**
 * The suites sign in and post far more than a person would in a minute, all as the same few users, so the
 * request limits (S5) are lifted for them through the environment the workers inherit. test/rate-limits.test.ts
 * passes its own limits to createApp and covers the real defaults through rateLimitsFromEnv({}).
 */
const LIFTED = ["RATE_LOGIN_MAX", "RATE_UPLOADS_MAX", "RATE_MESSAGES_MAX", "RATE_PROPOSALS_MAX", "RATE_LISTINGS_MAX"];

export default async function setup(): Promise<void> {
  for (const name of LIFTED) process.env[name] ??= "1000000";

  const admin = new DataSource({ type: "postgres", url: config.testDatabaseUrl });
  await admin.initialize();
  try {
    await admin.query("DROP SCHEMA IF EXISTS public CASCADE");
    await admin.query("CREATE SCHEMA public");
  } finally {
    await admin.destroy();
  }

  const dataSource = createDataSource(config.testDatabaseUrl);
  await dataSource.initialize();
  try {
    await dataSource.runMigrations();
  } finally {
    await dataSource.destroy();
  }
}
