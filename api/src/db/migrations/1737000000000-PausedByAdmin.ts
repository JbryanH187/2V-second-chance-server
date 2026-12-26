import type { MigrationInterface, QueryRunner } from "typeorm";

// Who paused a listing matters: what an admin took down is not the owner's to publish again.
// Listings paused before this migration count as paused by their owner (it was never recorded).
export class PausedByAdmin1737000000000 implements MigrationInterface {
  name = "PausedByAdmin1737000000000";

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE items ADD COLUMN paused_by_admin boolean NOT NULL DEFAULT false`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE items DROP COLUMN paused_by_admin`);
  }
}
