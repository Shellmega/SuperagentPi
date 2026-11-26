CREATE TABLE control_target (
 id TEXT PRIMARY KEY NOT NULL, space_id TEXT NOT NULL REFERENCES space(id),
 kind TEXT NOT NULL CHECK(kind IN ('task','work_item')), task_id TEXT NOT NULL REFERENCES task(id),
 work_item_id TEXT, assignment_id TEXT REFERENCES assignment(id), lease_epoch INTEGER,
 CHECK((kind='task' AND work_item_id IS NULL AND assignment_id IS NULL AND lease_epoch IS NULL)
 OR (kind='work_item' AND work_item_id IS NOT NULL AND assignment_id IS NOT NULL AND lease_epoch IS NOT NULL))
) STRICT;
CREATE UNIQUE INDEX ct_task_unique ON control_target(task_id) WHERE kind='task';
CREATE UNIQUE INDEX ct_work_unique ON control_target(work_item_id,assignment_id,lease_epoch) WHERE kind='work_item';
CREATE TRIGGER ct_binding BEFORE INSERT ON control_target
WHEN NOT EXISTS(SELECT 1 FROM task t WHERE t.id=NEW.task_id AND t.space_id=NEW.space_id)
 OR (NEW.kind='work_item' AND NOT EXISTS(SELECT 1 FROM w2f_work_item_current w JOIN assignment a ON a.id=w.assignment_id
 WHERE w.work_item_id=NEW.work_item_id AND w.task_id=NEW.task_id AND a.id=NEW.assignment_id
 AND a.lease_epoch=NEW.lease_epoch AND a.task_id=NEW.task_id))
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:control-target'); END;
CREATE TABLE input_submission (
 id TEXT PRIMARY KEY NOT NULL, space_id TEXT NOT NULL REFERENCES space(id), actor_id TEXT NOT NULL,
 idempotency_key TEXT NOT NULL, request_digest TEXT NOT NULL CHECK(length(request_digest)=64),
 target_kind TEXT NOT NULL CHECK(target_kind IN ('router','worker')),
 thread_id TEXT NOT NULL REFERENCES thread(id), control_target_id TEXT REFERENCES control_target(id),
 expected_task_revision INTEGER, mode TEXT NOT NULL CHECK(mode IN ('append','next_turn','steer')),
 event_id TEXT NOT NULL UNIQUE REFERENCES event(id), created_at TEXT NOT NULL,
 UNIQUE(space_id,actor_id,idempotency_key),
 CHECK((target_kind='router' AND control_target_id IS NULL AND expected_task_revision IS NULL)
 OR (target_kind='worker' AND control_target_id IS NOT NULL AND expected_task_revision IS NOT NULL))
) STRICT;
CREATE TRIGGER inp_binding BEFORE INSERT ON input_submission
WHEN NOT EXISTS(SELECT 1 FROM event e JOIN thread th ON th.id=e.thread_id WHERE e.id=NEW.event_id
 AND e.space_id=NEW.space_id AND th.space_id=NEW.space_id AND e.thread_id=NEW.thread_id)
 OR (NEW.target_kind='worker' AND NOT EXISTS(SELECT 1 FROM control_target c JOIN task t ON t.id=c.task_id
 JOIN assignment a ON a.id=c.assignment_id WHERE c.id=NEW.control_target_id AND c.kind='work_item'
 AND c.space_id=NEW.space_id AND t.revision=NEW.expected_task_revision AND t.closed_at IS NULL
 AND a.lease_epoch=c.lease_epoch AND a.status='active'))
BEGIN SELECT RAISE(ABORT,'E_STALE_CONTEXT:input-target'); END;
CREATE TABLE control_intent (
 id TEXT PRIMARY KEY NOT NULL, space_id TEXT NOT NULL REFERENCES space(id), actor_id TEXT NOT NULL,
 idempotency_key TEXT NOT NULL, request_digest TEXT NOT NULL CHECK(length(request_digest)=64),
 target_id TEXT NOT NULL REFERENCES control_target(id),
 kind TEXT NOT NULL CHECK(kind IN ('pause','resume','cancel','revise','archive')),
 expected_task_revision INTEGER NOT NULL CHECK(expected_task_revision>=1),
 expected_control_version INTEGER NOT NULL CHECK(expected_control_version>=0),
 policy_version INTEGER NOT NULL CHECK(policy_version>=0), scope_version INTEGER NOT NULL CHECK(scope_version>=0),
 payload_json TEXT NOT NULL CHECK(json_valid(payload_json)), created_at TEXT NOT NULL,
 UNIQUE(space_id,actor_id,idempotency_key)
) STRICT;
CREATE TRIGGER ci_binding BEFORE INSERT ON control_intent
WHEN NOT EXISTS(SELECT 1 FROM control_target c WHERE c.id=NEW.target_id AND c.space_id=NEW.space_id
 AND (c.kind='task' OR NEW.kind IN ('pause','resume','cancel')))
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:control-intent-target'); END;
CREATE TABLE control_policy_fact (
 target_id TEXT NOT NULL REFERENCES control_target(id), version INTEGER NOT NULL CHECK(version>=1),
 intent_id TEXT NOT NULL UNIQUE REFERENCES control_intent(id),
 mode TEXT NOT NULL CHECK(mode IN ('run','pause','cancel')), task_revision INTEGER NOT NULL CHECK(task_revision>=1),
 created_at TEXT NOT NULL, PRIMARY KEY(target_id,version)
) STRICT;
CREATE VIEW control_current AS SELECT c.*,
 COALESCE((SELECT MAX(version) FROM control_policy_fact f WHERE f.target_id=c.id),0) AS version,
 CASE WHEN c.kind='task' THEN (SELECT control_mode FROM task WHERE id=c.task_id)
 ELSE COALESCE((SELECT mode FROM control_policy_fact f WHERE f.target_id=c.id ORDER BY version DESC LIMIT 1),'run') END AS mode
 FROM control_target c;
CREATE TRIGGER cp_transition BEFORE INSERT ON control_policy_fact
WHEN NOT EXISTS(SELECT 1 FROM control_intent i JOIN control_current c ON c.id=i.target_id JOIN task t ON t.id=c.task_id
 WHERE i.id=NEW.intent_id AND c.id=NEW.target_id AND i.kind<>'archive'
 AND NOT EXISTS(SELECT 1 FROM control_receipt r WHERE r.intent_id=i.id)
 AND i.expected_control_version=c.version AND NEW.version=c.version+1
 AND i.expected_task_revision=t.revision AND t.closed_at IS NULL AND t.control_mode<>'cancel'
 AND NEW.task_revision=t.revision+CASE WHEN i.kind='revise' THEN 1 ELSE 0 END
 AND (c.kind='task' OR EXISTS(SELECT 1 FROM assignment a JOIN w2f_work_item_current w ON w.assignment_id=a.id
   WHERE a.id=c.assignment_id AND a.lease_epoch=c.lease_epoch AND a.status='active'
   AND w.work_item_id=c.work_item_id AND w.task_revision=t.revision AND w.to_state<>'finished'))
 AND ((i.kind='pause' AND c.mode='run' AND NEW.mode='pause')
 OR (i.kind='resume' AND c.mode='pause' AND NEW.mode='run')
 OR (i.kind='cancel' AND c.mode IN ('run','pause') AND NEW.mode='cancel')
 OR (i.kind='revise' AND c.mode IN ('run','pause') AND NEW.mode=c.mode
   AND json_type(i.payload_json,'$.objective')='text' AND length(json_extract(i.payload_json,'$.objective'))>0
   AND json_type(i.payload_json,'$.inputSetDigest')='text' AND length(json_extract(i.payload_json,'$.inputSetDigest'))=64
   AND json_type(i.payload_json,'$.inputEventId')='text'
   AND EXISTS(SELECT 1 FROM input_submission s WHERE s.event_id=json_extract(i.payload_json,'$.inputEventId') AND s.space_id=i.space_id))))
BEGIN SELECT RAISE(ABORT,'E_STALE_CONTEXT:control-transition'); END;
CREATE TRIGGER cp_apply AFTER INSERT ON control_policy_fact
WHEN (SELECT kind FROM control_target WHERE id=NEW.target_id)='task'
BEGIN
 UPDATE task SET control_mode=NEW.mode WHERE id=(SELECT task_id FROM control_target WHERE id=NEW.target_id);
 UPDATE task SET revision=NEW.task_revision,
 objective=json_extract((SELECT payload_json FROM control_intent WHERE id=NEW.intent_id),'$.objective'),
 initial_input_set_digest=json_extract((SELECT payload_json FROM control_intent WHERE id=NEW.intent_id),'$.inputSetDigest')
 WHERE id=(SELECT task_id FROM control_target WHERE id=NEW.target_id)
 AND (SELECT kind FROM control_intent WHERE id=NEW.intent_id)='revise';
