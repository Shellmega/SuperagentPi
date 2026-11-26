CREATE TABLE space_router_thread (
 space_id TEXT PRIMARY KEY NOT NULL REFERENCES space(id),
 thread_id TEXT NOT NULL UNIQUE REFERENCES thread(id), created_at TEXT NOT NULL
) STRICT;
CREATE TRIGGER sr_thread_scope BEFORE INSERT ON space_router_thread
WHEN NOT EXISTS(SELECT 1 FROM thread WHERE id=NEW.thread_id AND space_id=NEW.space_id)
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:default-thread-scope'); END;

CREATE TEMP TABLE e0_router_seed(space_id TEXT PRIMARY KEY, thread_id TEXT UNIQUE);
INSERT INTO e0_router_seed SELECT id,'router-'||lower(hex(randomblob(16))) FROM space;
INSERT INTO thread(id,space_id,topic,created_at)
 SELECT r.thread_id,s.id,'Router',s.created_at FROM space s JOIN e0_router_seed r ON r.space_id=s.id;
INSERT INTO space_router_thread SELECT s.id,r.thread_id,s.created_at FROM space s JOIN e0_router_seed r ON r.space_id=s.id;
DROP TABLE e0_router_seed;

CREATE TABLE space_service_account (
 space_id TEXT NOT NULL REFERENCES space(id),
 unit TEXT NOT NULL CHECK(unit IN ('input_tokens','output_tokens','tool_calls')),
 allocated INTEGER NOT NULL DEFAULT 0 CHECK(allocated BETWEEN 0 AND 9007199254740991),
 revision INTEGER NOT NULL DEFAULT 1 CHECK(revision>=1), authorization_ref TEXT NOT NULL,
 PRIMARY KEY(space_id,unit)
) STRICT;
INSERT INTO space_service_account(space_id,unit,authorization_ref)
 SELECT id,u.unit,'migration:zero' FROM space CROSS JOIN
 (SELECT 'input_tokens' AS unit UNION ALL SELECT 'output_tokens' UNION ALL SELECT 'tool_calls') u;
CREATE TABLE service_activity (
 id TEXT PRIMARY KEY NOT NULL, space_id TEXT NOT NULL REFERENCES space(id),
 thread_id TEXT NOT NULL REFERENCES thread(id),
 kind TEXT NOT NULL CHECK(kind IN ('router_chat','router_routing','channel_observation','design_consultation')),
 policy_version INTEGER NOT NULL CHECK(policy_version>=0),
 owner_epoch INTEGER NOT NULL DEFAULT 0 CHECK(owner_epoch>=0),
 source_ref TEXT NOT NULL, related_task_id TEXT REFERENCES task(id),
 deadline_at TEXT NOT NULL, created_at TEXT NOT NULL
) STRICT;
CREATE TRIGGER sa_scope BEFORE INSERT ON service_activity
WHEN NOT EXISTS(SELECT 1 FROM thread WHERE id=NEW.thread_id AND space_id=NEW.space_id)
 OR (NEW.related_task_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM task WHERE id=NEW.related_task_id AND space_id=NEW.space_id))
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:service-owner'); END;
CREATE TABLE service_run (
 id TEXT PRIMARY KEY NOT NULL, activity_id TEXT NOT NULL REFERENCES service_activity(id),
 owner_epoch INTEGER NOT NULL CHECK(owner_epoch>=0),
 session_id TEXT NOT NULL UNIQUE, role TEXT NOT NULL CHECK(role IN ('router','advisor')),
 model_profile_id TEXT NOT NULL, model_profile_version INTEGER NOT NULL CHECK(model_profile_version>=1),
 history_mode TEXT NOT NULL CHECK(history_mode='fresh'), created_at TEXT NOT NULL,
 UNIQUE(activity_id,owner_epoch)
) STRICT;
CREATE TABLE service_run_fact (
 run_id TEXT NOT NULL REFERENCES service_run(id), version INTEGER NOT NULL CHECK(version>=1),
 state TEXT NOT NULL CHECK(state IN ('ready','stopping','unknown','stopped')),
 evidence_kind TEXT NOT NULL CHECK(evidence_kind IN ('handshake','stop_request','supervision_lost','exit_observed','reconciled_alive','reconciled_dead')),
 evidence_ref TEXT NOT NULL, observed_at TEXT NOT NULL,
 PRIMARY KEY(run_id,version)
) STRICT;
CREATE TABLE service_run_process (
 run_id TEXT PRIMARY KEY NOT NULL REFERENCES service_run(id), pid INTEGER NOT NULL CHECK(pid>0),
 process_created_at TEXT NOT NULL, boot_id TEXT NOT NULL, handshake_nonce TEXT NOT NULL UNIQUE
) STRICT;
CREATE VIEW service_run_current AS SELECT r.*,
 COALESCE((SELECT f.state FROM service_run_fact f WHERE f.run_id=r.id ORDER BY version DESC LIMIT 1),'starting') AS state,
 COALESCE((SELECT MAX(version) FROM service_run_fact f WHERE f.run_id=r.id),0) AS version FROM service_run r;
