import type { MigrationInterface, QueryRunner } from "typeorm";

// Clothing facets (S11, L14): occasion, sleeve, color family and generic technical features.
// Required for category=clothing, NULL for everything else (tech_features: empty array).
export class ClothingFacets1735100000000 implements MigrationInterface {
  name = "ClothingFacets1735100000000";

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      ALTER TABLE items
        ADD COLUMN occasion      text,
        ADD COLUMN sleeve        text,
        ADD COLUMN color_family  text,
        ADD COLUMN tech_features text[] NOT NULL DEFAULT '{}',
        ADD CONSTRAINT items_occasion_check CHECK
          (occasion IS NULL OR occasion IN ('sea', 'trail', 'ranch', 'city')),
        ADD CONSTRAINT items_sleeve_check CHECK
          (sleeve IS NULL OR sleeve IN ('long', 'short')),
        ADD CONSTRAINT items_color_family_check CHECK
          (color_family IS NULL OR color_family IN ('sea', 'desert', 'sunset', 'neutral')),
        ADD CONSTRAINT items_tech_features_check CHECK
          (tech_features <@ ARRAY['upf50', 'vented', 'quick_dry', 'water_repellent']::text[]),
        ADD CONSTRAINT items_clothing_facets_check CHECK (
          CASE WHEN category = 'clothing'
            THEN occasion IS NOT NULL AND sleeve IS NOT NULL AND color_family IS NOT NULL
            ELSE occasion IS NULL AND sleeve IS NULL AND color_family IS NULL
          END)
    `);

    // Replace the clothing filter index with one that also covers sleeve and occasion.
    await q.query(`DROP INDEX items_published_clothing_idx`);
    await q.query(`
      CREATE INDEX items_published_clothing_idx
        ON items (size, fit, sleeve, occasion, price_cents, id)
        WHERE status = 'published' AND category = 'clothing'
    `);
    await q.query(`
      CREATE INDEX items_published_clothing_color_idx
        ON items (color_family, price_cents, id)
        WHERE status = 'published' AND category = 'clothing'
    `);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP INDEX IF EXISTS items_published_clothing_color_idx`);
    await q.query(`DROP INDEX IF EXISTS items_published_clothing_idx`);
    await q.query(`
      ALTER TABLE items
        DROP CONSTRAINT IF EXISTS items_clothing_facets_check,
        DROP CONSTRAINT IF EXISTS items_tech_features_check,
        DROP CONSTRAINT IF EXISTS items_color_family_check,
        DROP CONSTRAINT IF EXISTS items_sleeve_check,
        DROP CONSTRAINT IF EXISTS items_occasion_check,
        DROP COLUMN IF EXISTS tech_features,
        DROP COLUMN IF EXISTS color_family,
        DROP COLUMN IF EXISTS sleeve,
        DROP COLUMN IF EXISTS occasion
    `);
    await q.query(`
      CREATE INDEX items_published_clothing_idx ON items (size, fit, price_cents, id)
        WHERE status = 'published' AND category = 'clothing'
    `);
  }
}
