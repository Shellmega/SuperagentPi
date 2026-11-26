CREATE TABLE command (
 id TEXT PRIMARY KEY, kind TEXT NOT NULL, space_id TEXT NOT NULL REFERENCES space(id),
 actor_ref TEXT NOT NULL, origin_run_id TEXT, batch_id TEXT REFERENCES router_batch(id),
 attempt_id TEXT REFERENCES batch_attempt(id), expected_json TEXT NOT NULL,
 request_digest TEXT NOT NULL, payload_json TEXT NOT NULL, created_at TEXT NOT NULL, completed_at TEXT,
 CHECK((kind='submit_attempt' AND batch_id IS NOT NULL AND attempt_id IS NOT NULL)
 OR (kind IN ('close','archive','reopen_trigger') AND batch_id IS NULL AND attempt_id IS NULL))
);
CREATE TABLE command_item (
 command_id TEXT NOT NULL REFERENCES command(id), item_key TEXT NOT NULL,
 item_index INTEGER NOT NULL CHECK(item_index>=0), state TEXT NOT NULL CHECK(state IN ('applied','rejected','blocked')),
 receipt_json TEXT NOT NULL, created_at TEXT NOT NULL,
 PRIMARY KEY(command_id,item_key), UNIQUE(command_id,item_index)
);
CREATE TRIGGER command_payload_immutable BEFORE UPDATE ON command
WHEN NEW.id IS NOT OLD.id OR NEW.kind IS NOT OLD.kind OR NEW.space_id IS NOT OLD.space_id
 OR NEW.actor_ref IS NOT OLD.actor_ref OR NEW.origin_run_id IS NOT OLD.origin_run_id
 OR NEW.batch_id IS NOT OLD.batch_id OR NEW.attempt_id IS NOT OLD.attempt_id
 OR NEW.expected_json IS NOT OLD.expected_json OR NEW.request_digest IS NOT OLD.request_digest
 OR NEW.payload_json IS NOT OLD.payload_json OR NEW.created_at IS NOT OLD.created_at
 OR (OLD.completed_at IS NOT NULL AND NEW.completed_at IS NOT OLD.completed_at)
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:command-immutable'); END;
CREATE TRIGGER command_item_no_update BEFORE UPDATE ON command_item
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:receipt-immutable'); END;
CREATE TRIGGER command_item_no_delete BEFORE DELETE ON command_item
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:receipt-immutable'); END;
ALTER TABLE batch_attempt ADD COLUMN owner_run_id TEXT;
ALTER TABLE batch_attempt ADD COLUMN owner_epoch INTEGER NOT NULL DEFAULT 0 CHECK(owner_epoch>=0);