CREATE TRIGGER sr_binding BEFORE INSERT ON service_run
WHEN NOT EXISTS(SELECT 1 FROM service_activity a WHERE a.id=NEW.activity_id
 AND a.owner_epoch=NEW.owner_epoch AND a.kind<>'router_routing'
 AND ((a.kind='design_consultation')=(NEW.role='advisor')))
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:service-run-binding'); END;
CREATE TRIGGER sr_transition BEFORE INSERT ON service_run_fact
WHEN (NEW.state='ready' AND NOT EXISTS(SELECT 1 FROM service_run_process WHERE run_id=NEW.run_id))
 OR NOT EXISTS(SELECT 1 FROM service_run_current r WHERE r.id=NEW.run_id AND NEW.version=r.version+1 AND (
 (r.state='starting' AND NEW.state='ready' AND NEW.evidence_kind='handshake') OR
 (r.state IN ('starting','ready') AND NEW.state='stopping' AND NEW.evidence_kind='stop_request') OR
 (r.state IN ('starting','ready','stopping') AND NEW.state='unknown' AND NEW.evidence_kind='supervision_lost') OR
 (r.state IN ('starting','ready','stopping') AND NEW.state='stopped' AND NEW.evidence_kind='exit_observed') OR
 (r.state='unknown' AND NEW.state='ready' AND NEW.evidence_kind='reconciled_alive') OR
 (r.state='unknown' AND NEW.state='stopped' AND NEW.evidence_kind='reconciled_dead')))
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:service-run-transition'); END;
CREATE TABLE core_service_run (
 core_run_id TEXT PRIMARY KEY NOT NULL REFERENCES w2f_run(id),
 activity_id TEXT NOT NULL UNIQUE REFERENCES service_activity(id)
) STRICT;
CREATE TRIGGER csr_binding BEFORE INSERT ON core_service_run
WHEN NOT EXISTS(SELECT 1 FROM service_activity a JOIN w2f_run r ON r.id=NEW.core_run_id
 WHERE a.id=NEW.activity_id AND a.kind='router_routing' AND r.role='router'
 AND r.binding_kind='router' AND a.space_id=r.space_id AND a.owner_epoch=r.owner_epoch)
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:core-service-binding'); END;
CREATE TRIGGER sa_epoch BEFORE UPDATE ON service_activity
WHEN NEW.id IS NOT OLD.id OR NEW.space_id IS NOT OLD.space_id OR NEW.thread_id IS NOT OLD.thread_id
 OR NEW.kind IS NOT OLD.kind OR NEW.policy_version IS NOT OLD.policy_version
 OR NEW.source_ref IS NOT OLD.source_ref OR NEW.related_task_id IS NOT OLD.related_task_id
 OR NEW.created_at IS NOT OLD.created_at OR NEW.deadline_at IS NOT OLD.deadline_at
 OR NEW.owner_epoch<>OLD.owner_epoch+1 OR OLD.kind='router_routing'
 OR EXISTS(SELECT 1 FROM service_run_current WHERE activity_id=OLD.id AND state<>'stopped')
BEGIN SELECT RAISE(ABORT,'E_STALE_EPOCH:service-owner-epoch'); END;

CREATE TABLE service_request (
 id TEXT PRIMARY KEY NOT NULL, activity_id TEXT NOT NULL REFERENCES service_activity(id),
 run_namespace TEXT NOT NULL CHECK(run_namespace IN ('core','service')), run_id TEXT NOT NULL,
 owner_epoch INTEGER NOT NULL CHECK(owner_epoch>=0), request_digest TEXT NOT NULL CHECK(length(request_digest)=64),
 logical_call_id TEXT NOT NULL, http_attempt INTEGER NOT NULL CHECK(http_attempt>=1),
 created_at TEXT NOT NULL, UNIQUE(activity_id,logical_call_id,http_attempt)
) STRICT;
CREATE TRIGGER sq_binding BEFORE INSERT ON service_request
WHEN NOT EXISTS(SELECT 1 FROM service_activity a WHERE a.id=NEW.activity_id AND a.owner_epoch=NEW.owner_epoch AND (
 (NEW.run_namespace='service' AND EXISTS(SELECT 1 FROM service_run_current r WHERE r.id=NEW.run_id
   AND r.activity_id=a.id AND r.owner_epoch=a.owner_epoch AND r.state='ready')) OR
 (NEW.run_namespace='core' AND EXISTS(SELECT 1 FROM core_service_run b JOIN w2f_run r ON r.id=b.core_run_id
   WHERE b.core_run_id=NEW.run_id AND b.activity_id=a.id AND r.state='ready' AND r.owner_epoch=a.owner_epoch))))