END;
CREATE TABLE control_receipt (
 intent_id TEXT PRIMARY KEY NOT NULL REFERENCES control_intent(id),
 state TEXT NOT NULL CHECK(state IN ('applied','rejected','blocked')), code TEXT,
 legacy_command_id TEXT REFERENCES command(id), completed_at TEXT NOT NULL,
 CHECK((state='applied' AND code IS NULL) OR (state='rejected' AND code IS NOT NULL AND code<>'E_UNKNOWN_RESULT')
 OR (state='blocked' AND code='E_UNKNOWN_RESULT'))
) STRICT;
CREATE TRIGGER cr_binding BEFORE INSERT ON control_receipt
WHEN (NEW.state='applied' AND NOT EXISTS(SELECT 1 FROM control_policy_fact WHERE intent_id=NEW.intent_id)
 AND NOT EXISTS(SELECT 1 FROM control_intent i JOIN control_target c ON c.id=i.target_id JOIN task t ON t.id=c.task_id
 JOIN command cmd ON cmd.id=NEW.legacy_command_id WHERE i.id=NEW.intent_id AND i.kind='archive'
 AND t.archived_at IS NOT NULL AND cmd.completed_at IS NOT NULL AND cmd.kind='archive'
 AND cmd.id=json_extract(i.payload_json,'$.legacyCommandId')
 AND cmd.space_id=i.space_id AND json_extract(cmd.payload_json,'$.taskId')=t.id
 AND t.revision=i.expected_task_revision AND json_extract(cmd.payload_json,'$.expectedTaskRevision')=i.expected_task_revision
 AND json_extract(cmd.actor_ref,'$.id')=i.actor_id
 AND json_extract(cmd.expected_json,'$.policyVersion')=i.policy_version
 AND json_extract(cmd.expected_json,'$.scopeVersion')=i.scope_version
 AND i.expected_control_version=(SELECT version FROM control_current WHERE id=i.target_id)
 AND EXISTS(SELECT 1 FROM command_item item WHERE item.command_id=cmd.id AND item.state='applied'
 AND item.item_key='$control' AND item.item_index=0 AND json_extract(item.receipt_json,'$.itemKey')='$control'
 AND json_extract(item.receipt_json,'$.state')='applied'
 AND json_array_length(item.receipt_json,'$.taskIds')=1 AND json_extract(item.receipt_json,'$.taskIds[0]')=t.id)))
 OR (NEW.state='rejected' AND EXISTS(SELECT 1 FROM control_policy_fact WHERE intent_id=NEW.intent_id))
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:control-receipt'); END;
CREATE TABLE control_effect_fact (
 intent_id TEXT NOT NULL REFERENCES control_intent(id), sequence INTEGER NOT NULL CHECK(sequence>=1),
 state TEXT NOT NULL CHECK(state IN ('queued','running','unknown','settled','failed')),
 producer_id TEXT NOT NULL, evidence_ref TEXT NOT NULL, observed_at TEXT NOT NULL,
 PRIMARY KEY(intent_id,sequence)
) STRICT;
CREATE TRIGGER ce_transition BEFORE INSERT ON control_effect_fact
WHEN NOT EXISTS(SELECT 1 FROM control_receipt WHERE intent_id=NEW.intent_id AND state IN ('applied','blocked'))
 OR NEW.sequence<>COALESCE((SELECT MAX(sequence) FROM control_effect_fact WHERE intent_id=NEW.intent_id),0)+1
 OR EXISTS(SELECT 1 FROM control_effect_fact WHERE intent_id=NEW.intent_id AND state IN ('settled','failed'))
 OR (NEW.sequence=1 AND NEW.state NOT IN ('queued','unknown'))
 OR (NEW.sequence>1 AND NEW.state='queued')
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:control-effect-transition'); END;

CREATE TABLE space_view_event (
 cursor INTEGER PRIMARY KEY AUTOINCREMENT, space_id TEXT NOT NULL REFERENCES space(id),
 domain TEXT NOT NULL, object_id TEXT NOT NULL, change_kind TEXT NOT NULL,
 created_at TEXT NOT NULL DEFAULT(strftime('%Y-%m-%dT%H:%M:%fZ','now'))
) STRICT;
CREATE INDEX sv_space_cursor ON space_view_event(space_id,cursor);


