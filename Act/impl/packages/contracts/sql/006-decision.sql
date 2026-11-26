CREATE TABLE decision_new (
 id TEXT PRIMARY KEY, origin TEXT NOT NULL CHECK(origin IN ('router','control','system')),
 attempt_id TEXT REFERENCES batch_attempt(id), command_id TEXT REFERENCES command(id),
 actor_kind TEXT NOT NULL, actor_id TEXT NOT NULL, outcome TEXT NOT NULL,
 reasons_json TEXT NOT NULL, created_at TEXT NOT NULL,
 CHECK((origin='router')=(attempt_id IS NOT NULL))
);
INSERT INTO decision_new
SELECT id,'router',attempt_id,NULL,actor_kind,actor_id,outcome,reasons_json,created_at FROM decision;
DROP TABLE decision;
ALTER TABLE decision_new RENAME TO decision;
ALTER TABLE trigger ADD COLUMN disposition_version INTEGER NOT NULL DEFAULT 0 CHECK(disposition_version>=0);

CREATE TRIGGER trigger_initial_state BEFORE INSERT ON trigger
WHEN NEW.disposition<>'pending' OR NEW.disposition_version<>0 OR NEW.credit_consumed<>0
 OR NEW.correction_count<>0 OR NEW.omitted_count<>0
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:trigger-initial-state'); END;

CREATE TRIGGER trigger_identity_immutable BEFORE UPDATE ON trigger
WHEN NEW.id IS NOT OLD.id OR NEW.event_id IS NOT OLD.event_id
 OR NEW.thread_id IS NOT OLD.thread_id OR NEW.request_unit_id IS NOT OLD.request_unit_id
 OR NEW.admission_request_id IS NOT OLD.admission_request_id OR NEW.admitted_at IS NOT OLD.admitted_at
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:trigger-identity'); END;


CREATE TRIGGER trigger_transition_guard BEFORE UPDATE ON trigger
WHEN typeof(NEW.disposition_version)<>'integer' OR NEW.disposition_version>9007199254740991
 OR (NEW.disposition IS OLD.disposition AND NEW.disposition_version IS NOT OLD.disposition_version)
 OR (NEW.disposition IS NOT OLD.disposition AND (
   NEW.disposition_version<>OLD.disposition_version+1
   OR NOT ((OLD.disposition='pending' AND NEW.disposition IN ('accepted','ignored','stopped','unavailable'))
        OR (OLD.disposition='unavailable' AND NEW.disposition='pending'))))
BEGIN SELECT RAISE(ABORT,'E_DECISION_CONFLICT:trigger-transition'); END;

CREATE TRIGGER trigger_counters_monotone BEFORE UPDATE ON trigger
WHEN NEW.credit_consumed<OLD.credit_consumed
 OR typeof(NEW.correction_count)<>'integer' OR NEW.correction_count<OLD.correction_count
 OR typeof(NEW.omitted_count)<>'integer' OR NEW.omitted_count<OLD.omitted_count
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:trigger-counter-reset'); END;

CREATE TRIGGER trigger_no_delete BEFORE DELETE ON trigger
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:trigger-no-delete'); END;