BEGIN SELECT RAISE(ABORT,'E_STALE_EPOCH:service-request-binding'); END;
CREATE TABLE service_reservation (
 request_id TEXT NOT NULL REFERENCES service_request(id), space_id TEXT NOT NULL,
 unit TEXT NOT NULL, amount INTEGER NOT NULL CHECK(amount BETWEEN 0 AND 9007199254740991),
 PRIMARY KEY(request_id,unit), FOREIGN KEY(space_id,unit) REFERENCES space_service_account(space_id,unit)
) STRICT;
CREATE TABLE service_dispatch (
 request_id TEXT PRIMARY KEY NOT NULL REFERENCES service_request(id), dispatched_at TEXT NOT NULL,
 gateway_ref TEXT NOT NULL
) STRICT;
CREATE TABLE service_usage_observation (
 request_id TEXT NOT NULL REFERENCES service_request(id), sequence INTEGER NOT NULL CHECK(sequence>=1),
 outcome TEXT NOT NULL CHECK(outcome IN ('unknown','overrun')), actual_json TEXT NOT NULL CHECK(json_valid(actual_json)),
 evidence_ref TEXT NOT NULL, observed_at TEXT NOT NULL, PRIMARY KEY(request_id,sequence)
) STRICT;
CREATE TABLE service_settlement (
 request_id TEXT PRIMARY KEY NOT NULL REFERENCES service_request(id),
 input_tokens INTEGER NOT NULL CHECK(input_tokens BETWEEN 0 AND 9007199254740991),
 output_tokens INTEGER NOT NULL CHECK(output_tokens BETWEEN 0 AND 9007199254740991),
 tool_calls INTEGER NOT NULL CHECK(tool_calls BETWEEN 0 AND 9007199254740991),
 proof_kind TEXT NOT NULL CHECK(proof_kind IN ('provider_usage','not_dispatched','reconciled')),
 evidence_ref TEXT NOT NULL, settled_at TEXT NOT NULL,
 CHECK(proof_kind<>'not_dispatched' OR input_tokens+output_tokens+tool_calls=0)
) STRICT;
CREATE TABLE service_hold_extension (
 request_id TEXT NOT NULL, unit TEXT NOT NULL, sequence INTEGER NOT NULL CHECK(sequence>=1),
 amount INTEGER NOT NULL CHECK(amount BETWEEN 1 AND 9007199254740991), authorization_ref TEXT NOT NULL,
 created_at TEXT NOT NULL, PRIMARY KEY(request_id,unit,sequence),
 FOREIGN KEY(request_id,unit) REFERENCES service_reservation(request_id,unit)
) STRICT;
CREATE VIEW service_effective_hold AS SELECT h.*,
 h.amount+COALESCE((SELECT SUM(x.amount) FROM service_hold_extension x WHERE x.request_id=h.request_id AND x.unit=h.unit),0) AS effective_amount
 FROM service_reservation h;
CREATE VIEW service_balance AS SELECT a.*,
 COALESCE((SELECT SUM(CASE a.unit WHEN 'input_tokens' THEN s.input_tokens WHEN 'output_tokens' THEN s.output_tokens ELSE s.tool_calls END)
   FROM service_settlement s JOIN service_request q ON q.id=s.request_id JOIN service_activity v ON v.id=q.activity_id WHERE v.space_id=a.space_id),0) AS spent,
 COALESCE((SELECT SUM(h.effective_amount) FROM service_effective_hold h WHERE h.space_id=a.space_id AND h.unit=a.unit
   AND NOT EXISTS(SELECT 1 FROM service_settlement s WHERE s.request_id=h.request_id)),0) AS held
 FROM space_service_account a;
CREATE VIEW service_space_frozen AS SELECT DISTINCT a.space_id FROM service_usage_observation o
 JOIN service_request q ON q.id=o.request_id JOIN service_activity a ON a.id=q.activity_id
 WHERE NOT EXISTS(SELECT 1 FROM service_settlement s WHERE s.request_id=o.request_id);
