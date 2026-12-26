import "reflect-metadata";
import path from "node:path";
import { DataSource } from "typeorm";
import { config } from "../config.ts";
import { entities } from "./entities.ts";

export function createDataSource(url: string = config.databaseUrl): DataSource {
  return new DataSource({
    type: "postgres",
    url,
    // Entities are defined with EntitySchema (no decorators). The schema comes from
    // migrations; synchronize stays off.
    entities,
    synchronize: false,
    migrations: [path.join(import.meta.dirname, "migrations", "*.{ts,js}")],
  });
}