CREATE TRIGGER e0_control_target_update BEFORE UPDATE ON control_target
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:control_target-immutable'); END;
CREATE TRIGGER e0_control_target_delete BEFORE DELETE ON control_target
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:control_target-immutable'); END;
CREATE TRIGGER e0_input_submission_update BEFORE UPDATE ON input_submission
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:input_submission-immutable'); END;
CREATE TRIGGER e0_input_submission_delete BEFORE DELETE ON input_submission
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:input_submission-immutable'); END;
CREATE TRIGGER e0_control_intent_update BEFORE UPDATE ON control_intent
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:control_intent-immutable'); END;
CREATE TRIGGER e0_control_intent_delete BEFORE DELETE ON control_intent
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:control_intent-immutable'); END;
CREATE TRIGGER e0_control_policy_fact_update BEFORE UPDATE ON control_policy_fact
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:control_policy_fact-immutable'); END;
CREATE TRIGGER e0_control_policy_fact_delete BEFORE DELETE ON control_policy_fact
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:control_policy_fact-immutable'); END;
CREATE TRIGGER e0_control_receipt_update BEFORE UPDATE ON control_receipt
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:control_receipt-immutable'); END;
CREATE TRIGGER e0_control_receipt_delete BEFORE DELETE ON control_receipt
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:control_receipt-immutable'); END;
CREATE TRIGGER e0_control_effect_fact_update BEFORE UPDATE ON control_effect_fact
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:control_effect_fact-immutable'); END;
CREATE TRIGGER e0_control_effect_fact_delete BEFORE DELETE ON control_effect_fact
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:control_effect_fact-immutable'); END;
CREATE TRIGGER e0_space_view_event_update BEFORE UPDATE ON space_view_event
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:space_view_event-immutable'); END;
CREATE TRIGGER e0_space_view_event_delete BEFORE DELETE ON space_view_event
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:space_view_event-immutable'); END;
CREATE TRIGGER e0_view_task_insert AFTER INSERT ON task
BEGIN INSERT INTO space_view_event(space_id,domain,object_id,change_kind) SELECT NEW.space_id,'task',NEW.id,'insert' WHERE NEW.space_id IS NOT NULL; END;
CREATE TRIGGER e0_view_task_update AFTER UPDATE ON task
BEGIN INSERT INTO space_view_event(space_id,domain,object_id,change_kind) SELECT NEW.space_id,'task',NEW.id,'update' WHERE NEW.space_id IS NOT NULL; END;
CREATE TRIGGER e0_view_event_insert AFTER INSERT ON event
BEGIN INSERT INTO space_view_event(space_id,domain,object_id,change_kind) SELECT NEW.space_id,'event',NEW.id,'insert' WHERE NEW.space_id IS NOT NULL; END;
CREATE TRIGGER e0_view_thread_insert AFTER INSERT ON thread
BEGIN INSERT INTO space_view_event(space_id,domain,object_id,change_kind) SELECT NEW.space_id,'thread',NEW.id,'insert' WHERE NEW.space_id IS NOT NULL; END;
CREATE TRIGGER e0_view_thread_update AFTER UPDATE ON thread
BEGIN INSERT INTO space_view_event(space_id,domain,object_id,change_kind) SELECT NEW.space_id,'thread',NEW.id,'update' WHERE NEW.space_id IS NOT NULL; END;
CREATE TRIGGER e0_view_space_router_thread_insert AFTER INSERT ON space_router_thread
BEGIN INSERT INTO space_view_event(space_id,domain,object_id,change_kind) SELECT NEW.space_id,'space_router_thread',NEW.space_id,'insert' WHERE NEW.space_id IS NOT NULL; END;
CREATE TRIGGER e0_view_control_target_insert AFTER INSERT ON control_target
BEGIN INSERT INTO space_view_event(space_id,domain,object_id,change_kind) SELECT NEW.space_id,'control_target',NEW.id,'insert' WHERE NEW.space_id IS NOT NULL; END;
CREATE TRIGGER e0_view_input_submission_insert AFTER INSERT ON input_submission
BEGIN INSERT INTO space_view_event(space_id,domain,object_id,change_kind) SELECT NEW.space_id,'input_submission',NEW.id,'insert' WHERE NEW.space_id IS NOT NULL; END;
CREATE TRIGGER e0_view_control_intent_insert AFTER INSERT ON control_intent
BEGIN INSERT INTO space_view_event(space_id,domain,object_id,change_kind) SELECT NEW.space_id,'control_intent',NEW.id,'insert' WHERE NEW.space_id IS NOT NULL; END;
CREATE TRIGGER e0_view_space_service_account_insert AFTER INSERT ON space_service_account
BEGIN INSERT INTO space_view_event(space_id,domain,object_id,change_kind) SELECT NEW.space_id,'space_service_account',NEW.space_id,'insert' WHERE NEW.space_id IS NOT NULL; END;
CREATE TRIGGER e0_view_space_service_account_update AFTER UPDATE ON space_service_account
BEGIN INSERT INTO space_view_event(space_id,domain,object_id,change_kind) SELECT NEW.space_id,'space_service_account',NEW.space_id,'update' WHERE NEW.space_id IS NOT NULL; END;
CREATE TRIGGER e0_view_service_activity_insert AFTER INSERT ON service_activity
BEGIN INSERT INTO space_view_event(space_id,domain,object_id,change_kind) SELECT NEW.space_id,'service_activity',NEW.id,'insert' WHERE NEW.space_id IS NOT NULL; END;
CREATE TRIGGER e0_view_service_activity_update AFTER UPDATE ON service_activity
BEGIN INSERT INTO space_view_event(space_id,domain,object_id,change_kind) SELECT NEW.space_id,'service_activity',NEW.id,'update' WHERE NEW.space_id IS NOT NULL; END;
CREATE TRIGGER e0_view_space_update AFTER UPDATE ON space
BEGIN INSERT INTO space_view_event(space_id,domain,object_id,change_kind) SELECT NEW.id,'policy_or_quota',NEW.id,'update' WHERE NEW.id IS NOT NULL; END;
CREATE TRIGGER e0_view_control_policy_fact_insert AFTER INSERT ON control_policy_fact
BEGIN INSERT INTO space_view_event(space_id,domain,object_id,change_kind) SELECT (SELECT space_id FROM control_intent WHERE id=NEW.intent_id),'control_policy_fact',NEW.intent_id,'insert' WHERE (SELECT space_id FROM control_intent WHERE id=NEW.intent_id) IS NOT NULL; END;
CREATE TRIGGER e0_view_control_receipt_insert AFTER INSERT ON control_receipt
BEGIN INSERT INTO space_view_event(space_id,domain,object_id,change_kind) SELECT (SELECT space_id FROM control_intent WHERE id=NEW.intent_id),'control_receipt',NEW.intent_id,'insert' WHERE (SELECT space_id FROM control_intent WHERE id=NEW.intent_id) IS NOT NULL; END;
CREATE TRIGGER e0_view_control_effect_fact_insert AFTER INSERT ON control_effect_fact
BEGIN INSERT INTO space_view_event(space_id,domain,object_id,change_kind) SELECT (SELECT space_id FROM control_intent WHERE id=NEW.intent_id),'control_effect_fact',NEW.intent_id,'insert' WHERE (SELECT space_id FROM control_intent WHERE id=NEW.intent_id) IS NOT NULL; END;
CREATE TRIGGER e0_view_service_run_insert AFTER INSERT ON service_run
BEGIN INSERT INTO space_view_event(space_id,domain,object_id,change_kind) SELECT (SELECT space_id FROM service_activity WHERE id=NEW.activity_id),'service_run',NEW.id,'insert' WHERE (SELECT space_id FROM service_activity WHERE id=NEW.activity_id) IS NOT NULL; END;
CREATE TRIGGER e0_view_service_request_insert AFTER INSERT ON service_request
BEGIN INSERT INTO space_view_event(space_id,domain,object_id,change_kind) SELECT (SELECT space_id FROM service_activity WHERE id=NEW.activity_id),'service_request',NEW.id,'insert' WHERE (SELECT space_id FROM service_activity WHERE id=NEW.activity_id) IS NOT NULL; END;
CREATE TRIGGER e0_view_service_run_fact_insert AFTER INSERT ON service_run_fact
BEGIN INSERT INTO space_view_event(space_id,domain,object_id,change_kind) SELECT (SELECT a.space_id FROM service_run r JOIN service_activity a ON a.id=r.activity_id WHERE r.id=NEW.run_id),'service_run_fact',NEW.run_id,'insert' WHERE (SELECT a.space_id FROM service_run r JOIN service_activity a ON a.id=r.activity_id WHERE r.id=NEW.run_id) IS NOT NULL; END;
CREATE TRIGGER e0_view_service_run_process_insert AFTER INSERT ON service_run_process
BEGIN INSERT INTO space_view_event(space_id,domain,object_id,change_kind) SELECT (SELECT a.space_id FROM service_run r JOIN service_activity a ON a.id=r.activity_id WHERE r.id=NEW.run_id),'service_run_process',NEW.run_id,'insert' WHERE (SELECT a.space_id FROM service_run r JOIN service_activity a ON a.id=r.activity_id WHERE r.id=NEW.run_id) IS NOT NULL; END;
CREATE TRIGGER e0_view_service_dispatch_insert AFTER INSERT ON service_dispatch
BEGIN INSERT INTO space_view_event(space_id,domain,object_id,change_kind) SELECT (SELECT a.space_id FROM service_request q JOIN service_activity a ON a.id=q.activity_id WHERE q.id=NEW.request_id),'service_dispatch',NEW.request_id,'insert' WHERE (SELECT a.space_id FROM service_request q JOIN service_activity a ON a.id=q.activity_id WHERE q.id=NEW.request_id) IS NOT NULL; END;
CREATE TRIGGER e0_view_service_settlement_insert AFTER INSERT ON service_settlement
BEGIN INSERT INTO space_view_event(space_id,domain,object_id,change_kind) SELECT (SELECT a.space_id FROM service_request q JOIN service_activity a ON a.id=q.activity_id WHERE q.id=NEW.request_id),'service_settlement',NEW.request_id,'insert' WHERE (SELECT a.space_id FROM service_request q JOIN service_activity a ON a.id=q.activity_id WHERE q.id=NEW.request_id) IS NOT NULL; END;
CREATE TRIGGER e0_view_service_usage_observation_insert AFTER INSERT ON service_usage_observation
BEGIN INSERT INTO space_view_event(space_id,domain,object_id,change_kind) SELECT (SELECT a.space_id FROM service_request q JOIN service_activity a ON a.id=q.activity_id WHERE q.id=NEW.request_id),'service_usage_observation',NEW.request_id,'insert' WHERE (SELECT a.space_id FROM service_request q JOIN service_activity a ON a.id=q.activity_id WHERE q.id=NEW.request_id) IS NOT NULL; END;
CREATE TRIGGER e0_view_service_hold_extension_insert AFTER INSERT ON service_hold_extension
BEGIN INSERT INTO space_view_event(space_id,domain,object_id,change_kind) SELECT (SELECT a.space_id FROM service_request q JOIN service_activity a ON a.id=q.activity_id WHERE q.id=NEW.request_id),'service_hold_extension',NEW.request_id,'insert' WHERE (SELECT a.space_id FROM service_request q JOIN service_activity a ON a.id=q.activity_id WHERE q.id=NEW.request_id) IS NOT NULL; END;
CREATE TRIGGER e0_view_service_reservation_insert AFTER INSERT ON service_reservation
BEGIN INSERT INTO space_view_event(space_id,domain,object_id,change_kind) SELECT NEW.space_id,'service_reservation',NEW.request_id,'insert' WHERE NEW.space_id IS NOT NULL; END;
CREATE TRIGGER e0_view_assignment_insert AFTER INSERT ON assignment
BEGIN INSERT INTO space_view_event(space_id,domain,object_id,change_kind) SELECT (SELECT space_id FROM task WHERE id=NEW.task_id),'assignment',NEW.id,'insert' WHERE (SELECT space_id FROM task WHERE id=NEW.task_id) IS NOT NULL; END;
CREATE TRIGGER e0_view_assignment_update AFTER UPDATE ON assignment
BEGIN INSERT INTO space_view_event(space_id,domain,object_id,change_kind) SELECT (SELECT space_id FROM task WHERE id=NEW.task_id),'assignment',NEW.id,'update' WHERE (SELECT space_id FROM task WHERE id=NEW.task_id) IS NOT NULL; END;
CREATE TRIGGER e0_view_assignment_delete AFTER DELETE ON assignment
BEGIN INSERT INTO space_view_event(space_id,domain,object_id,change_kind) SELECT (SELECT space_id FROM task WHERE id=OLD.task_id),'assignment',OLD.id,'delete' WHERE (SELECT space_id FROM task WHERE id=OLD.task_id) IS NOT NULL; END;
CREATE TRIGGER e0_view_job_insert AFTER INSERT ON job
BEGIN INSERT INTO space_view_event(space_id,domain,object_id,change_kind) SELECT (SELECT space_id FROM task WHERE id=NEW.task_id),'job',NEW.id,'insert' WHERE (SELECT space_id FROM task WHERE id=NEW.task_id) IS NOT NULL; END;
CREATE TRIGGER e0_view_job_update AFTER UPDATE ON job
BEGIN INSERT INTO space_view_event(space_id,domain,object_id,change_kind) SELECT (SELECT space_id FROM task WHERE id=NEW.task_id),'job',NEW.id,'update' WHERE (SELECT space_id FROM task WHERE id=NEW.task_id) IS NOT NULL; END;
CREATE TRIGGER e0_view_job_delete AFTER DELETE ON job
BEGIN INSERT INTO space_view_event(space_id,domain,object_id,change_kind) SELECT (SELECT space_id FROM task WHERE id=OLD.task_id),'job',OLD.id,'delete' WHERE (SELECT space_id FROM task WHERE id=OLD.task_id) IS NOT NULL; END;
CREATE TRIGGER e0_view_acceptance_insert AFTER INSERT ON acceptance
BEGIN INSERT INTO space_view_event(space_id,domain,object_id,change_kind) SELECT (SELECT space_id FROM task WHERE id=NEW.task_id),'acceptance',NEW.id,'insert' WHERE (SELECT space_id FROM task WHERE id=NEW.task_id) IS NOT NULL; END;
CREATE TRIGGER e0_view_acceptance_update AFTER UPDATE ON acceptance
BEGIN INSERT INTO space_view_event(space_id,domain,object_id,change_kind) SELECT (SELECT space_id FROM task WHERE id=NEW.task_id),'acceptance',NEW.id,'update' WHERE (SELECT space_id FROM task WHERE id=NEW.task_id) IS NOT NULL; END;
CREATE TRIGGER e0_view_acceptance_delete AFTER DELETE ON acceptance
BEGIN INSERT INTO space_view_event(space_id,domain,object_id,change_kind) SELECT (SELECT space_id FROM task WHERE id=OLD.task_id),'acceptance',OLD.id,'delete' WHERE (SELECT space_id FROM task WHERE id=OLD.task_id) IS NOT NULL; END;
CREATE TRIGGER e0_view_w2f_task_fact_state_insert AFTER INSERT ON w2f_task_fact_state
BEGIN INSERT INTO space_view_event(space_id,domain,object_id,change_kind) SELECT (SELECT space_id FROM task WHERE id=NEW.task_id),'w2f_task_fact_state',NEW.domain,'insert' WHERE (SELECT space_id FROM task WHERE id=NEW.task_id) IS NOT NULL; END;
CREATE TRIGGER e0_view_w2f_task_fact_state_update AFTER UPDATE ON w2f_task_fact_state
BEGIN INSERT INTO space_view_event(space_id,domain,object_id,change_kind) SELECT (SELECT space_id FROM task WHERE id=NEW.task_id),'w2f_task_fact_state',NEW.domain,'update' WHERE (SELECT space_id FROM task WHERE id=NEW.task_id) IS NOT NULL; END;
CREATE TRIGGER e0_view_w2f_task_fact_state_delete AFTER DELETE ON w2f_task_fact_state
BEGIN INSERT INTO space_view_event(space_id,domain,object_id,change_kind) SELECT (SELECT space_id FROM task WHERE id=OLD.task_id),'w2f_task_fact_state',OLD.domain,'delete' WHERE (SELECT space_id FROM task WHERE id=OLD.task_id) IS NOT NULL; END;
CREATE TRIGGER e0_view_w2f_task_snapshot_insert AFTER INSERT ON w2f_task_snapshot
BEGIN INSERT INTO space_view_event(space_id,domain,object_id,change_kind) SELECT (SELECT space_id FROM task WHERE id=NEW.task_id),'w2f_task_snapshot',NEW.task_id,'insert' WHERE (SELECT space_id FROM task WHERE id=NEW.task_id) IS NOT NULL; END;
CREATE TRIGGER e0_view_w2f_task_snapshot_update AFTER UPDATE ON w2f_task_snapshot
BEGIN INSERT INTO space_view_event(space_id,domain,object_id,change_kind) SELECT (SELECT space_id FROM task WHERE id=NEW.task_id),'w2f_task_snapshot',NEW.task_id,'update' WHERE (SELECT space_id FROM task WHERE id=NEW.task_id) IS NOT NULL; END;
CREATE TRIGGER e0_view_w2f_task_snapshot_delete AFTER DELETE ON w2f_task_snapshot
BEGIN INSERT INTO space_view_event(space_id,domain,object_id,change_kind) SELECT (SELECT space_id FROM task WHERE id=OLD.task_id),'w2f_task_snapshot',OLD.task_id,'delete' WHERE (SELECT space_id FROM task WHERE id=OLD.task_id) IS NOT NULL; END;
CREATE TRIGGER e0_view_w2f_inbound_insert AFTER INSERT ON w2f_inbound
BEGIN INSERT INTO space_view_event(space_id,domain,object_id,change_kind) SELECT (SELECT space_id FROM task WHERE id=NEW.task_id),'w2f_inbound',NEW.event_id,'insert' WHERE (SELECT space_id FROM task WHERE id=NEW.task_id) IS NOT NULL; END;
CREATE TRIGGER e0_view_w2f_inbound_update AFTER UPDATE ON w2f_inbound
BEGIN INSERT INTO space_view_event(space_id,domain,object_id,change_kind) SELECT (SELECT space_id FROM task WHERE id=NEW.task_id),'w2f_inbound',NEW.event_id,'update' WHERE (SELECT space_id FROM task WHERE id=NEW.task_id) IS NOT NULL; END;
CREATE TRIGGER e0_view_w2f_inbound_delete AFTER DELETE ON w2f_inbound
BEGIN INSERT INTO space_view_event(space_id,domain,object_id,change_kind) SELECT (SELECT space_id FROM task WHERE id=OLD.task_id),'w2f_inbound',OLD.event_id,'delete' WHERE (SELECT space_id FROM task WHERE id=OLD.task_id) IS NOT NULL; END;
CREATE TRIGGER e0_view_w2f_delivery_insert AFTER INSERT ON w2f_delivery
BEGIN INSERT INTO space_view_event(space_id,domain,object_id,change_kind) SELECT (SELECT space_id FROM task WHERE id=NEW.task_id),'w2f_delivery',NEW.id,'insert' WHERE (SELECT space_id FROM task WHERE id=NEW.task_id) IS NOT NULL; END;
CREATE TRIGGER e0_view_w2f_delivery_update AFTER UPDATE ON w2f_delivery
BEGIN INSERT INTO space_view_event(space_id,domain,object_id,change_kind) SELECT (SELECT space_id FROM task WHERE id=NEW.task_id),'w2f_delivery',NEW.id,'update' WHERE (SELECT space_id FROM task WHERE id=NEW.task_id) IS NOT NULL; END;
CREATE TRIGGER e0_view_w2f_delivery_delete AFTER DELETE ON w2f_delivery
BEGIN INSERT INTO space_view_event(space_id,domain,object_id,change_kind) SELECT (SELECT space_id FROM task WHERE id=OLD.task_id),'w2f_delivery',OLD.id,'delete' WHERE (SELECT space_id FROM task WHERE id=OLD.task_id) IS NOT NULL; END;
CREATE TRIGGER e0_view_w2f_question_insert AFTER INSERT ON w2f_question
BEGIN INSERT INTO space_view_event(space_id,domain,object_id,change_kind) SELECT (SELECT space_id FROM task WHERE id=NEW.task_id),'w2f_question',NEW.id,'insert' WHERE (SELECT space_id FROM task WHERE id=NEW.task_id) IS NOT NULL; END;
CREATE TRIGGER e0_view_w2f_question_update AFTER UPDATE ON w2f_question
BEGIN INSERT INTO space_view_event(space_id,domain,object_id,change_kind) SELECT (SELECT space_id FROM task WHERE id=NEW.task_id),'w2f_question',NEW.id,'update' WHERE (SELECT space_id FROM task WHERE id=NEW.task_id) IS NOT NULL; END;
CREATE TRIGGER e0_view_w2f_question_delete AFTER DELETE ON w2f_question
BEGIN INSERT INTO space_view_event(space_id,domain,object_id,change_kind) SELECT (SELECT space_id FROM task WHERE id=OLD.task_id),'w2f_question',OLD.id,'delete' WHERE (SELECT space_id FROM task WHERE id=OLD.task_id) IS NOT NULL; END;
CREATE TRIGGER e0_view_w2f_candidate_insert AFTER INSERT ON w2f_candidate
BEGIN INSERT INTO space_view_event(space_id,domain,object_id,change_kind) SELECT (SELECT space_id FROM task WHERE id=NEW.task_id),'w2f_candidate',NEW.id,'insert' WHERE (SELECT space_id FROM task WHERE id=NEW.task_id) IS NOT NULL; END;
CREATE TRIGGER e0_view_w2f_candidate_update AFTER UPDATE ON w2f_candidate
BEGIN INSERT INTO space_view_event(space_id,domain,object_id,change_kind) SELECT (SELECT space_id FROM task WHERE id=NEW.task_id),'w2f_candidate',NEW.id,'update' WHERE (SELECT space_id FROM task WHERE id=NEW.task_id) IS NOT NULL; END;
CREATE TRIGGER e0_view_w2f_candidate_delete AFTER DELETE ON w2f_candidate
BEGIN INSERT INTO space_view_event(space_id,domain,object_id,change_kind) SELECT (SELECT space_id FROM task WHERE id=OLD.task_id),'w2f_candidate',OLD.id,'delete' WHERE (SELECT space_id FROM task WHERE id=OLD.task_id) IS NOT NULL; END;
CREATE TRIGGER e0_view_w2f_work_item_fact_insert AFTER INSERT ON w2f_work_item_fact
BEGIN INSERT INTO space_view_event(space_id,domain,object_id,change_kind) SELECT (SELECT space_id FROM task WHERE id=NEW.task_id),'w2f_work_item_fact',NEW.work_item_id,'insert' WHERE (SELECT space_id FROM task WHERE id=NEW.task_id) IS NOT NULL; END;
CREATE TRIGGER e0_view_w2f_work_item_fact_update AFTER UPDATE ON w2f_work_item_fact
BEGIN INSERT INTO space_view_event(space_id,domain,object_id,change_kind) SELECT (SELECT space_id FROM task WHERE id=NEW.task_id),'w2f_work_item_fact',NEW.work_item_id,'update' WHERE (SELECT space_id FROM task WHERE id=NEW.task_id) IS NOT NULL; END;
CREATE TRIGGER e0_view_w2f_work_item_fact_delete AFTER DELETE ON w2f_work_item_fact
BEGIN INSERT INTO space_view_event(space_id,domain,object_id,change_kind) SELECT (SELECT space_id FROM task WHERE id=OLD.task_id),'w2f_work_item_fact',OLD.work_item_id,'delete' WHERE (SELECT space_id FROM task WHERE id=OLD.task_id) IS NOT NULL; END;
CREATE TRIGGER e0_view_w2f_dependency_fact_insert AFTER INSERT ON w2f_dependency_fact
BEGIN INSERT INTO space_view_event(space_id,domain,object_id,change_kind) SELECT (SELECT space_id FROM task WHERE id=NEW.task_id),'w2f_dependency_fact',NEW.dependency_id,'insert' WHERE (SELECT space_id FROM task WHERE id=NEW.task_id) IS NOT NULL; END;
CREATE TRIGGER e0_view_w2f_dependency_fact_update AFTER UPDATE ON w2f_dependency_fact
BEGIN INSERT INTO space_view_event(space_id,domain,object_id,change_kind) SELECT (SELECT space_id FROM task WHERE id=NEW.task_id),'w2f_dependency_fact',NEW.dependency_id,'update' WHERE (SELECT space_id FROM task WHERE id=NEW.task_id) IS NOT NULL; END;
CREATE TRIGGER e0_view_w2f_dependency_fact_delete AFTER DELETE ON w2f_dependency_fact
BEGIN INSERT INTO space_view_event(space_id,domain,object_id,change_kind) SELECT (SELECT space_id FROM task WHERE id=OLD.task_id),'w2f_dependency_fact',OLD.dependency_id,'delete' WHERE (SELECT space_id FROM task WHERE id=OLD.task_id) IS NOT NULL; END;
CREATE TRIGGER e0_view_w2f_run_insert AFTER INSERT ON w2f_run
BEGIN INSERT INTO space_view_event(space_id,domain,object_id,change_kind) SELECT NEW.space_id,'w2f_run',NEW.id,'insert' WHERE NEW.space_id IS NOT NULL; END;
CREATE TRIGGER e0_view_w2f_run_update AFTER UPDATE ON w2f_run
BEGIN INSERT INTO space_view_event(space_id,domain,object_id,change_kind) SELECT NEW.space_id,'w2f_run',NEW.id,'update' WHERE NEW.space_id IS NOT NULL; END;
CREATE TRIGGER e0_view_w2f_run_delete AFTER DELETE ON w2f_run
BEGIN INSERT INTO space_view_event(space_id,domain,object_id,change_kind) SELECT OLD.space_id,'w2f_run',OLD.id,'delete' WHERE OLD.space_id IS NOT NULL; END;
CREATE TRIGGER e0_view_w2f_validation_insert AFTER INSERT ON w2f_validation
BEGIN INSERT INTO space_view_event(space_id,domain,object_id,change_kind) SELECT (SELECT t.space_id FROM w2f_candidate c JOIN task t ON t.id=c.task_id WHERE c.id=NEW.candidate_id),'w2f_validation',NEW.candidate_id,'insert' WHERE (SELECT t.space_id FROM w2f_candidate c JOIN task t ON t.id=c.task_id WHERE c.id=NEW.candidate_id) IS NOT NULL; END;
CREATE TRIGGER e0_view_w2f_validation_update AFTER UPDATE ON w2f_validation
BEGIN INSERT INTO space_view_event(space_id,domain,object_id,change_kind) SELECT (SELECT t.space_id FROM w2f_candidate c JOIN task t ON t.id=c.task_id WHERE c.id=NEW.candidate_id),'w2f_validation',NEW.candidate_id,'update' WHERE (SELECT t.space_id FROM w2f_candidate c JOIN task t ON t.id=c.task_id WHERE c.id=NEW.candidate_id) IS NOT NULL; END;
CREATE TRIGGER e0_view_w2f_validation_delete AFTER DELETE ON w2f_validation
BEGIN INSERT INTO space_view_event(space_id,domain,object_id,change_kind) SELECT (SELECT t.space_id FROM w2f_candidate c JOIN task t ON t.id=c.task_id WHERE c.id=OLD.candidate_id),'w2f_validation',OLD.candidate_id,'delete' WHERE (SELECT t.space_id FROM w2f_candidate c JOIN task t ON t.id=c.task_id WHERE c.id=OLD.candidate_id) IS NOT NULL; END;
CREATE TRIGGER e0_view_w2f_review_insert AFTER INSERT ON w2f_review
BEGIN INSERT INTO space_view_event(space_id,domain,object_id,change_kind) SELECT (SELECT t.space_id FROM w2f_candidate c JOIN task t ON t.id=c.task_id WHERE c.id=NEW.candidate_id),'w2f_review',NEW.candidate_id,'insert' WHERE (SELECT t.space_id FROM w2f_candidate c JOIN task t ON t.id=c.task_id WHERE c.id=NEW.candidate_id) IS NOT NULL; END;
CREATE TRIGGER e0_view_w2f_review_update AFTER UPDATE ON w2f_review
BEGIN INSERT INTO space_view_event(space_id,domain,object_id,change_kind) SELECT (SELECT t.space_id FROM w2f_candidate c JOIN task t ON t.id=c.task_id WHERE c.id=NEW.candidate_id),'w2f_review',NEW.candidate_id,'update' WHERE (SELECT t.space_id FROM w2f_candidate c JOIN task t ON t.id=c.task_id WHERE c.id=NEW.candidate_id) IS NOT NULL; END;
CREATE TRIGGER e0_view_w2f_review_delete AFTER DELETE ON w2f_review
BEGIN INSERT INTO space_view_event(space_id,domain,object_id,change_kind) SELECT (SELECT t.space_id FROM w2f_candidate c JOIN task t ON t.id=c.task_id WHERE c.id=OLD.candidate_id),'w2f_review',OLD.candidate_id,'delete' WHERE (SELECT t.space_id FROM w2f_candidate c JOIN task t ON t.id=c.task_id WHERE c.id=OLD.candidate_id) IS NOT NULL; END;
CREATE TRIGGER e0_view_w2f_acceptance_candidate_insert AFTER INSERT ON w2f_acceptance_candidate
BEGIN INSERT INTO space_view_event(space_id,domain,object_id,change_kind) SELECT (SELECT t.space_id FROM w2f_candidate c JOIN task t ON t.id=c.task_id WHERE c.id=NEW.candidate_id),'w2f_acceptance_candidate',NEW.candidate_id,'insert' WHERE (SELECT t.space_id FROM w2f_candidate c JOIN task t ON t.id=c.task_id WHERE c.id=NEW.candidate_id) IS NOT NULL; END;
CREATE TRIGGER e0_view_w2f_acceptance_candidate_update AFTER UPDATE ON w2f_acceptance_candidate
BEGIN INSERT INTO space_view_event(space_id,domain,object_id,change_kind) SELECT (SELECT t.space_id FROM w2f_candidate c JOIN task t ON t.id=c.task_id WHERE c.id=NEW.candidate_id),'w2f_acceptance_candidate',NEW.candidate_id,'update' WHERE (SELECT t.space_id FROM w2f_candidate c JOIN task t ON t.id=c.task_id WHERE c.id=NEW.candidate_id) IS NOT NULL; END;
CREATE TRIGGER e0_view_w2f_acceptance_candidate_delete AFTER DELETE ON w2f_acceptance_candidate
BEGIN INSERT INTO space_view_event(space_id,domain,object_id,change_kind) SELECT (SELECT t.space_id FROM w2f_candidate c JOIN task t ON t.id=c.task_id WHERE c.id=OLD.candidate_id),'w2f_acceptance_candidate',OLD.candidate_id,'delete' WHERE (SELECT t.space_id FROM w2f_candidate c JOIN task t ON t.id=c.task_id WHERE c.id=OLD.candidate_id) IS NOT NULL; END;
CREATE TRIGGER e0_view_w2f_answer_insert AFTER INSERT ON w2f_answer
BEGIN INSERT INTO space_view_event(space_id,domain,object_id,change_kind) SELECT (SELECT t.space_id FROM w2f_question q JOIN task t ON t.id=q.task_id WHERE q.id=NEW.question_id),'w2f_answer',NEW.question_id,'insert' WHERE (SELECT t.space_id FROM w2f_question q JOIN task t ON t.id=q.task_id WHERE q.id=NEW.question_id) IS NOT NULL; END;
CREATE TRIGGER e0_view_w2f_answer_update AFTER UPDATE ON w2f_answer
BEGIN INSERT INTO space_view_event(space_id,domain,object_id,change_kind) SELECT (SELECT t.space_id FROM w2f_question q JOIN task t ON t.id=q.task_id WHERE q.id=NEW.question_id),'w2f_answer',NEW.question_id,'update' WHERE (SELECT t.space_id FROM w2f_question q JOIN task t ON t.id=q.task_id WHERE q.id=NEW.question_id) IS NOT NULL; END;
CREATE TRIGGER e0_view_w2f_answer_delete AFTER DELETE ON w2f_answer
BEGIN INSERT INTO space_view_event(space_id,domain,object_id,change_kind) SELECT (SELECT t.space_id FROM w2f_question q JOIN task t ON t.id=q.task_id WHERE q.id=OLD.question_id),'w2f_answer',OLD.question_id,'delete' WHERE (SELECT t.space_id FROM w2f_question q JOIN task t ON t.id=q.task_id WHERE q.id=OLD.question_id) IS NOT NULL; END;
CREATE TRIGGER e0_view_reservation_insert AFTER INSERT ON reservation
BEGIN INSERT INTO space_view_event(space_id,domain,object_id,change_kind) SELECT (SELECT space_id FROM task WHERE id=NEW.task_id),'reservation',NEW.id,'insert' WHERE (SELECT space_id FROM task WHERE id=NEW.task_id) IS NOT NULL; END;
CREATE TRIGGER e0_view_reservation_update AFTER UPDATE ON reservation
BEGIN INSERT INTO space_view_event(space_id,domain,object_id,change_kind) SELECT (SELECT space_id FROM task WHERE id=NEW.task_id),'reservation',NEW.id,'update' WHERE (SELECT space_id FROM task WHERE id=NEW.task_id) IS NOT NULL; END;
CREATE TRIGGER e0_view_reservation_delete AFTER DELETE ON reservation
BEGIN INSERT INTO space_view_event(space_id,domain,object_id,change_kind) SELECT (SELECT space_id FROM task WHERE id=OLD.task_id),'reservation',OLD.id,'delete' WHERE (SELECT space_id FROM task WHERE id=OLD.task_id) IS NOT NULL; END;
CREATE TRIGGER e0_view_budget_account_insert AFTER INSERT ON budget_account
BEGIN INSERT INTO space_view_event(space_id,domain,object_id,change_kind) SELECT CASE WHEN NEW.scope='space' THEN NEW.owner_id ELSE (SELECT space_id FROM task WHERE id=NEW.owner_id) END,'budget_account',NEW.id,'insert' WHERE CASE WHEN NEW.scope='space' THEN NEW.owner_id ELSE (SELECT space_id FROM task WHERE id=NEW.owner_id) END IS NOT NULL; END;
CREATE TRIGGER e0_view_budget_account_update AFTER UPDATE ON budget_account
BEGIN INSERT INTO space_view_event(space_id,domain,object_id,change_kind) SELECT CASE WHEN NEW.scope='space' THEN NEW.owner_id ELSE (SELECT space_id FROM task WHERE id=NEW.owner_id) END,'budget_account',NEW.id,'update' WHERE CASE WHEN NEW.scope='space' THEN NEW.owner_id ELSE (SELECT space_id FROM task WHERE id=NEW.owner_id) END IS NOT NULL; END;
CREATE TRIGGER e0_view_budget_account_delete AFTER DELETE ON budget_account
BEGIN INSERT INTO space_view_event(space_id,domain,object_id,change_kind) SELECT CASE WHEN OLD.scope='space' THEN OLD.owner_id ELSE (SELECT space_id FROM task WHERE id=OLD.owner_id) END,'budget_account',OLD.id,'delete' WHERE CASE WHEN OLD.scope='space' THEN OLD.owner_id ELSE (SELECT space_id FROM task WHERE id=OLD.owner_id) END IS NOT NULL; END;
CREATE TRIGGER e0_view_decision_insert AFTER INSERT ON decision
BEGIN INSERT INTO space_view_event(space_id,domain,object_id,change_kind) SELECT (SELECT b.space_id FROM batch_attempt a JOIN router_batch b ON b.id=a.batch_id WHERE a.id=NEW.attempt_id),'decision',NEW.id,'insert' WHERE (SELECT b.space_id FROM batch_attempt a JOIN router_batch b ON b.id=a.batch_id WHERE a.id=NEW.attempt_id) IS NOT NULL; END;
CREATE TRIGGER e0_view_trigger_insert AFTER INSERT ON trigger
BEGIN INSERT INTO space_view_event(space_id,domain,object_id,change_kind) SELECT (SELECT space_id FROM thread WHERE id=NEW.thread_id),'trigger',NEW.id,'insert' WHERE (SELECT space_id FROM thread WHERE id=NEW.thread_id) IS NOT NULL; END;
CREATE TRIGGER e0_view_trigger_update AFTER UPDATE ON trigger
BEGIN INSERT INTO space_view_event(space_id,domain,object_id,change_kind) SELECT (SELECT space_id FROM thread WHERE id=NEW.thread_id),'trigger',NEW.id,'update' WHERE (SELECT space_id FROM thread WHERE id=NEW.thread_id) IS NOT NULL; END;
CREATE TRIGGER e0_view_router_batch_insert AFTER INSERT ON router_batch
BEGIN INSERT INTO space_view_event(space_id,domain,object_id,change_kind) SELECT NEW.space_id,'router_batch',NEW.id,'insert' WHERE NEW.space_id IS NOT NULL; END;
CREATE TRIGGER e0_view_router_batch_update AFTER UPDATE ON router_batch
BEGIN INSERT INTO space_view_event(space_id,domain,object_id,change_kind) SELECT NEW.space_id,'router_batch',NEW.id,'update' WHERE NEW.space_id IS NOT NULL; END;
CREATE TRIGGER e0_view_batch_attempt_insert AFTER INSERT ON batch_attempt
BEGIN INSERT INTO space_view_event(space_id,domain,object_id,change_kind) SELECT (SELECT space_id FROM router_batch WHERE id=NEW.batch_id),'batch_attempt',NEW.id,'insert' WHERE (SELECT space_id FROM router_batch WHERE id=NEW.batch_id) IS NOT NULL; END;
CREATE TRIGGER e0_view_batch_attempt_update AFTER UPDATE ON batch_attempt
BEGIN INSERT INTO space_view_event(space_id,domain,object_id,change_kind) SELECT (SELECT space_id FROM router_batch WHERE id=NEW.batch_id),'batch_attempt',NEW.id,'update' WHERE (SELECT space_id FROM router_batch WHERE id=NEW.batch_id) IS NOT NULL; END;


