CREATE TABLE admission_request_new (
  id TEXT PRIMARY KEY, request_unit_id TEXT NOT NULL REFERENCES request_unit(id),
  task_kind TEXT NOT NULL, origin_event_id TEXT NOT NULL REFERENCES event(id),
  payload_digest TEXT NOT NULL, merged_into_id TEXT, created_at TEXT NOT NULL,
  UNIQUE(request_unit_id, origin_event_id)
);
INSERT INTO admission_request_new
SELECT ar.id, ar.request_unit_id, ar.task_kind,
       (SELECT MIN(t.event_id) FROM trigger t WHERE t.admission_request_id=ar.id),
       ar.intent_digest, NULL, ar.created_at FROM admission_request ar;
DROP TABLE admission_request;
ALTER TABLE admission_request_new RENAME TO admission_request;

CREATE TRIGGER space_capacity_initialize AFTER INSERT ON space BEGIN
  INSERT INTO space_capacity(space_id) VALUES(NEW.id);
END;
CREATE TRIGGER task_space_limit_ins BEFORE INSERT ON task
WHEN NEW.closed_at IS NULL AND
 (SELECT COUNT(*) FROM task WHERE space_id=NEW.space_id AND closed_at IS NULL)
 >= COALESCE((SELECT open_limit FROM space_capacity WHERE space_id=NEW.space_id),0)
BEGIN SELECT RAISE(ABORT,'E_ADMISSION_LIMIT:space-open-cap'); END;
CREATE TRIGGER capacity_limit_update BEFORE UPDATE OF open_limit ON space_capacity
WHEN NEW.open_limit < (SELECT COUNT(*) FROM task WHERE space_id=NEW.space_id AND closed_at IS NULL)
BEGIN SELECT RAISE(ABORT,'E_ADMISSION_LIMIT:capacity-below-usage'); END;
CREATE TRIGGER capacity_identity_immutable BEFORE UPDATE OF space_id ON space_capacity
WHEN NEW.space_id IS NOT OLD.space_id
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:capacity-identity'); END;
CREATE TRIGGER capacity_no_delete BEFORE DELETE ON space_capacity
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:capacity-no-delete'); END;
CREATE TRIGGER task_family_limit_ins BEFORE INSERT ON task
WHEN (SELECT COUNT(*) FROM task WHERE root_task_id=NEW.root_task_id)>=16
BEGIN SELECT RAISE(ABORT,'E_ADMISSION_LIMIT:family-cap'); END;
CREATE TRIGGER task_identity_immutable BEFORE UPDATE ON task
WHEN NEW.id IS NOT OLD.id OR NEW.space_id IS NOT OLD.space_id
 OR NEW.root_task_id IS NOT OLD.root_task_id OR NEW.parent_task_id IS NOT OLD.parent_task_id
 OR NEW.credit_trigger_id IS NOT OLD.credit_trigger_id OR NEW.batch_id IS NOT OLD.batch_id
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:task-identity'); END;
CREATE TRIGGER task_no_delete BEFORE DELETE ON task
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:task-no-delete'); END;

CREATE TRIGGER task_close_shape_ins BEFORE INSERT ON task
WHEN (NEW.closed_at IS NULL) <> (NEW.closure IS NULL)
 OR (NEW.closure IS NOT NULL AND NEW.closure NOT IN ('succeeded','failed','cancelled'))
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:closure-shape'); END;
CREATE TRIGGER task_close_shape_upd BEFORE UPDATE ON task
WHEN (NEW.closed_at IS NULL) <> (NEW.closure IS NULL)
 OR (NEW.closure IS NOT NULL AND NEW.closure NOT IN ('succeeded','failed','cancelled'))
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:closure-shape'); END;

CREATE TRIGGER task_success_insert BEFORE INSERT ON task
WHEN NEW.closure='succeeded'
BEGIN SELECT RAISE(ABORT,'E_CLOSE_NOT_JUSTIFIED:success-insert'); END;
CREATE TRIGGER task_success_update BEFORE UPDATE ON task
WHEN NEW.closure='succeeded' AND NOT EXISTS (
 SELECT 1 FROM acceptance a WHERE a.task_id=NEW.id AND a.task_revision=NEW.revision
 AND a.criteria_revision=NEW.criteria_revision AND a.initial_input_set_digest=NEW.initial_input_set_digest)
BEGIN SELECT RAISE(ABORT,'E_CLOSE_NOT_JUSTIFIED:acceptance-missing'); END;

CREATE TRIGGER task_terminal_immutable BEFORE UPDATE ON task
WHEN OLD.closed_at IS NOT NULL AND (
 NEW.kind IS NOT OLD.kind OR NEW.objective IS NOT OLD.objective OR NEW.revision IS NOT OLD.revision
 OR NEW.acceptance_criteria_ref IS NOT OLD.acceptance_criteria_ref
 OR NEW.criteria_revision IS NOT OLD.criteria_revision
 OR NEW.initial_input_set_digest IS NOT OLD.initial_input_set_digest
 OR NEW.closure IS NOT OLD.closure OR NEW.closed_at IS NOT OLD.closed_at
 OR NEW.control_mode IS NOT OLD.control_mode OR NEW.deadline_at IS NOT OLD.deadline_at
 OR NEW.created_at IS NOT OLD.created_at)
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:closed-task-frozen'); END;
CREATE TRIGGER acceptance_no_update BEFORE UPDATE ON acceptance
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:acceptance-append-only'); END;
CREATE TRIGGER acceptance_no_delete BEFORE DELETE ON acceptance
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:acceptance-append-only'); END;
