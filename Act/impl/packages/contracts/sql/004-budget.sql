CREATE TABLE budget_account_new (
 id TEXT PRIMARY KEY, scope TEXT NOT NULL, owner_id TEXT NOT NULL,
 unit TEXT NOT NULL CHECK(unit IN ('input_tokens','output_tokens','tool_calls')),
 allocated INTEGER NOT NULL, spent INTEGER NOT NULL DEFAULT 0,
 CHECK(typeof(allocated)='integer' AND typeof(spent)='integer' AND spent>=0 AND spent<=allocated),
 UNIQUE(owner_id,unit)
);
INSERT INTO budget_account_new SELECT id,scope,owner_id,unit,allocated,spent FROM budget_account;
DROP TABLE budget_account;
ALTER TABLE budget_account_new RENAME TO budget_account;
CREATE VIEW account_available AS
 SELECT a.id AS account_id,a.allocated-a.spent-
 IFNULL(SUM(CASE WHEN r.state='reserved' THEN r.amount END),0) AS available
 FROM budget_account a LEFT JOIN reservation r ON r.account_id=a.id GROUP BY a.id;
CREATE TRIGGER reservation_initial_state BEFORE INSERT ON reservation
WHEN NEW.state<>'reserved' OR typeof(NEW.amount)<>'integer'
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:reservation-initial-state-or-amount'); END;
CREATE TRIGGER reservation_guard BEFORE INSERT ON reservation
WHEN (SELECT available FROM account_available WHERE account_id=NEW.account_id)<NEW.amount
BEGIN SELECT RAISE(ABORT,'E_BUDGET_EXHAUSTED:hold-exceeds-available'); END;
CREATE TRIGGER reservation_identity_immutable BEFORE UPDATE ON reservation
WHEN NEW.id IS NOT OLD.id OR NEW.amount IS NOT OLD.amount OR NEW.account_id IS NOT OLD.account_id
 OR NEW.task_id IS NOT OLD.task_id OR NEW.group_id IS NOT OLD.group_id
 OR NEW.request_id IS NOT OLD.request_id OR NEW.created_at IS NOT OLD.created_at
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:reservation-identity'); END;
CREATE TRIGGER reservation_forward_only BEFORE UPDATE OF state ON reservation
WHEN NEW.state IS NOT OLD.state AND
 NOT(OLD.state='reserved' AND NEW.state IN ('settled','released'))
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:reservation-terminal'); END;
CREATE TRIGGER reservation_no_delete BEFORE DELETE ON reservation
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:reservation-no-delete'); END;
CREATE TRIGGER account_identity_immutable BEFORE UPDATE ON budget_account
WHEN NEW.id IS NOT OLD.id OR NEW.scope IS NOT OLD.scope OR NEW.owner_id IS NOT OLD.owner_id OR NEW.unit IS NOT OLD.unit
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:account-identity'); END;
CREATE TRIGGER account_spent_monotone BEFORE UPDATE OF spent ON budget_account
WHEN NEW.spent<OLD.spent
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:spent-cannot-reset'); END;
CREATE TRIGGER account_no_delete BEFORE DELETE ON budget_account
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:account-no-delete'); END;
CREATE TRIGGER account_update_guard BEFORE UPDATE OF spent,allocated ON budget_account
WHEN NEW.spent+(SELECT IFNULL(SUM(amount),0) FROM reservation WHERE account_id=NEW.id AND state='reserved')>NEW.allocated
BEGIN SELECT RAISE(ABORT,'E_BUDGET_EXHAUSTED:account-overcommit'); END;