CREATE TABLE input_context_ref (
 input_id TEXT PRIMARY KEY NOT NULL REFERENCES input_submission(id),
 space_id TEXT NOT NULL REFERENCES space(id), task_id TEXT NOT NULL REFERENCES task(id),
 task_revision INTEGER NOT NULL CHECK(task_revision>=1), work_item_id TEXT
) STRICT;
CREATE TRIGGER icr_binding BEFORE INSERT ON input_context_ref
WHEN NOT EXISTS(SELECT 1 FROM input_submission s JOIN task t ON t.id=NEW.task_id
 WHERE s.id=NEW.input_id AND s.target_kind='router' AND s.space_id=NEW.space_id
 AND t.space_id=NEW.space_id AND t.revision=NEW.task_revision)
 OR (NEW.work_item_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM w2f_work_item_current w
 WHERE w.work_item_id=NEW.work_item_id AND w.task_id=NEW.task_id AND w.task_revision=NEW.task_revision))
BEGIN SELECT RAISE(ABORT,'E_STALE_CONTEXT:input-context'); END;


CREATE TABLE question_option_set (
 question_id TEXT PRIMARY KEY NOT NULL REFERENCES w2f_question(id),
 artifact_id TEXT NOT NULL REFERENCES artifact(id), options_digest TEXT NOT NULL CHECK(length(options_digest)=64),
 options_json TEXT NOT NULL CHECK(json_valid(options_json) AND json_type(options_json)='array'),
 created_at TEXT NOT NULL
) STRICT;
CREATE TRIGGER qos_binding BEFORE INSERT ON question_option_set
WHEN NOT EXISTS(SELECT 1 FROM w2f_question q JOIN task t ON t.id=q.task_id JOIN thread th ON th.id=q.thread_id
 JOIN artifact a ON a.id=NEW.artifact_id WHERE q.id=NEW.question_id AND t.space_id=th.space_id
 AND q.status='open' AND q.status_version=0 AND a.digest=NEW.options_digest)
 OR json_array_length(NEW.options_json)>32
 OR EXISTS(SELECT 1 FROM json_each(NEW.options_json) j WHERE json_type(j.value)<>'object'
 OR json_type(j.value,'$.id') IS NOT 'text' OR length(json_extract(j.value,'$.id')) NOT BETWEEN 1 AND 128
 OR json_type(j.value,'$.label') IS NOT 'text' OR length(json_extract(j.value,'$.label')) NOT BETWEEN 1 AND 1000
 OR (SELECT count(*) FROM json_each(j.value))<>2)
 OR (SELECT count(DISTINCT json_extract(value,'$.id')) FROM json_each(NEW.options_json))<>json_array_length(NEW.options_json)
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:question-options'); END;
CREATE TABLE question_answer_request (
 id TEXT PRIMARY KEY NOT NULL, space_id TEXT NOT NULL REFERENCES space(id), actor_id TEXT NOT NULL,
 request_id TEXT NOT NULL, request_digest TEXT NOT NULL CHECK(length(request_digest)=64),
 question_id TEXT NOT NULL REFERENCES w2f_question(id), question_revision INTEGER NOT NULL CHECK(question_revision>=1),
 expected_status_version INTEGER NOT NULL CHECK(expected_status_version>=0),
 answer_mode TEXT NOT NULL CHECK(answer_mode IN ('current','historical')), option_id TEXT,
 event_id TEXT NOT NULL UNIQUE REFERENCES event(id),
 answer_id TEXT NOT NULL UNIQUE REFERENCES w2f_answer(id) DEFERRABLE INITIALLY DEFERRED,
 answer_digest TEXT NOT NULL CHECK(length(answer_digest)=64), created_at TEXT NOT NULL,
 UNIQUE(space_id,actor_id,request_id)
) STRICT;
CREATE TRIGGER qar_binding BEFORE INSERT ON question_answer_request
WHEN NOT EXISTS(SELECT 1 FROM w2f_question q JOIN task t ON t.id=q.task_id
 JOIN thread th ON th.id=q.thread_id JOIN event e ON e.id=NEW.event_id
 WHERE q.id=NEW.question_id AND q.task_revision=NEW.question_revision AND q.status_version=NEW.expected_status_version
 AND q.status IN ('open','answered') AND t.space_id=NEW.space_id AND th.space_id=NEW.space_id
 AND e.thread_id=q.thread_id AND e.space_id=NEW.space_id AND e.actor_kind='human' AND e.actor_id=NEW.actor_id
 AND ((NEW.answer_mode='current' AND t.revision=q.task_revision) OR (NEW.answer_mode='historical' AND t.revision>q.task_revision)))
 OR (NEW.option_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM question_option_set s,json_each(s.options_json) j
 WHERE s.question_id=NEW.question_id AND json_extract(j.value,'$.id')=NEW.option_id))