CREATE TRIGGER she_guard BEFORE INSERT ON service_hold_extension
WHEN NOT EXISTS(SELECT 1 FROM service_usage_observation WHERE request_id=NEW.request_id AND outcome='overrun')
 OR EXISTS(SELECT 1 FROM service_settlement WHERE request_id=NEW.request_id)
 OR length(NEW.authorization_ref)=0
 OR NEW.sequence<>COALESCE((SELECT MAX(sequence)+1 FROM service_hold_extension WHERE request_id=NEW.request_id AND unit=NEW.unit),1)
 OR NOT EXISTS(SELECT 1 FROM service_reservation h JOIN service_balance b ON b.space_id=h.space_id AND b.unit=h.unit
 WHERE h.request_id=NEW.request_id AND h.unit=NEW.unit AND NEW.amount<=b.allocated-b.spent-b.held)
BEGIN SELECT RAISE(ABORT,'E_BUDGET_EXHAUSTED:service-reconciliation-hold'); END;
CREATE TRIGGER ss_account_update BEFORE UPDATE ON space_service_account
WHEN NEW.space_id IS NOT OLD.space_id OR NEW.unit IS NOT OLD.unit OR NEW.revision<>OLD.revision+1
 OR length(NEW.authorization_ref)=0 OR NEW.authorization_ref=OLD.authorization_ref
 OR NEW.allocated<(SELECT spent+held FROM service_balance WHERE space_id=OLD.space_id AND unit=OLD.unit)
BEGIN SELECT RAISE(ABORT,'E_BUDGET_EXHAUSTED:service-account-limit'); END;
CREATE TRIGGER ss_hold BEFORE INSERT ON service_reservation
WHEN NOT EXISTS(SELECT 1 FROM service_request q JOIN service_activity a ON a.id=q.activity_id
 WHERE q.id=NEW.request_id AND a.space_id=NEW.space_id)
 OR EXISTS(SELECT 1 FROM service_dispatch WHERE request_id=NEW.request_id)
 OR EXISTS(SELECT 1 FROM service_settlement WHERE request_id=NEW.request_id)
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:service-hold-binding'); END;
CREATE TRIGGER ss_capacity BEFORE INSERT ON service_reservation
WHEN EXISTS(SELECT 1 FROM service_request q JOIN service_activity a ON a.id=q.activity_id WHERE q.id=NEW.request_id AND a.space_id=NEW.space_id)
 AND (EXISTS(SELECT 1 FROM service_space_frozen WHERE space_id=NEW.space_id)
 OR NOT EXISTS(SELECT 1 FROM service_balance WHERE space_id=NEW.space_id AND unit=NEW.unit AND NEW.amount<=allocated-spent-held))
BEGIN SELECT RAISE(ABORT,'E_BUDGET_EXHAUSTED:service-hold-overcommit'); END;
CREATE TRIGGER ss_dispatch BEFORE INSERT ON service_dispatch
WHEN (SELECT COUNT(*) FROM service_reservation WHERE request_id=NEW.request_id)<>3
 OR NOT EXISTS(SELECT 1 FROM service_request q JOIN service_activity a ON a.id=q.activity_id
 WHERE q.id=NEW.request_id AND q.owner_epoch=a.owner_epoch AND NEW.dispatched_at<a.deadline_at
 AND NOT EXISTS(SELECT 1 FROM service_space_frozen f WHERE f.space_id=a.space_id) AND (
 (q.run_namespace='service' AND EXISTS(SELECT 1 FROM service_run_current r WHERE r.id=q.run_id AND r.state='ready' AND r.owner_epoch=a.owner_epoch)) OR
 (q.run_namespace='core' AND EXISTS(SELECT 1 FROM w2f_run r WHERE r.id=q.run_id AND r.state='ready' AND r.owner_epoch=a.owner_epoch))))
 OR EXISTS(SELECT 1 FROM service_settlement WHERE request_id=NEW.request_id)
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:service-dispatch'); END;
CREATE TRIGGER ss_settle BEFORE INSERT ON service_settlement
WHEN (SELECT COUNT(*) FROM service_reservation WHERE request_id=NEW.request_id)<>3
 OR EXISTS(SELECT 1 FROM service_effective_hold h WHERE h.request_id=NEW.request_id AND
   CASE h.unit WHEN 'input_tokens' THEN NEW.input_tokens WHEN 'output_tokens' THEN NEW.output_tokens ELSE NEW.tool_calls END>h.effective_amount)
 OR (NEW.proof_kind='not_dispatched' AND EXISTS(SELECT 1 FROM service_dispatch WHERE request_id=NEW.request_id))
 OR (NEW.proof_kind='provider_usage' AND NOT EXISTS(SELECT 1 FROM service_dispatch WHERE request_id=NEW.request_id))
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:service-settlement'); END;
CREATE TRIGGER sr_new_space AFTER INSERT ON space BEGIN
 INSERT INTO thread(id,space_id,topic,created_at) VALUES('router-'||lower(hex(randomblob(16))),NEW.id,'Router',NEW.created_at);
 INSERT INTO space_router_thread SELECT NEW.id,id,NEW.created_at FROM thread WHERE rowid=last_insert_rowid();
 INSERT INTO space_service_account(space_id,unit,authorization_ref) VALUES
 (NEW.id,'input_tokens','creation:zero'),(NEW.id,'output_tokens','creation:zero'),(NEW.id,'tool_calls','creation:zero');
