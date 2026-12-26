import type { MigrationInterface, QueryRunner } from "typeorm";

// Reservation hold and the buyer/seller chat. Additive only: an older API still runs against
// the same database (it never sets or reads the new column and tables), so there is no CHECK
// on items that ties hold_until to the status. What such an API cannot do is write the hold
// when it reserves, so a trigger fills in the default 15 minutes for it (see below).
export class ConversationsAndHold1736000000000 implements MigrationInterface {
  name = "ConversationsAndHold1736000000000";

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE items ADD COLUMN hold_until timestamptz`);
    // Reservations that exist today get the default 15 minutes counted from when they were made.
    await q.query(`
      UPDATE items SET hold_until = reserved_at + interval '15 minutes' WHERE status = 'reserved'
    `);
    // A writer that does not know hold_until (an older API, a script) still reserves: the hold
    // it did not set becomes reserved_at + 15 minutes. A writer that sets one is left alone: on
    // INSERT any non-NULL hold counts, on UPDATE a hold that changed (the current API always
    // writes a fresh one when it reserves, a stale one from a past reservation is "unchanged").
    await q.query(`
      CREATE FUNCTION items_default_hold() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.status = 'reserved' AND (
             (TG_OP = 'INSERT' AND NEW.hold_until IS NULL)
          OR (TG_OP = 'UPDATE' AND OLD.status <> 'reserved'
              AND NEW.hold_until IS NOT DISTINCT FROM OLD.hold_until)
        ) THEN
          NEW.hold_until := NEW.reserved_at + interval '15 minutes';
        END IF;
        RETURN NEW;
      END
      $$
    `);
    await q.query(`
      CREATE TRIGGER items_default_hold BEFORE INSERT OR UPDATE ON items
        FOR EACH ROW EXECUTE FUNCTION items_default_hold()
    `);
    // The sweep reads only what is reserved and due.
    await q.query(`
      CREATE INDEX items_reserved_hold_idx ON items (hold_until) WHERE status = 'reserved'
    `);

    // One conversation per reservation. updated_at is the last activity (creation or last message).
    await q.query(`
      CREATE TABLE conversations (
        id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        item_id             uuid NOT NULL REFERENCES items (id) ON DELETE CASCADE,
        buyer_id            uuid NOT NULL REFERENCES users (id),
        seller_id           uuid NOT NULL REFERENCES users (id),
        created_at          timestamptz NOT NULL DEFAULT now(),
        updated_at          timestamptz NOT NULL DEFAULT now(),
        closed_at           timestamptz,
        buyer_last_read_id  bigint NOT NULL DEFAULT 0,
        seller_last_read_id bigint NOT NULL DEFAULT 0,
        CONSTRAINT conversations_participants_check CHECK (buyer_id <> seller_id),
        CONSTRAINT conversations_last_read_check CHECK (buyer_last_read_id >= 0 AND seller_last_read_id >= 0)
      )
    `);
    // At most one open conversation per item.
    await q.query(`CREATE UNIQUE INDEX conversations_one_open_uq ON conversations (item_id) WHERE closed_at IS NULL`);
    await q.query(`CREATE INDEX conversations_item_idx ON conversations (item_id)`);
    await q.query(`CREATE INDEX conversations_buyer_idx ON conversations (buyer_id, updated_at DESC)`);
    await q.query(`CREATE INDEX conversations_seller_idx ON conversations (seller_id, updated_at DESC)`);

    await q.query(`
      CREATE TABLE messages (
        id              bigserial PRIMARY KEY,
        conversation_id uuid NOT NULL REFERENCES conversations (id) ON DELETE CASCADE,
        sender_id       uuid NOT NULL REFERENCES users (id),
        kind            text NOT NULL,
        body            text,
        meeting_place   text,
        meeting_at      timestamptz,
        meeting_status  text,
        created_at      timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT messages_kind_check CHECK (kind IN ('text', 'meeting')),
        CONSTRAINT messages_shape_check CHECK (
          CASE kind
            WHEN 'text' THEN
              body IS NOT NULL AND char_length(body) BETWEEN 1 AND 500
              AND meeting_place IS NULL AND meeting_at IS NULL AND meeting_status IS NULL
            ELSE
              body IS NULL
              AND meeting_place IS NOT NULL AND char_length(meeting_place) BETWEEN 3 AND 80
              AND meeting_at IS NOT NULL
              AND meeting_status IN ('proposed', 'accepted', 'superseded')
          END)
      )
    `);
    // Paging (id > after), last message and unread counts all walk one conversation in id order.
    await q.query(`CREATE INDEX messages_conversation_idx ON messages (conversation_id, id)`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE IF EXISTS messages`);
    await q.query(`DROP TABLE IF EXISTS conversations`);
    await q.query(`DROP TRIGGER IF EXISTS items_default_hold ON items`);
    await q.query(`DROP FUNCTION IF EXISTS items_default_hold()`);
    await q.query(`DROP INDEX IF EXISTS items_reserved_hold_idx`);
    await q.query(`ALTER TABLE items DROP COLUMN IF EXISTS hold_until`);
  }
}