BEGIN SELECT RAISE(ABORT,'E_STALE_CONTEXT:question-answer'); END;
CREATE TRIGGER qar_answer_binding BEFORE INSERT ON w2f_answer
WHEN EXISTS(SELECT 1 FROM question_answer_request r WHERE r.answer_id=NEW.id)
 AND NOT EXISTS(SELECT 1 FROM question_answer_request r JOIN w2f_question q ON q.id=r.question_id
 WHERE r.answer_id=NEW.id AND r.question_id=NEW.question_id AND q.task_id=NEW.task_id
 AND r.question_revision=NEW.task_revision AND r.event_id=NEW.answer_event_id
 AND r.actor_id=NEW.answered_by AND r.answer_digest=NEW.answer_digest)
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:answer-request-binding'); END;

CREATE TABLE api_operation (
 id TEXT PRIMARY KEY NOT NULL, space_id TEXT NOT NULL REFERENCES space(id), actor_id TEXT NOT NULL,
 request_id TEXT NOT NULL, request_digest TEXT NOT NULL CHECK(length(request_digest)=64),
 kind TEXT NOT NULL CHECK(kind IN ('router_input','worker_input','question_answer','control')),
 input_id TEXT UNIQUE REFERENCES input_submission(id), intent_id TEXT UNIQUE REFERENCES control_intent(id),
 answer_request_id TEXT UNIQUE REFERENCES question_answer_request(id),
 action TEXT, task_id TEXT REFERENCES task(id), task_revision INTEGER, work_item_id TEXT,
 assignment_id TEXT REFERENCES assignment(id), lease_epoch INTEGER, thread_id TEXT REFERENCES thread(id),
 target_json TEXT NOT NULL CHECK(json_valid(target_json) AND json_type(target_json)='object'),
 expected_json TEXT NOT NULL CHECK(json_valid(expected_json) AND json_type(expected_json)='object'),
 request_json TEXT NOT NULL CHECK(json_valid(request_json) AND json_type(request_json)='object'), created_at TEXT NOT NULL,
 UNIQUE(space_id,actor_id,request_id),
 CHECK((kind IN ('router_input','worker_input') AND input_id IS NOT NULL AND intent_id IS NULL AND answer_request_id IS NULL)
 OR (kind='control' AND intent_id IS NOT NULL AND input_id IS NULL AND answer_request_id IS NULL)
 OR (kind='question_answer' AND answer_request_id IS NOT NULL AND input_id IS NULL AND intent_id IS NULL))
) STRICT;
CREATE TRIGGER apo_binding BEFORE INSERT ON api_operation
WHEN (NEW.kind IN ('router_input','worker_input') AND NOT EXISTS(SELECT 1 FROM input_submission s
 LEFT JOIN control_target c ON c.id=s.control_target_id WHERE s.id=NEW.input_id AND s.space_id=NEW.space_id
 AND s.actor_id=NEW.actor_id AND s.idempotency_key=NEW.request_id AND s.request_digest=NEW.request_digest
 AND NEW.thread_id=s.thread_id AND ((NEW.kind='router_input' AND s.target_kind='router' AND NEW.task_id IS NULL
 AND NEW.task_revision IS NULL AND NEW.work_item_id IS NULL AND NEW.assignment_id IS NULL AND NEW.lease_epoch IS NULL)
 OR (NEW.kind='worker_input' AND s.target_kind='worker' AND NEW.task_id=c.task_id AND NEW.task_revision=s.expected_task_revision
 AND NEW.work_item_id=c.work_item_id AND NEW.assignment_id=c.assignment_id AND NEW.lease_epoch=c.lease_epoch))))
 OR (NEW.kind='control' AND NOT EXISTS(SELECT 1 FROM control_intent i JOIN control_target c ON c.id=i.target_id
 WHERE i.id=NEW.intent_id AND i.space_id=NEW.space_id AND i.actor_id=NEW.actor_id AND i.idempotency_key=NEW.request_id
 AND i.request_digest=NEW.request_digest AND NEW.action=i.kind AND NEW.task_id=c.task_id
 AND NEW.task_revision=i.expected_task_revision AND NEW.work_item_id IS c.work_item_id
 AND NEW.assignment_id IS c.assignment_id AND NEW.lease_epoch IS c.lease_epoch))
 OR (NEW.kind='question_answer' AND NOT EXISTS(SELECT 1 FROM question_answer_request r JOIN w2f_question q ON q.id=r.question_id
 WHERE r.id=NEW.answer_request_id AND r.space_id=NEW.space_id AND r.actor_id=NEW.actor_id
 AND r.request_id=NEW.request_id AND r.request_digest=NEW.request_digest AND NEW.task_id=q.task_id
 AND NEW.task_revision=r.question_revision AND NEW.thread_id=q.thread_id AND NEW.assignment_id IS NULL AND NEW.lease_epoch IS NULL))
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:operation-binding'); END;
CREATE TABLE api_operation_receipt (
 operation_id TEXT PRIMARY KEY NOT NULL REFERENCES api_operation(id),
 state TEXT NOT NULL CHECK(state IN ('applied','rejected','blocked')), code TEXT, completed_at TEXT NOT NULL,
 CHECK((state='applied' AND code IS NULL) OR (state='rejected' AND code IS NOT NULL AND code<>'E_UNKNOWN_RESULT')
 OR (state='blocked' AND code='E_UNKNOWN_RESULT'))
) STRICT;
CREATE TRIGGER aor_binding BEFORE INSERT ON api_operation_receipt
WHEN EXISTS(SELECT 1 FROM api_operation o WHERE o.id=NEW.operation_id AND o.kind='control'
 AND NOT EXISTS(SELECT 1 FROM control_receipt r WHERE r.intent_id=o.intent_id AND r.state=NEW.state
 AND r.code IS NEW.code AND r.completed_at=NEW.completed_at))
 OR (NEW.state='applied' AND EXISTS(SELECT 1 FROM api_operation o WHERE o.id=NEW.operation_id AND o.kind='question_answer'
 AND NOT EXISTS(SELECT 1 FROM question_answer_request r JOIN w2f_answer a ON a.id=r.answer_id WHERE r.id=o.answer_request_id)))
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:operation-receipt'); END;