END;
CREATE TRIGGER sr_thread_identity BEFORE UPDATE ON thread
WHEN (NEW.id IS NOT OLD.id OR NEW.space_id IS NOT OLD.space_id)
 AND (EXISTS(SELECT 1 FROM space_router_thread WHERE thread_id=OLD.id) OR EXISTS(SELECT 1 FROM service_activity WHERE thread_id=OLD.id))
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:service-thread-identity'); END;

CREATE TRIGGER e0_space_router_thread_update BEFORE UPDATE ON space_router_thread
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:space_router_thread-immutable'); END;
CREATE TRIGGER e0_space_router_thread_delete BEFORE DELETE ON space_router_thread
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:space_router_thread-immutable'); END;
CREATE TRIGGER e0_space_service_account_delete BEFORE DELETE ON space_service_account
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:space_service_account-immutable'); END;
CREATE TRIGGER e0_service_activity_delete BEFORE DELETE ON service_activity
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:service_activity-immutable'); END;
CREATE TRIGGER e0_service_run_update BEFORE UPDATE ON service_run
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:service_run-immutable'); END;
CREATE TRIGGER e0_service_run_delete BEFORE DELETE ON service_run
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:service_run-immutable'); END;
CREATE TRIGGER e0_service_run_fact_update BEFORE UPDATE ON service_run_fact
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:service_run_fact-immutable'); END;
CREATE TRIGGER e0_service_run_fact_delete BEFORE DELETE ON service_run_fact
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:service_run_fact-immutable'); END;
CREATE TRIGGER e0_service_run_process_update BEFORE UPDATE ON service_run_process
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:service_run_process-immutable'); END;
CREATE TRIGGER e0_service_run_process_delete BEFORE DELETE ON service_run_process
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:service_run_process-immutable'); END;
CREATE TRIGGER e0_core_service_run_update BEFORE UPDATE ON core_service_run
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:core_service_run-immutable'); END;
CREATE TRIGGER e0_core_service_run_delete BEFORE DELETE ON core_service_run
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:core_service_run-immutable'); END;
CREATE TRIGGER e0_service_request_update BEFORE UPDATE ON service_request
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:service_request-immutable'); END;
CREATE TRIGGER e0_service_request_delete BEFORE DELETE ON service_request
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:service_request-immutable'); END;
CREATE TRIGGER e0_service_reservation_update BEFORE UPDATE ON service_reservation
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:service_reservation-immutable'); END;
CREATE TRIGGER e0_service_reservation_delete BEFORE DELETE ON service_reservation
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:service_reservation-immutable'); END;
CREATE TRIGGER e0_service_dispatch_update BEFORE UPDATE ON service_dispatch
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:service_dispatch-immutable'); END;
CREATE TRIGGER e0_service_dispatch_delete BEFORE DELETE ON service_dispatch
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:service_dispatch-immutable'); END;
CREATE TRIGGER e0_service_usage_observation_update BEFORE UPDATE ON service_usage_observation
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:service_usage_observation-immutable'); END;
CREATE TRIGGER e0_service_usage_observation_delete BEFORE DELETE ON service_usage_observation
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:service_usage_observation-immutable'); END;
CREATE TRIGGER e0_service_settlement_update BEFORE UPDATE ON service_settlement
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:service_settlement-immutable'); END;
CREATE TRIGGER e0_service_settlement_delete BEFORE DELETE ON service_settlement
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:service_settlement-immutable'); END;
CREATE TRIGGER e0_service_hold_extension_update BEFORE UPDATE ON service_hold_extension
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:service_hold_extension-immutable'); END;
CREATE TRIGGER e0_service_hold_extension_delete BEFORE DELETE ON service_hold_extension
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:service_hold_extension-immutable'); END;
