import type { MigrationInterface, QueryRunner } from "typeorm";

export class InitialSchema1735000000000 implements MigrationInterface {
  name = "InitialSchema1735000000000";

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`CREATE EXTENSION IF NOT EXISTS pg_trgm`);
    await q.query(`CREATE EXTENSION IF NOT EXISTS unaccent`);

    // unaccent() is only STABLE, so it cannot be used in generated columns or index
    // expressions. Pinning the dictionary makes the wrapper safely IMMUTABLE.
    await q.query(`
      CREATE FUNCTION f_unaccent(text) RETURNS text
        LANGUAGE sql IMMUTABLE PARALLEL SAFE STRICT
        AS $$ SELECT public.unaccent('public.unaccent'::regdictionary, $1) $$
    `);

    await q.query(`
      CREATE TABLE users (
        id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        username      text NOT NULL,
        display_name  text NOT NULL,
        password_hash text NOT NULL,
        role          text NOT NULL,
        city          text NOT NULL,
        created_at    timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT users_role_check CHECK (role IN ('admin', 'user')),
        CONSTRAINT users_username_check CHECK (char_length(username) BETWEEN 1 AND 50)
      )
    `);
    await q.query(`CREATE UNIQUE INDEX users_username_lower_uq ON users (lower(username))`);

    await q.query(`
      CREATE TABLE items (
        id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        seller_id            uuid NOT NULL REFERENCES users (id),
        title                text NOT NULL,
        description          text NOT NULL DEFAULT '',
        category             text NOT NULL,
        brand                text NOT NULL,
        model                text NOT NULL,
        condition            text NOT NULL,
        price_cents          integer NOT NULL,
        original_price_cents integer,
        currency             text NOT NULL DEFAULT 'MXN',
        city                 text NOT NULL,
        status               text NOT NULL DEFAULT 'draft',
        reserved_by          uuid REFERENCES users (id),
        reserved_at          timestamptz,
        version              integer NOT NULL DEFAULT 1,
        image_path           text,
        image_credit         text,
        published_at         timestamptz,
        size                 text,
        fit                  text,
        color                text,
        material             text,
        created_at           timestamptz NOT NULL DEFAULT now(),
        updated_at           timestamptz NOT NULL DEFAULT now(),
        search_vector        tsvector GENERATED ALWAYS AS (
          setweight(to_tsvector('spanish', f_unaccent(coalesce(title, ''))), 'A') ||
          setweight(to_tsvector('spanish', f_unaccent(coalesce(brand, '') || ' ' || coalesce(model, ''))), 'A') ||
          setweight(to_tsvector('spanish', f_unaccent(coalesce(color, '') || ' ' || coalesce(material, ''))), 'B') ||
          setweight(to_tsvector('spanish', f_unaccent(coalesce(description, ''))), 'C')
        ) STORED,
        CONSTRAINT items_title_check CHECK (char_length(title) BETWEEN 3 AND 120),
        CONSTRAINT items_description_check CHECK (char_length(description) <= 4000),
        CONSTRAINT items_category_check CHECK (category IN
          ('phones', 'laptops', 'tablets', 'consoles', 'audio', 'cameras', 'wearables', 'appliances',
           'clothing')),
        CONSTRAINT items_condition_check CHECK (condition IN ('like_new', 'very_good', 'good')),
        CONSTRAINT items_price_check CHECK (price_cents > 0),
        CONSTRAINT items_original_price_check CHECK
          (original_price_cents IS NULL OR original_price_cents >= price_cents),
        CONSTRAINT items_status_check CHECK
          (status IN ('draft', 'published', 'paused', 'reserved', 'sold')),
        CONSTRAINT items_reserved_consistency_check CHECK
          ((status = 'reserved') = (reserved_by IS NOT NULL)),
        CONSTRAINT items_version_check CHECK (version >= 1),
        -- paused/sold items may keep their published_at, so only published requires it.
        CONSTRAINT items_published_at_check CHECK (status <> 'published' OR published_at IS NOT NULL),
        CONSTRAINT items_reserved_at_check CHECK (status <> 'reserved' OR reserved_at IS NOT NULL),
        CONSTRAINT items_size_check CHECK (size IS NULL OR size IN ('XS', 'S', 'M', 'L', 'XL', 'XXL')),
        CONSTRAINT items_fit_check CHECK (fit IS NULL OR fit IN ('men', 'women', 'unisex')),
        CONSTRAINT items_clothing_attrs_check CHECK (
          CASE WHEN category = 'clothing'
            THEN size IS NOT NULL AND fit IS NOT NULL AND color IS NOT NULL AND material IS NOT NULL
            ELSE size IS NULL AND fit IS NULL
          END)
      )
    `);

    // Full-text search (accent-insensitive, Spanish stemming).
    await q.query(`CREATE INDEX items_search_vector_gin ON items USING gin (search_vector)`);
    // Typo-tolerant fallback.
    await q.query(`
      CREATE INDEX items_trgm_gin ON items
        USING gin (f_unaccent(lower(title || ' ' || brand || ' ' || model)) gin_trgm_ops)
    `);
    // Public catalog keyset feed: newest first, stable tie-break on id.
    await q.query(`
      CREATE INDEX items_published_feed_idx ON items (published_at DESC, id DESC)
        WHERE status = 'published'
    `);
    // Category + price filters / price ordering over the public catalog.
    await q.query(`
      CREATE INDEX items_published_category_price_idx ON items (category, price_cents, id)
        WHERE status = 'published'
    `);
    // Clothing filters (size + fit), price-ordered.
    await q.query(`
      CREATE INDEX items_published_clothing_idx ON items (size, fit, price_cents, id)
        WHERE status = 'published' AND category = 'clothing'
    `);
    // "My items".
    await q.query(`CREATE INDEX items_seller_created_idx ON items (seller_id, created_at DESC)`);

    await q.query(`
      CREATE TABLE outbox_events (
        id             bigserial PRIMARY KEY,
        aggregate_type text NOT NULL,
        aggregate_id   uuid NOT NULL,
        event_type     text NOT NULL,
        payload        jsonb NOT NULL,
        occurred_at    timestamptz NOT NULL DEFAULT now(),
        published_at   timestamptz
      )
    `);
    await q.query(`
      CREATE INDEX outbox_events_unpublished_idx ON outbox_events (id)
        WHERE published_at IS NULL
    `);

    await q.query(`
      CREATE TABLE idempotency_keys (
        user_id             uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
        key                 text NOT NULL,
        request_fingerprint text NOT NULL,
        response_status     integer NOT NULL,
        response_body       jsonb NOT NULL,
        created_at          timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (user_id, key)
      )
    `);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE IF EXISTS idempotency_keys`);
    await q.query(`DROP TABLE IF EXISTS outbox_events`);
    await q.query(`DROP TABLE IF EXISTS items`);
    await q.query(`DROP TABLE IF EXISTS users`);
    await q.query(`DROP FUNCTION IF EXISTS f_unaccent(text)`);
    // pg_trgm and unaccent stay installed: other objects may depend on them.
  }
}