CREATE TABLE operation_effect_set (
 operation_id TEXT NOT NULL REFERENCES api_operation(id), domain TEXT NOT NULL CHECK(domain IN ('delivery','runner','job','adoption')),
 disposition TEXT NOT NULL CHECK(disposition IN ('undetermined','required','not_applicable')),
 sealed INTEGER NOT NULL DEFAULT 0 CHECK(sealed IN (0,1)), version INTEGER NOT NULL DEFAULT 1 CHECK(version>=1),
 inventory_ref TEXT, PRIMARY KEY(operation_id,domain),
 CHECK((sealed=0 AND disposition='undetermined' AND inventory_ref IS NULL)
 OR (sealed=1 AND disposition<>'undetermined' AND length(inventory_ref)>0))
) STRICT;
CREATE TABLE operation_effect_item (
 id TEXT PRIMARY KEY NOT NULL, operation_id TEXT NOT NULL, domain TEXT NOT NULL,
 goal TEXT NOT NULL CHECK(goal IN ('delivered','stopped','ready','adopted')),
 task_id TEXT REFERENCES task(id), task_revision INTEGER, work_item_id TEXT,
 assignment_id TEXT REFERENCES assignment(id), lease_epoch INTEGER,
 run_namespace TEXT NOT NULL CHECK(run_namespace IN ('core','service')), run_id TEXT NOT NULL,
 run_epoch INTEGER NOT NULL CHECK(run_epoch>=0), job_id TEXT REFERENCES job(id), delivery_id TEXT REFERENCES w2f_delivery(id),
 requested_revision INTEGER, created_at TEXT NOT NULL,
 FOREIGN KEY(operation_id,domain) REFERENCES operation_effect_set(operation_id,domain),
 CHECK((domain='delivery' AND goal='delivered') OR (domain='runner' AND goal IN ('stopped','ready'))
 OR (domain='job' AND goal='stopped') OR (domain='adoption' AND goal='adopted')),
 CHECK((domain='job')=(job_id IS NOT NULL)),
 CHECK(domain<>'adoption' OR (assignment_id IS NOT NULL AND lease_epoch IS NOT NULL AND requested_revision>=1)),
 UNIQUE(operation_id,domain,run_namespace,run_id,run_epoch,job_id)
) STRICT;
CREATE TRIGGER oes_initial BEFORE INSERT ON operation_effect_set
WHEN NEW.sealed<>0 OR NEW.version<>1 OR NEW.disposition<>'undetermined'
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:effect-inventory'); END;
CREATE TRIGGER oes_seal BEFORE UPDATE ON operation_effect_set
WHEN OLD.sealed=1 OR NEW.operation_id IS NOT OLD.operation_id OR NEW.domain IS NOT OLD.domain
 OR NEW.version<>OLD.version+1 OR NEW.sealed<>1
 OR (NEW.disposition='required' AND NOT EXISTS(SELECT 1 FROM operation_effect_item i WHERE i.operation_id=NEW.operation_id AND i.domain=NEW.domain))
 OR (NEW.disposition='not_applicable' AND EXISTS(SELECT 1 FROM operation_effect_item i WHERE i.operation_id=NEW.operation_id AND i.domain=NEW.domain))
 OR (NEW.disposition='not_applicable' AND EXISTS(SELECT 1 FROM api_operation o WHERE o.id=NEW.operation_id
 AND ((o.kind IN ('router_input','worker_input') AND NEW.domain='delivery') OR (o.kind='worker_input' AND NEW.domain='adoption')
 OR (o.kind='control' AND o.action='revise' AND NEW.domain IN ('delivery','adoption'))
 OR (o.kind='control' AND o.action='resume' AND NEW.domain='runner'))))
 OR EXISTS(SELECT 1 FROM api_operation o JOIN w2f_run r ON r.task_id=o.task_id
 WHERE o.id=NEW.operation_id AND o.kind='control' AND o.action IN ('pause','cancel','revise') AND NEW.domain='runner'
 AND r.state<>'stopped' AND (o.assignment_id IS NULL OR (r.assignment_id=o.assignment_id AND r.lease_epoch=o.lease_epoch))
 AND NOT EXISTS(SELECT 1 FROM operation_effect_item i WHERE i.operation_id=o.id AND i.domain='runner'
 AND i.run_namespace='core' AND i.run_id=r.id AND i.run_epoch=COALESCE(r.lease_epoch,r.owner_epoch)))
 OR EXISTS(SELECT 1 FROM api_operation o JOIN job j ON j.task_id=o.task_id
 WHERE o.id=NEW.operation_id AND o.kind='control' AND o.action IN ('pause','cancel','revise') AND NEW.domain='job'
 AND j.state NOT IN ('STOPPED','SUCCEEDED','FAILED')
 AND (o.assignment_id IS NULL OR EXISTS(SELECT 1 FROM assignment a WHERE a.id=o.assignment_id AND a.run_id=j.run_id AND a.lease_epoch=j.lease_epoch))
 AND NOT EXISTS(SELECT 1 FROM operation_effect_item i WHERE i.operation_id=o.id AND i.domain='job' AND i.job_id=j.id))
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:effect-inventory'); END;
CREATE TRIGGER oei_binding BEFORE INSERT ON operation_effect_item
WHEN NOT EXISTS(SELECT 1 FROM operation_effect_set s JOIN api_operation o ON o.id=s.operation_id
WHERE s.operation_id=NEW.operation_id AND s.domain=NEW.domain AND s.sealed=0
 AND EXISTS(SELECT 1 FROM api_operation_receipt r WHERE r.operation_id=o.id AND r.state IN ('applied','blocked'))
 AND NEW.task_id IS o.task_id AND NEW.task_revision IS o.task_revision
 AND (o.work_item_id IS NULL OR NEW.work_item_id=o.work_item_id)
 AND (o.assignment_id IS NULL OR (NEW.assignment_id=o.assignment_id AND NEW.lease_epoch=o.lease_epoch))
 AND (NEW.domain<>'runner' OR (o.action='resume' AND NEW.goal='ready') OR (o.action IN ('pause','cancel','revise') AND NEW.goal='stopped')))
 OR NOT EXISTS(SELECT 1 FROM api_operation o WHERE o.id=NEW.operation_id AND (
 (NEW.run_namespace='core' AND EXISTS(SELECT 1 FROM w2f_run r WHERE r.id=NEW.run_id AND r.space_id=o.space_id
 AND r.task_id IS NEW.task_id AND ((r.binding_kind='router' AND r.owner_epoch=NEW.run_epoch AND NEW.assignment_id IS NULL)
 OR (r.binding_kind='assignment' AND r.assignment_id=NEW.assignment_id AND r.lease_epoch=NEW.run_epoch AND NEW.lease_epoch=NEW.run_epoch))))
 OR (NEW.run_namespace='service' AND NEW.task_id IS NULL AND NEW.assignment_id IS NULL AND NEW.lease_epoch IS NULL
 AND EXISTS(SELECT 1 FROM service_run r JOIN service_activity a ON a.id=r.activity_id WHERE r.id=NEW.run_id
 AND a.space_id=o.space_id AND a.thread_id=o.thread_id AND r.owner_epoch=NEW.run_epoch))))
 OR (NEW.assignment_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM assignment a WHERE a.id=NEW.assignment_id AND a.task_id=NEW.task_id AND a.lease_epoch=NEW.lease_epoch))
 OR (NEW.domain='job' AND NOT EXISTS(SELECT 1 FROM job j WHERE j.id=NEW.job_id AND NEW.run_namespace='core'
 AND j.run_id=NEW.run_id AND j.lease_epoch=NEW.run_epoch AND j.task_id=NEW.task_id))
 OR (NEW.domain='adoption' AND NOT EXISTS(SELECT 1 FROM api_operation o WHERE o.id=NEW.operation_id
 AND NEW.requested_revision=o.task_revision+CASE WHEN o.action='revise' THEN 1 ELSE 0 END))
 OR (NEW.delivery_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM w2f_delivery d JOIN api_operation o ON o.id=NEW.operation_id
 LEFT JOIN input_submission s ON s.id=o.input_id WHERE d.id=NEW.delivery_id AND NEW.run_namespace='core'
 AND d.task_id IS NEW.task_id AND (s.id IS NULL OR d.event_id=s.event_id)))
 OR EXISTS(SELECT 1 FROM operation_effect_item i WHERE i.operation_id=NEW.operation_id AND i.domain=NEW.domain
 AND i.run_namespace=NEW.run_namespace AND i.run_id=NEW.run_id AND i.run_epoch=NEW.run_epoch AND i.job_id IS NEW.job_id)
BEGIN SELECT RAISE(ABORT,'E_STALE_CONTEXT:effect-target'); END;
CREATE TABLE operation_effect_fact (
 item_id TEXT NOT NULL REFERENCES operation_effect_item(id), sequence INTEGER NOT NULL CHECK(sequence>=1),
 state TEXT NOT NULL CHECK(state IN ('queued','running','observed','unknown','settled','failed')),
 producer TEXT NOT NULL CHECK(producer IN ('F1.delivery','F1.supervisor','Job','F1.adoption')),
 evidence_kind TEXT NOT NULL CHECK(evidence_kind IN ('dispatch','queue_ack','turn_observed','delivery_settled','exit_observed','ready_observed','job_terminal','adoption_recorded','failed_known','lost','reconciled_settled','reconciled_failed')),
 evidence_artifact_id TEXT NOT NULL REFERENCES artifact(id), evidence_digest TEXT NOT NULL CHECK(length(evidence_digest)=64),
 adopted_revision INTEGER, observed_at TEXT NOT NULL, PRIMARY KEY(item_id,sequence)
) STRICT;
CREATE VIEW operation_effect_current AS SELECT i.*,f.sequence,f.state,f.producer,f.evidence_kind,
 f.evidence_artifact_id,f.evidence_digest,f.adopted_revision,f.observed_at
 FROM operation_effect_item i LEFT JOIN operation_effect_fact f ON f.item_id=i.id
 AND f.sequence=(SELECT MAX(x.sequence) FROM operation_effect_fact x WHERE x.item_id=i.id);
CREATE TRIGGER oef_binding BEFORE INSERT ON operation_effect_fact
WHEN NOT EXISTS(SELECT 1 FROM operation_effect_item i JOIN api_operation_receipt r ON r.operation_id=i.operation_id
 JOIN operation_effect_set s ON s.operation_id=i.operation_id AND s.domain=i.domain JOIN artifact a ON a.id=NEW.evidence_artifact_id
 WHERE i.id=NEW.item_id AND r.state IN ('applied','blocked') AND s.sealed=1 AND s.disposition='required' AND a.digest=NEW.evidence_digest
 AND NEW.producer=CASE i.domain WHEN 'delivery' THEN 'F1.delivery' WHEN 'runner' THEN 'F1.supervisor' WHEN 'job' THEN 'Job' ELSE 'F1.adoption' END
 AND (NEW.state<>'settled' OR NEW.evidence_kind='reconciled_settled'
 OR (i.domain='delivery' AND NEW.evidence_kind='delivery_settled')
 OR (i.domain='runner' AND ((i.goal='stopped' AND NEW.evidence_kind='exit_observed') OR (i.goal='ready' AND NEW.evidence_kind='ready_observed')))
 OR (i.domain='job' AND NEW.evidence_kind='job_terminal')
 OR (i.domain='adoption' AND NEW.evidence_kind='adoption_recorded'))
 AND (i.domain<>'adoption' OR NEW.state<>'settled' OR NEW.adopted_revision=i.requested_revision))
 OR NEW.sequence<>COALESCE((SELECT MAX(sequence) FROM operation_effect_fact WHERE item_id=NEW.item_id),0)+1
 OR EXISTS(SELECT 1 FROM operation_effect_fact WHERE item_id=NEW.item_id AND state IN ('settled','failed'))
 OR (EXISTS(SELECT 1 FROM operation_effect_current i WHERE i.id=NEW.item_id AND i.state='unknown')
 AND NOT ((NEW.state='settled' AND NEW.evidence_kind='reconciled_settled') OR (NEW.state='failed' AND NEW.evidence_kind='reconciled_failed') OR (NEW.state='unknown' AND NEW.evidence_kind='lost')))
 OR (NEW.state='unknown' AND NEW.evidence_kind<>'lost')
 OR (NEW.state='failed' AND NEW.evidence_kind NOT IN ('failed_known','reconciled_failed'))
 OR (NEW.state='queued' AND NEW.evidence_kind NOT IN ('dispatch','queue_ack'))
BEGIN SELECT RAISE(ABORT,'E_EVIDENCE_INVALID:operation-effect'); END;
CREATE VIEW api_operation_effect AS SELECT o.id AS operation_id,
 CASE WHEN EXISTS(SELECT 1 FROM api_operation_receipt r WHERE r.operation_id=o.id AND r.state='rejected') THEN 'not_started'
 WHEN NOT EXISTS(SELECT 1 FROM api_operation_receipt r WHERE r.operation_id=o.id) THEN 'not_started'
 WHEN (SELECT count(*) FROM operation_effect_set s WHERE s.operation_id=o.id AND s.sealed=1)<>4
 OR EXISTS(SELECT 1 FROM operation_effect_current c WHERE c.operation_id=o.id AND c.state='unknown') THEN 'unknown'
 WHEN EXISTS(SELECT 1 FROM operation_effect_current c WHERE c.operation_id=o.id AND c.state='failed') THEN 'failed'
 WHEN EXISTS(SELECT 1 FROM operation_effect_current c WHERE c.operation_id=o.id AND (c.state IS NULL OR c.state='queued')) THEN 'queued'
 WHEN EXISTS(SELECT 1 FROM operation_effect_current c WHERE c.operation_id=o.id AND c.state IN ('running','observed')) THEN 'running'
 WHEN o.kind='control' AND o.action='cancel' AND o.work_item_id IS NULL AND NOT EXISTS(SELECT 1 FROM task t WHERE t.id=o.task_id AND t.revision=o.task_revision AND t.closure='cancelled' AND t.closed_at IS NOT NULL) THEN 'running'
 ELSE 'settled' END AS effect
 FROM api_operation o;

CREATE TRIGGER d1_input_context_ref_update BEFORE UPDATE ON input_context_ref
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:input_context_ref-immutable'); END;

CREATE TRIGGER d1_input_context_ref_delete BEFORE DELETE ON input_context_ref
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:input_context_ref-immutable'); END;

CREATE TRIGGER d1_question_option_set_update BEFORE UPDATE ON question_option_set
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:question_option_set-immutable'); END;

CREATE TRIGGER d1_question_option_set_delete BEFORE DELETE ON question_option_set
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:question_option_set-immutable'); END;

CREATE TRIGGER d1_question_answer_request_update BEFORE UPDATE ON question_answer_request
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:question_answer_request-immutable'); END;

CREATE TRIGGER d1_question_answer_request_delete BEFORE DELETE ON question_answer_request
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:question_answer_request-immutable'); END;

CREATE TRIGGER d1_api_operation_update BEFORE UPDATE ON api_operation
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:api_operation-immutable'); END;

CREATE TRIGGER d1_api_operation_delete BEFORE DELETE ON api_operation
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:api_operation-immutable'); END;

CREATE TRIGGER d1_api_operation_receipt_update BEFORE UPDATE ON api_operation_receipt
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:api_operation_receipt-immutable'); END;

CREATE TRIGGER d1_api_operation_receipt_delete BEFORE DELETE ON api_operation_receipt
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:api_operation_receipt-immutable'); END;

CREATE TRIGGER d1_operation_effect_item_update BEFORE UPDATE ON operation_effect_item
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:operation_effect_item-immutable'); END;

CREATE TRIGGER d1_operation_effect_item_delete BEFORE DELETE ON operation_effect_item
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:operation_effect_item-immutable'); END;

CREATE TRIGGER d1_operation_effect_fact_update BEFORE UPDATE ON operation_effect_fact
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:operation_effect_fact-immutable'); END;

CREATE TRIGGER d1_operation_effect_fact_delete BEFORE DELETE ON operation_effect_fact
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:operation_effect_fact-immutable'); END;

CREATE TRIGGER d1_effect_set_delete BEFORE DELETE ON operation_effect_set BEGIN SELECT RAISE(ABORT,'E_VALIDATION:effect-inventory'); END;

CREATE TRIGGER d1_view_input_context_ref_insert AFTER INSERT ON input_context_ref
BEGIN INSERT INTO space_view_event(space_id,domain,object_id,change_kind) VALUES (NEW.space_id,'input_context_ref',NEW.input_id,'insert'); END;

CREATE TRIGGER d1_view_question_answer_request_insert AFTER INSERT ON question_answer_request
BEGIN INSERT INTO space_view_event(space_id,domain,object_id,change_kind) VALUES (NEW.space_id,'question_answer_request',NEW.id,'insert'); END;

CREATE TRIGGER d1_view_question_option_set_insert AFTER INSERT ON question_option_set
BEGIN INSERT INTO space_view_event(space_id,domain,object_id,change_kind) VALUES ((SELECT t.space_id FROM w2f_question q JOIN task t ON t.id=q.task_id WHERE q.id=NEW.question_id),'question_option_set',NEW.question_id,'insert'); END;

CREATE TRIGGER d1_view_api_operation_insert AFTER INSERT ON api_operation
BEGIN INSERT INTO space_view_event(space_id,domain,object_id,change_kind) VALUES (NEW.space_id,'api_operation',NEW.id,'insert'); END;

CREATE TRIGGER d1_view_api_operation_receipt_insert AFTER INSERT ON api_operation_receipt
BEGIN INSERT INTO space_view_event(space_id,domain,object_id,change_kind) VALUES ((SELECT space_id FROM api_operation WHERE id=NEW.operation_id),'api_operation_receipt',NEW.operation_id,'insert'); END;

CREATE TRIGGER d1_view_operation_effect_set_insert AFTER INSERT ON operation_effect_set
BEGIN INSERT INTO space_view_event(space_id,domain,object_id,change_kind) VALUES ((SELECT space_id FROM api_operation WHERE id=NEW.operation_id),'operation_effect_set',NEW.operation_id,'insert'); END;

CREATE TRIGGER d1_view_operation_effect_set_update AFTER UPDATE ON operation_effect_set
BEGIN INSERT INTO space_view_event(space_id,domain,object_id,change_kind) VALUES ((SELECT space_id FROM api_operation WHERE id=NEW.operation_id),'operation_effect_set',NEW.operation_id,'update'); END;

CREATE TRIGGER d1_view_operation_effect_item_insert AFTER INSERT ON operation_effect_item
BEGIN INSERT INTO space_view_event(space_id,domain,object_id,change_kind) VALUES ((SELECT space_id FROM api_operation WHERE id=NEW.operation_id),'operation_effect_item',NEW.id,'insert'); END;

CREATE TRIGGER d1_view_operation_effect_fact_insert AFTER INSERT ON operation_effect_fact
BEGIN INSERT INTO space_view_event(space_id,domain,object_id,change_kind) VALUES ((SELECT o.space_id FROM operation_effect_item i JOIN api_operation o ON o.id=i.operation_id WHERE i.id=NEW.item_id),'operation_effect_fact',NEW.item_id,'insert'); END;
