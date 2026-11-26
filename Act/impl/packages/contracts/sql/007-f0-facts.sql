CREATE TABLE w2f_fact_profile (
  profile_id TEXT PRIMARY KEY,
  profile_version INTEGER NOT NULL CHECK (profile_version >= 1),
  dependency_mode TEXT NOT NULL CHECK (dependency_mode IN ('none','tracked')),
  review_requirement TEXT NOT NULL CHECK (review_requirement IN ('human','scripted_or_human')),
  required_domains_json TEXT NOT NULL,
  not_applicable_domains_json TEXT NOT NULL,
  evidence_ref TEXT NOT NULL,
  created_at TEXT NOT NULL
);

INSERT INTO w2f_fact_profile(
  profile_id, profile_version, dependency_mode, review_requirement,
  required_domains_json, not_applicable_domains_json, evidence_ref, created_at)
VALUES(
  'm0', 1, 'none', 'human',
  '["run","job","delivery","question","candidate","dependency","work_item"]',
  '["dependency"]',
  'w2f:fact-profile:m0:1',
  strftime('%Y-%m-%dT%H:%M:%fZ','now'));





CREATE TABLE w2f_task_fact_state (
  task_id TEXT NOT NULL REFERENCES task(id),
  domain TEXT NOT NULL,
  watermark INTEGER NOT NULL DEFAULT 0 CHECK (watermark >= 0),
  mode TEXT NOT NULL CHECK (mode IN ('tracked','not_applicable')),
  evidence_ref TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (task_id, domain),
  CHECK (mode <> 'not_applicable' OR evidence_ref IS NOT NULL)
);


CREATE TRIGGER w2f_task_fact_state_init AFTER INSERT ON task
BEGIN
  INSERT OR IGNORE INTO w2f_task_fact_state(task_id, domain, watermark, mode, evidence_ref, updated_at)
  SELECT NEW.id, r.value, 0,
    CASE WHEN n.domain IS NULL THEN 'tracked' ELSE 'not_applicable' END,
    CASE WHEN n.domain IS NULL THEN NULL ELSE 'w2f:fact-profile:'||p.profile_id||':'||p.profile_version END,
    strftime('%Y-%m-%dT%H:%M:%fZ','now')
  FROM w2f_fact_profile p
  JOIN json_each(p.required_domains_json) r
  LEFT JOIN (
    SELECT p2.profile_id, ja.value AS domain
    FROM w2f_fact_profile p2, json_each(p2.not_applicable_domains_json) ja
  ) n ON n.profile_id = p.profile_id AND n.domain = r.value
  WHERE p.profile_id = 'm0';
END;

CREATE TRIGGER w2f_task_fact_state_no_delete BEFORE DELETE ON w2f_task_fact_state
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:fact-state-no-delete'); END;


CREATE TRIGGER w2f_task_fact_state_monotone BEFORE UPDATE OF watermark ON w2f_task_fact_state
WHEN NEW.watermark < OLD.watermark
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:fact-watermark-rewind'); END;

CREATE TRIGGER w2f_task_fact_state_mode BEFORE UPDATE OF mode, evidence_ref ON w2f_task_fact_state
WHEN NEW.mode IS NOT OLD.mode OR NEW.evidence_ref IS NOT OLD.evidence_ref
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:fact-state-mode'); END;






CREATE TABLE w2f_run (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES space(id),
  task_id TEXT REFERENCES task(id),
  role TEXT NOT NULL CHECK (role IN ('router','worker','reviewer')),
  protocol TEXT NOT NULL,
  binding_kind TEXT NOT NULL CHECK (binding_kind IN ('router','assignment')),
  batch_id TEXT REFERENCES router_batch(id),
  attempt_id TEXT REFERENCES batch_attempt(id),
  owner_epoch INTEGER CHECK (owner_epoch IS NULL OR owner_epoch >= 0),
  assignment_id TEXT REFERENCES assignment(id),
  lease_epoch INTEGER CHECK (lease_epoch IS NULL OR lease_epoch >= 0),
  pid INTEGER CHECK (pid IS NULL OR pid > 0),
  process_created_at TEXT,
  boot_id TEXT,
  handshake_nonce TEXT,
  session_id TEXT,
  state TEXT NOT NULL CHECK (state IN ('starting','ready','stopping','stopped','unknown')),
  state_version INTEGER NOT NULL DEFAULT 0 CHECK (state_version >= 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK ((binding_kind = 'router') = (attempt_id IS NOT NULL)),
  CHECK (binding_kind <> 'router' OR assignment_id IS NULL),
  CHECK (binding_kind <> 'assignment' OR assignment_id IS NOT NULL)
);

CREATE TABLE w2f_run_fact (
  run_id TEXT NOT NULL REFERENCES w2f_run(id),
  fact_version INTEGER NOT NULL CHECK (fact_version >= 1),
  from_state TEXT NOT NULL,
  to_state TEXT NOT NULL,
  evidence_kind TEXT NOT NULL CHECK (evidence_kind IN
    ('handshake_ready','exit_observed','stop_requested','supervision_lost','reconciled_alive','reconciled_dead')),
  evidence_ref TEXT NOT NULL CHECK (length(evidence_ref) BETWEEN 1 AND 512),
  observed_at TEXT NOT NULL,
  producer_id TEXT NOT NULL,
  PRIMARY KEY (run_id, fact_version)
);

CREATE TRIGGER w2f_run_initial BEFORE INSERT ON w2f_run
WHEN NEW.state <> 'starting' OR NEW.state_version <> 0
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:run-initial'); END;

CREATE TRIGGER w2f_run_identity_immutable BEFORE UPDATE ON w2f_run
WHEN NEW.id IS NOT OLD.id OR NEW.space_id IS NOT OLD.space_id OR NEW.task_id IS NOT OLD.task_id
  OR NEW.role IS NOT OLD.role OR NEW.protocol IS NOT OLD.protocol OR NEW.binding_kind IS NOT OLD.binding_kind
  OR NEW.batch_id IS NOT OLD.batch_id OR NEW.attempt_id IS NOT OLD.attempt_id
  OR NEW.owner_epoch IS NOT OLD.owner_epoch OR NEW.assignment_id IS NOT OLD.assignment_id
  OR NEW.lease_epoch IS NOT OLD.lease_epoch OR NEW.created_at IS NOT OLD.created_at
  OR (OLD.state IN ('stopped') AND (NEW.state IS NOT OLD.state))
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:run-identity-or-terminal'); END;


CREATE TRIGGER w2f_run_process_identity BEFORE UPDATE OF pid, process_created_at, handshake_nonce ON w2f_run
WHEN (OLD.pid IS NOT NULL AND NEW.pid IS NOT OLD.pid)
  OR (OLD.process_created_at IS NOT NULL AND NEW.process_created_at IS NOT OLD.process_created_at)
  OR (OLD.handshake_nonce IS NOT NULL AND NEW.handshake_nonce IS NOT OLD.handshake_nonce)
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:run-process-identity'); END;

CREATE TRIGGER w2f_run_state_backed BEFORE UPDATE OF state ON w2f_run
WHEN NEW.state IS NOT OLD.state AND NOT EXISTS (
  SELECT 1 FROM w2f_run_fact f
  WHERE f.run_id = NEW.id AND f.fact_version = NEW.state_version
    AND f.from_state = OLD.state AND f.to_state = NEW.state)
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:run-state-unbacked'); END;

CREATE TRIGGER w2f_run_fact_version BEFORE INSERT ON w2f_run_fact
WHEN NEW.fact_version <> (SELECT state_version + 1 FROM w2f_run WHERE id = NEW.run_id)
BEGIN SELECT RAISE(ABORT,'E_DECISION_CONFLICT:run-fact-version'); END;

CREATE TRIGGER w2f_run_fact_from_state BEFORE INSERT ON w2f_run_fact
WHEN NEW.from_state <> (SELECT state FROM w2f_run WHERE id = NEW.run_id)
BEGIN SELECT RAISE(ABORT,'E_DECISION_CONFLICT:run-fact-from-state'); END;

CREATE TRIGGER w2f_run_fact_transition BEFORE INSERT ON w2f_run_fact
WHEN NOT (
  (NEW.from_state='starting' AND NEW.to_state='ready' AND NEW.evidence_kind='handshake_ready')
  OR (NEW.from_state='starting' AND NEW.to_state='stopped' AND NEW.evidence_kind='exit_observed')
  OR (NEW.from_state='starting' AND NEW.to_state='unknown' AND NEW.evidence_kind='supervision_lost')
  OR (NEW.from_state='ready' AND NEW.to_state='stopping' AND NEW.evidence_kind='stop_requested')
  OR (NEW.from_state='ready' AND NEW.to_state='stopped' AND NEW.evidence_kind='exit_observed')
  OR (NEW.from_state='ready' AND NEW.to_state='unknown' AND NEW.evidence_kind='supervision_lost')
  OR (NEW.from_state='stopping' AND NEW.to_state='stopped' AND NEW.evidence_kind='exit_observed')
  OR (NEW.from_state='stopping' AND NEW.to_state='unknown' AND NEW.evidence_kind='supervision_lost')
  OR (NEW.from_state='unknown' AND NEW.to_state='ready' AND NEW.evidence_kind='reconciled_alive')
  OR (NEW.from_state='unknown' AND NEW.to_state='stopped' AND NEW.evidence_kind='reconciled_dead')
)
BEGIN SELECT RAISE(ABORT,'E_DECISION_CONFLICT:run-fact-transition'); END;


CREATE TRIGGER w2f_run_fact_ready_evidence BEFORE INSERT ON w2f_run_fact
WHEN NEW.to_state = 'ready' AND NOT EXISTS (
  SELECT 1 FROM w2f_run r WHERE r.id = NEW.run_id
    AND r.pid IS NOT NULL AND r.process_created_at IS NOT NULL AND r.handshake_nonce IS NOT NULL)
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:run-ready-evidence'); END;

CREATE TRIGGER w2f_run_fact_apply AFTER INSERT ON w2f_run_fact
BEGIN
  UPDATE w2f_run SET state = NEW.to_state,
    state_version = NEW.fact_version,
    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
  WHERE id = NEW.run_id;
END;

CREATE TRIGGER w2f_run_no_delete BEFORE DELETE ON w2f_run
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:run-no-delete'); END;
CREATE TRIGGER w2f_run_fact_no_update BEFORE UPDATE ON w2f_run_fact
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:run-fact-immutable'); END;
CREATE TRIGGER w2f_run_fact_no_delete BEFORE DELETE ON w2f_run_fact
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:run-fact-immutable'); END;

CREATE TRIGGER w2f_run_domain_ins AFTER INSERT ON w2f_run
WHEN NEW.task_id IS NOT NULL AND EXISTS (SELECT 1 FROM task WHERE id = NEW.task_id)
BEGIN
  UPDATE w2f_task_fact_state SET watermark = watermark + 1,
    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
  WHERE task_id = NEW.task_id AND domain = 'run';
END;

CREATE TRIGGER w2f_run_domain_upd AFTER UPDATE OF state ON w2f_run
WHEN NEW.task_id IS NOT NULL AND NEW.state IS NOT OLD.state
BEGIN
  UPDATE w2f_task_fact_state SET watermark = watermark + 1,
    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
  WHERE task_id = NEW.task_id AND domain = 'run';
END;






CREATE TABLE w2f_inbound (
  event_id TEXT PRIMARY KEY REFERENCES event(id),
  space_id TEXT NOT NULL REFERENCES space(id),
  thread_id TEXT NOT NULL,
  sequence INTEGER NOT NULL CHECK (sequence >= 0),
  received_at TEXT NOT NULL,
  input_ref TEXT NOT NULL,
  attribution TEXT NOT NULL CHECK (attribution IN ('pending','attributed','excluded')),
  task_id TEXT REFERENCES task(id),
  task_revision INTEGER CHECK (task_revision IS NULL OR task_revision >= 1),
  delivery_requirement TEXT NOT NULL DEFAULT 'required' CHECK (delivery_requirement IN ('required','none')),
  evidence_ref TEXT,
  attribution_version INTEGER NOT NULL DEFAULT 0 CHECK (attribution_version >= 0),
  updated_at TEXT NOT NULL,
  CHECK ((attribution = 'attributed') = (task_id IS NOT NULL)),
  CHECK ((attribution = 'attributed') = (task_revision IS NOT NULL)),
  CHECK (attribution <> 'excluded' OR evidence_ref IS NOT NULL),
  CHECK (attribution <> 'attributed' OR evidence_ref IS NOT NULL),
  CHECK (attribution = 'attributed' OR delivery_requirement = 'required')
);

CREATE TRIGGER w2f_inbound_initial BEFORE INSERT ON w2f_inbound
WHEN NEW.attribution <> 'pending' OR NEW.attribution_version <> 0
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:inbound-initial'); END;

CREATE TRIGGER w2f_inbound_attribution BEFORE UPDATE ON w2f_inbound
WHEN NEW.event_id IS NOT OLD.event_id OR NEW.space_id IS NOT OLD.space_id
  OR NEW.thread_id IS NOT OLD.thread_id OR NEW.sequence IS NOT OLD.sequence
  OR NEW.received_at IS NOT OLD.received_at OR NEW.input_ref IS NOT OLD.input_ref
  OR NEW.attribution_version <> OLD.attribution_version + 1
  OR NOT ((OLD.attribution = 'pending' AND NEW.attribution IN ('attributed','excluded'))
       OR (OLD.attribution = 'attributed' AND NEW.attribution = 'excluded'))
  OR (NEW.attribution <> 'attributed' AND NEW.task_id IS NOT NULL)
  OR (NEW.attribution <> 'attributed' AND NEW.delivery_requirement <> 'required')
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:inbound-attribution'); END;

CREATE TRIGGER w2f_inbound_no_delete BEFORE DELETE ON w2f_inbound
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:inbound-no-delete'); END;



CREATE TRIGGER w2f_event_inbound AFTER INSERT ON event
BEGIN
  INSERT OR IGNORE INTO w2f_inbound(
    event_id, space_id, thread_id, sequence, received_at, input_ref,
    attribution, attribution_version, updated_at)
  VALUES(NEW.id, NEW.space_id, NEW.thread_id, NEW.sequence, NEW.received_at,
    'w2b:event:'||NEW.id, 'pending', 0, strftime('%Y-%m-%dT%H:%M:%fZ','now'));
  UPDATE w2f_task_fact_state SET watermark = watermark + 1,
    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
  WHERE domain = 'delivery' AND task_id IN (
    SELECT t.id FROM task t JOIN trigger tr ON tr.id = t.credit_trigger_id
    WHERE tr.thread_id = NEW.thread_id AND t.closed_at IS NULL);
END;

CREATE TRIGGER w2f_inbound_attribution_domain AFTER UPDATE OF attribution ON w2f_inbound
WHEN NEW.task_id IS NOT NULL AND EXISTS (SELECT 1 FROM task WHERE id = NEW.task_id)
BEGIN
  UPDATE w2f_task_fact_state SET watermark = watermark + 1,
    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
  WHERE task_id = NEW.task_id AND domain = 'delivery';
END;







CREATE TABLE w2f_delivery (
  id TEXT PRIMARY KEY,
  event_id TEXT NOT NULL REFERENCES w2f_inbound(event_id),
  subject_kind TEXT NOT NULL CHECK (subject_kind IN ('space_router','task')),
  task_id TEXT REFERENCES task(id),
  task_revision INTEGER CHECK (task_revision IS NULL OR task_revision >= 1),
  recipient_kind TEXT NOT NULL CHECK (recipient_kind IN ('router','worker','reviewer','human')),
  recipient_id TEXT NOT NULL,
  input_digest TEXT NOT NULL,
  attempt_no INTEGER NOT NULL DEFAULT 1 CHECK (attempt_no >= 1),
  redelivery_of TEXT REFERENCES w2f_delivery(id),
  state TEXT NOT NULL CHECK (state IN ('pending','dispatching','queued','observed','settled','failed','ambiguous')),
  fact_version INTEGER NOT NULL DEFAULT 0 CHECK (fact_version >= 0),
  run_id TEXT REFERENCES w2f_run(id),
  turn_id TEXT,
  created_at TEXT NOT NULL,
  CHECK ((subject_kind = 'task') = (task_id IS NOT NULL)),
  CHECK ((subject_kind = 'task') = (task_revision IS NOT NULL)),
  UNIQUE (event_id, recipient_kind, recipient_id, attempt_no)
);

CREATE TABLE w2f_delivery_fact (
  delivery_id TEXT NOT NULL REFERENCES w2f_delivery(id),
  fact_version INTEGER NOT NULL CHECK (fact_version >= 1),
  from_state TEXT NOT NULL,
  to_state TEXT NOT NULL,
  evidence_kind TEXT NOT NULL CHECK (evidence_kind IN
    ('dispatch_attempt','pi_queue_ack','turn_context_observed','adoption_recorded',
     'undeliverable','ack_lost','reconciliation')),
  evidence_ref TEXT NOT NULL CHECK (length(evidence_ref) BETWEEN 1 AND 512),
  run_id TEXT REFERENCES w2f_run(id),
  turn_id TEXT,
  adopted_revision INTEGER CHECK (adopted_revision IS NULL OR adopted_revision >= 1),
  observed_at TEXT NOT NULL,
  producer_id TEXT NOT NULL,
  PRIMARY KEY (delivery_id, fact_version)
);

CREATE TRIGGER w2f_delivery_initial BEFORE INSERT ON w2f_delivery
WHEN NEW.state <> 'pending' OR NEW.fact_version <> 0
  OR (NEW.attempt_no = 1 AND NEW.redelivery_of IS NOT NULL)
  OR (NEW.attempt_no > 1 AND NEW.redelivery_of IS NULL)
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:delivery-initial'); END;

CREATE TRIGGER w2f_delivery_redelivery BEFORE INSERT ON w2f_delivery
WHEN NEW.redelivery_of IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM w2f_delivery p
  WHERE p.id = NEW.redelivery_of AND p.state = 'failed'
    AND p.event_id = NEW.event_id AND p.subject_kind = NEW.subject_kind
    AND p.task_id IS NEW.task_id AND p.recipient_kind = NEW.recipient_kind
    AND p.recipient_id = NEW.recipient_id AND p.attempt_no + 1 = NEW.attempt_no)
BEGIN SELECT RAISE(ABORT,'E_DECISION_CONFLICT:delivery-redelivery'); END;

CREATE TRIGGER w2f_delivery_binding BEFORE INSERT ON w2f_delivery
WHEN NEW.subject_kind = 'task' AND NOT EXISTS (
  SELECT 1 FROM w2f_inbound i
  WHERE i.event_id = NEW.event_id AND i.attribution = 'attributed'
    AND i.task_id = NEW.task_id AND i.task_revision = NEW.task_revision
    AND i.delivery_requirement = 'required')
BEGIN SELECT RAISE(ABORT,'E_STALE_REVISION:delivery-inbound-attribution'); END;

CREATE TRIGGER w2f_delivery_identity_immutable BEFORE UPDATE ON w2f_delivery
WHEN NEW.id IS NOT OLD.id OR NEW.event_id IS NOT OLD.event_id
  OR NEW.subject_kind IS NOT OLD.subject_kind OR NEW.task_id IS NOT OLD.task_id
  OR NEW.task_revision IS NOT OLD.task_revision
  OR NEW.recipient_kind IS NOT OLD.recipient_kind OR NEW.recipient_id IS NOT OLD.recipient_id
  OR NEW.input_digest IS NOT OLD.input_digest OR NEW.attempt_no IS NOT OLD.attempt_no
  OR NEW.redelivery_of IS NOT OLD.redelivery_of OR NEW.created_at IS NOT OLD.created_at
  OR (OLD.state IN ('settled','failed') AND NEW.state IS NOT OLD.state)
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:delivery-identity-or-terminal'); END;

CREATE TRIGGER w2f_delivery_state_backed BEFORE UPDATE OF state ON w2f_delivery
WHEN NEW.state IS NOT OLD.state AND NOT EXISTS (
  SELECT 1 FROM w2f_delivery_fact f
  WHERE f.delivery_id = NEW.id AND f.fact_version = NEW.fact_version
    AND f.from_state = OLD.state AND f.to_state = NEW.state)
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:delivery-state-unbacked'); END;

CREATE TRIGGER w2f_delivery_no_delete BEFORE DELETE ON w2f_delivery
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:delivery-no-delete'); END;

CREATE TRIGGER w2f_delivery_fact_version BEFORE INSERT ON w2f_delivery_fact
WHEN NEW.fact_version <> (SELECT fact_version + 1 FROM w2f_delivery WHERE id = NEW.delivery_id)
BEGIN SELECT RAISE(ABORT,'E_DECISION_CONFLICT:delivery-fact-version'); END;

CREATE TRIGGER w2f_delivery_fact_terminal BEFORE INSERT ON w2f_delivery_fact
WHEN (SELECT state FROM w2f_delivery WHERE id = NEW.delivery_id) IN ('settled','failed')
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:delivery-terminal'); END;

CREATE TRIGGER w2f_delivery_fact_from_state BEFORE INSERT ON w2f_delivery_fact
WHEN NEW.from_state <> (SELECT state FROM w2f_delivery WHERE id = NEW.delivery_id)
BEGIN SELECT RAISE(ABORT,'E_DECISION_CONFLICT:delivery-fact-from-state'); END;



CREATE TRIGGER w2f_delivery_fact_transition BEFORE INSERT ON w2f_delivery_fact
WHEN (SELECT state FROM w2f_delivery WHERE id = NEW.delivery_id) NOT IN ('settled','failed')
 AND NOT (
  (NEW.from_state='pending' AND NEW.to_state='dispatching' AND NEW.evidence_kind='dispatch_attempt')
  OR (NEW.from_state='dispatching' AND NEW.to_state='queued' AND NEW.evidence_kind='pi_queue_ack')
  OR (NEW.from_state='dispatching' AND NEW.to_state='failed' AND NEW.evidence_kind='undeliverable')
  OR (NEW.from_state='dispatching' AND NEW.to_state='ambiguous' AND NEW.evidence_kind='ack_lost')
  OR (NEW.from_state='queued' AND NEW.to_state='observed' AND NEW.evidence_kind='turn_context_observed')
  OR (NEW.from_state='queued' AND NEW.to_state='ambiguous' AND NEW.evidence_kind IN ('ack_lost','reconciliation'))
  OR (NEW.from_state='queued' AND NEW.to_state='failed' AND NEW.evidence_kind='undeliverable')
  OR (NEW.from_state='observed' AND NEW.to_state='settled' AND NEW.evidence_kind='adoption_recorded')
  OR (NEW.from_state='observed' AND NEW.to_state='ambiguous' AND NEW.evidence_kind='reconciliation')
  OR (NEW.from_state='ambiguous' AND NEW.to_state='queued' AND NEW.evidence_kind='reconciliation')
  OR (NEW.from_state='ambiguous' AND NEW.to_state='observed' AND NEW.evidence_kind='reconciliation')
  OR (NEW.from_state='ambiguous' AND NEW.to_state='settled' AND NEW.evidence_kind='reconciliation')
  OR (NEW.from_state='ambiguous' AND NEW.to_state='failed' AND NEW.evidence_kind IN ('reconciliation','undeliverable'))
)
BEGIN SELECT RAISE(ABORT,'E_DECISION_CONFLICT:delivery-fact-transition'); END;


CREATE TRIGGER w2f_delivery_fact_observed_evidence BEFORE INSERT ON w2f_delivery_fact
WHEN NEW.to_state IN ('queued','observed','settled')
 AND (NEW.run_id IS NULL OR (NEW.to_state IN ('observed','settled') AND NEW.turn_id IS NULL))
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:delivery-run-turn-evidence'); END;



CREATE TRIGGER w2f_delivery_fact_settled_revision BEFORE INSERT ON w2f_delivery_fact
WHEN NEW.to_state = 'settled' AND (
  NEW.adopted_revision IS NULL
  OR NEW.adopted_revision < (SELECT task_revision FROM w2f_delivery WHERE id = NEW.delivery_id))
BEGIN SELECT RAISE(ABORT,'E_STALE_REVISION:delivery-settled-revision'); END;

CREATE TRIGGER w2f_delivery_fact_apply AFTER INSERT ON w2f_delivery_fact
BEGIN
  UPDATE w2f_delivery SET state = NEW.to_state,
    fact_version = NEW.fact_version,
    run_id = COALESCE(NEW.run_id, run_id),
    turn_id = COALESCE(NEW.turn_id, turn_id)
  WHERE id = NEW.delivery_id;
END;

CREATE TRIGGER w2f_delivery_fact_no_update BEFORE UPDATE ON w2f_delivery_fact
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:delivery-fact-immutable'); END;
CREATE TRIGGER w2f_delivery_fact_no_delete BEFORE DELETE ON w2f_delivery_fact
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:delivery-fact-immutable'); END;


CREATE TRIGGER w2f_delivery_domain_ins AFTER INSERT ON w2f_delivery
BEGIN
  UPDATE w2f_task_fact_state SET watermark = watermark + 1,
    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
  WHERE domain = 'delivery' AND task_id IN (
    SELECT t.id FROM task t JOIN trigger tr ON tr.id = t.credit_trigger_id
    WHERE t.closed_at IS NULL
      AND tr.thread_id = (SELECT i.thread_id FROM w2f_inbound i WHERE i.event_id = NEW.event_id)
      AND (NEW.task_id IS NULL OR t.id = NEW.task_id));
END;

CREATE TRIGGER w2f_delivery_fact_domain AFTER INSERT ON w2f_delivery_fact
BEGIN
  UPDATE w2f_task_fact_state SET watermark = watermark + 1,
    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
  WHERE domain = 'delivery' AND task_id IN (
    SELECT t.id FROM task t JOIN trigger tr ON tr.id = t.credit_trigger_id
    WHERE t.closed_at IS NULL
      AND tr.thread_id = (SELECT i.thread_id FROM w2f_inbound i
                          WHERE i.event_id = (SELECT d.event_id FROM w2f_delivery d WHERE d.id = NEW.delivery_id))
      AND ((SELECT d.task_id FROM w2f_delivery d WHERE d.id = NEW.delivery_id) IS NULL
           OR t.id = (SELECT d.task_id FROM w2f_delivery d WHERE d.id = NEW.delivery_id)));
END;






CREATE TABLE w2f_question (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES task(id),
  task_revision INTEGER NOT NULL CHECK (task_revision >= 1),
  thread_id TEXT NOT NULL,
  origin_event_id TEXT REFERENCES event(id),
  origin_run_id TEXT REFERENCES w2f_run(id),
  question_digest TEXT NOT NULL,
  question_ref TEXT NOT NULL,
  required INTEGER NOT NULL DEFAULT 1 CHECK (required IN (0,1)),
  status TEXT NOT NULL CHECK (status IN ('open','answered','withdrawn','expired')),
  status_version INTEGER NOT NULL DEFAULT 0 CHECK (status_version >= 0),
  evidence_ref TEXT,
  created_at TEXT NOT NULL,
  closed_at TEXT,
  UNIQUE (task_id, task_revision, question_digest),
  CHECK ((status = 'open') = (closed_at IS NULL)),
  CHECK (status NOT IN ('withdrawn','expired') OR evidence_ref IS NOT NULL)
);

CREATE TABLE w2f_answer (
  id TEXT PRIMARY KEY,
  question_id TEXT NOT NULL REFERENCES w2f_question(id),
  task_id TEXT NOT NULL REFERENCES task(id),
  task_revision INTEGER NOT NULL CHECK (task_revision >= 1),
  answer_event_id TEXT NOT NULL REFERENCES event(id),
  answer_digest TEXT NOT NULL,
  answered_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (question_id, answer_digest),
  UNIQUE (question_id, answer_event_id)
);

CREATE TRIGGER w2f_question_initial BEFORE INSERT ON w2f_question
WHEN NEW.status <> 'open' OR NEW.status_version <> 0 OR NEW.closed_at IS NOT NULL OR NEW.evidence_ref IS NOT NULL
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:question-initial'); END;

CREATE TRIGGER w2f_question_identity BEFORE UPDATE ON w2f_question
WHEN NEW.id IS NOT OLD.id OR NEW.task_id IS NOT OLD.task_id OR NEW.task_revision IS NOT OLD.task_revision
  OR NEW.thread_id IS NOT OLD.thread_id OR NEW.origin_event_id IS NOT OLD.origin_event_id
  OR NEW.question_digest IS NOT OLD.question_digest OR NEW.question_ref IS NOT OLD.question_ref
  OR NEW.required IS NOT OLD.required OR NEW.created_at IS NOT OLD.created_at
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:question-identity'); END;

CREATE TRIGGER w2f_question_status BEFORE UPDATE OF status ON w2f_question
WHEN NEW.status_version <> OLD.status_version + 1
  OR NOT (
    (OLD.status = 'open' AND NEW.status IN ('answered','withdrawn','expired'))
    OR (OLD.status = 'answered' AND NEW.status = 'answered'))
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:question-status'); END;

CREATE TRIGGER w2f_answer_binding BEFORE INSERT ON w2f_answer
WHEN NOT EXISTS (
  SELECT 1 FROM w2f_question q JOIN event e ON e.id = NEW.answer_event_id
  WHERE q.id = NEW.question_id AND q.task_id = NEW.task_id
    AND q.task_revision = NEW.task_revision AND q.thread_id = e.thread_id
    AND q.status IN ('open','answered'))
BEGIN SELECT RAISE(ABORT,'E_STALE_REVISION:answer-question-binding'); END;

CREATE TRIGGER w2f_answer_apply AFTER INSERT ON w2f_answer
BEGIN
  UPDATE w2f_question SET status = 'answered',
    status_version = status_version + 1,
    closed_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
  WHERE id = NEW.question_id;
END;

CREATE TRIGGER w2f_question_no_delete BEFORE DELETE ON w2f_question
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:question-no-delete'); END;
CREATE TRIGGER w2f_answer_no_update BEFORE UPDATE ON w2f_answer
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:answer-immutable'); END;
CREATE TRIGGER w2f_answer_no_delete BEFORE DELETE ON w2f_answer
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:answer-immutable'); END;

CREATE TRIGGER w2f_question_domain_ins AFTER INSERT ON w2f_question
BEGIN
  UPDATE w2f_task_fact_state SET watermark = watermark + 1,
    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
  WHERE task_id = NEW.task_id AND domain = 'question';
END;

CREATE TRIGGER w2f_question_domain_upd AFTER UPDATE OF status ON w2f_question
WHEN NEW.status IS NOT OLD.status
BEGIN
  UPDATE w2f_task_fact_state SET watermark = watermark + 1,
    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
  WHERE task_id = NEW.task_id AND domain = 'question';
END;

CREATE TRIGGER w2f_answer_domain AFTER INSERT ON w2f_answer
BEGIN
  UPDATE w2f_task_fact_state SET watermark = watermark + 1,
    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
  WHERE task_id = NEW.task_id AND domain = 'question';
END;







CREATE TABLE w2f_candidate (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES task(id),
  task_revision INTEGER NOT NULL CHECK (task_revision >= 1),
  criteria_revision INTEGER NOT NULL CHECK (criteria_revision >= 1),
  input_set_digest TEXT NOT NULL,
  candidate_digest TEXT NOT NULL CHECK (length(candidate_digest) = 64),
  manifest_digest TEXT NOT NULL CHECK (length(manifest_digest) = 64),
  report_artifact_id TEXT NOT NULL REFERENCES artifact(id),
  report_digest TEXT NOT NULL CHECK (length(report_digest) = 64),
  source_set_digest TEXT NOT NULL,
  producer_kind TEXT NOT NULL CHECK (producer_kind IN ('scripted_agent','imported_baseline','human')),
  producer_run_id TEXT REFERENCES w2f_run(id),
  parser_version TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (task_id, task_revision, candidate_digest),
  UNIQUE (task_id, manifest_digest)
);
CREATE INDEX w2f_candidate_by_task ON w2f_candidate(task_id, task_revision);

CREATE TABLE w2f_validation (
  id TEXT PRIMARY KEY,
  candidate_id TEXT NOT NULL REFERENCES w2f_candidate(id),
  candidate_digest TEXT NOT NULL CHECK (length(candidate_digest) = 64),
  task_id TEXT NOT NULL REFERENCES task(id),
  task_revision INTEGER NOT NULL,
  criteria_revision INTEGER NOT NULL,
  input_set_digest TEXT NOT NULL,
  validator_id TEXT NOT NULL,
  validator_version TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('pass','fail')),
  checks_digest TEXT NOT NULL,
  checks_ref TEXT NOT NULL,
  source_set_digest TEXT NOT NULL,
  finished_at TEXT NOT NULL,
  UNIQUE (candidate_id, validator_id, validator_version)
);

CREATE TABLE w2f_review (
  id TEXT PRIMARY KEY,
  candidate_id TEXT NOT NULL REFERENCES w2f_candidate(id),
  candidate_digest TEXT NOT NULL CHECK (length(candidate_digest) = 64),
  task_id TEXT NOT NULL REFERENCES task(id),
  task_revision INTEGER NOT NULL,
  rubric_digest TEXT NOT NULL,
  reviewer_id TEXT NOT NULL,
  reviewer_type TEXT NOT NULL CHECK (reviewer_type IN ('human','scripted')),
  overall TEXT NOT NULL CHECK (overall IN ('pass','fail','unknown')),
  unresolved_count INTEGER NOT NULL DEFAULT 0 CHECK (unresolved_count >= 0),
  record_ref TEXT NOT NULL,
  record_digest TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (candidate_id, reviewer_id, rubric_digest)
);

CREATE TABLE w2f_acceptance_candidate (
  acceptance_id TEXT PRIMARY KEY REFERENCES acceptance(id),
  candidate_id TEXT NOT NULL REFERENCES w2f_candidate(id),
  candidate_digest TEXT NOT NULL CHECK (length(candidate_digest) = 64),
  validation_id TEXT REFERENCES w2f_validation(id),
  review_id TEXT REFERENCES w2f_review(id),
  created_at TEXT NOT NULL
);


CREATE UNIQUE INDEX w2f_one_acceptance_per_revision ON acceptance(task_id, task_revision);

CREATE TABLE w2f_candidate_head (
  task_id TEXT PRIMARY KEY REFERENCES task(id),
  candidate_id TEXT NOT NULL REFERENCES w2f_candidate(id),
  acceptance_id TEXT NOT NULL REFERENCES acceptance(id),
  task_revision INTEGER NOT NULL,
  criteria_revision INTEGER NOT NULL,
  input_set_digest TEXT NOT NULL,
  head_version INTEGER NOT NULL CHECK (head_version >= 1),
  updated_at TEXT NOT NULL
);

CREATE TRIGGER w2f_candidate_binding BEFORE INSERT ON w2f_candidate
WHEN NOT EXISTS (
  SELECT 1 FROM task t
  WHERE t.id = NEW.task_id AND t.closed_at IS NULL
    AND t.revision = NEW.task_revision
    AND t.criteria_revision = NEW.criteria_revision
    AND t.initial_input_set_digest = NEW.input_set_digest)
BEGIN SELECT RAISE(ABORT,'E_STALE_REVISION:candidate-task-binding'); END;


CREATE TRIGGER w2f_candidate_artifact BEFORE INSERT ON w2f_candidate
WHEN NOT EXISTS (
  SELECT 1 FROM artifact a WHERE a.id = NEW.report_artifact_id AND a.digest = NEW.report_digest)
BEGIN SELECT RAISE(ABORT,'E_EVIDENCE_INVALID:candidate-artifact-digest'); END;

CREATE TRIGGER w2f_validation_binding BEFORE INSERT ON w2f_validation
WHEN NOT EXISTS (
  SELECT 1 FROM w2f_candidate c
  WHERE c.id = NEW.candidate_id AND c.candidate_digest = NEW.candidate_digest
    AND c.task_id = NEW.task_id AND c.task_revision = NEW.task_revision
    AND c.criteria_revision = NEW.criteria_revision
    AND c.input_set_digest = NEW.input_set_digest
    AND c.source_set_digest = NEW.source_set_digest)
BEGIN SELECT RAISE(ABORT,'E_STALE_REVISION:validation-candidate-binding'); END;

CREATE TRIGGER w2f_review_binding BEFORE INSERT ON w2f_review
WHEN NOT EXISTS (
  SELECT 1 FROM w2f_candidate c
  WHERE c.id = NEW.candidate_id AND c.candidate_digest = NEW.candidate_digest
    AND c.task_id = NEW.task_id AND c.task_revision = NEW.task_revision)
BEGIN SELECT RAISE(ABORT,'E_STALE_REVISION:review-candidate-binding'); END;

CREATE TRIGGER w2f_acceptance_binding BEFORE INSERT ON w2f_acceptance_candidate
WHEN NOT EXISTS (
  SELECT 1 FROM acceptance a JOIN w2f_candidate c ON c.id = NEW.candidate_id
  WHERE a.id = NEW.acceptance_id
    AND a.task_id = c.task_id AND a.task_revision = c.task_revision
    AND a.criteria_revision = c.criteria_revision
    AND a.initial_input_set_digest = c.input_set_digest
    AND a.manifest_digest = c.manifest_digest
    AND NEW.candidate_digest = c.candidate_digest)
BEGIN SELECT RAISE(ABORT,'E_CLOSE_NOT_JUSTIFIED:acceptance-candidate-binding'); END;

CREATE TRIGGER w2f_acceptance_validation BEFORE INSERT ON w2f_acceptance_candidate
WHEN NOT EXISTS (
  SELECT 1 FROM w2f_validation v
  WHERE v.candidate_id = NEW.candidate_id AND v.outcome = 'pass')
  OR EXISTS (
  SELECT 1 FROM w2f_validation v
  WHERE v.candidate_id = NEW.candidate_id AND v.outcome = 'fail')
BEGIN SELECT RAISE(ABORT,'E_CLOSE_NOT_JUSTIFIED:acceptance-validation'); END;


CREATE TRIGGER w2f_acceptance_review BEFORE INSERT ON w2f_acceptance_candidate
WHEN (SELECT review_requirement FROM w2f_fact_profile WHERE profile_id = 'm0') = 'human'
 AND NOT EXISTS (
  SELECT 1 FROM w2f_review r
  WHERE r.candidate_id = NEW.candidate_id AND r.reviewer_type = 'human'
    AND r.overall = 'pass' AND r.unresolved_count = 0)
BEGIN SELECT RAISE(ABORT,'E_CLOSE_NOT_JUSTIFIED:acceptance-review'); END;

CREATE TRIGGER w2f_candidate_head_insert BEFORE INSERT ON w2f_candidate_head
WHEN NEW.head_version <> 1 OR NOT EXISTS (
  SELECT 1 FROM w2f_acceptance_candidate ac JOIN w2f_candidate c ON c.id = ac.candidate_id
  WHERE ac.acceptance_id = NEW.acceptance_id AND ac.candidate_id = NEW.candidate_id
    AND c.task_id = NEW.task_id AND c.task_revision = NEW.task_revision
    AND c.criteria_revision = NEW.criteria_revision
    AND c.input_set_digest = NEW.input_set_digest)
BEGIN SELECT RAISE(ABORT,'E_CLOSE_NOT_JUSTIFIED:candidate-head-binding'); END;

CREATE TRIGGER w2f_candidate_head_update BEFORE UPDATE ON w2f_candidate_head
WHEN NEW.task_id IS NOT OLD.task_id
  OR NEW.head_version <> OLD.head_version + 1
  OR NEW.task_revision < OLD.task_revision
  OR (NEW.task_revision = OLD.task_revision AND NEW.candidate_id IS NOT OLD.candidate_id)
  OR NOT EXISTS (
    SELECT 1 FROM w2f_acceptance_candidate ac JOIN w2f_candidate c ON c.id = ac.candidate_id
    WHERE ac.acceptance_id = NEW.acceptance_id AND ac.candidate_id = NEW.candidate_id
      AND c.task_id = NEW.task_id AND c.task_revision = NEW.task_revision)
BEGIN SELECT RAISE(ABORT,'E_DECISION_CONFLICT:candidate-head-cas'); END;

CREATE TRIGGER w2f_candidate_no_update BEFORE UPDATE ON w2f_candidate
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:candidate-immutable'); END;
CREATE TRIGGER w2f_candidate_no_delete BEFORE DELETE ON w2f_candidate
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:candidate-immutable'); END;
CREATE TRIGGER w2f_validation_no_update BEFORE UPDATE ON w2f_validation
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:validation-immutable'); END;
CREATE TRIGGER w2f_validation_no_delete BEFORE DELETE ON w2f_validation
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:validation-immutable'); END;
CREATE TRIGGER w2f_review_no_update BEFORE UPDATE ON w2f_review
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:review-immutable'); END;
CREATE TRIGGER w2f_review_no_delete BEFORE DELETE ON w2f_review
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:review-immutable'); END;
CREATE TRIGGER w2f_acceptance_candidate_no_update BEFORE UPDATE ON w2f_acceptance_candidate
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:acceptance-binding-immutable'); END;
CREATE TRIGGER w2f_acceptance_candidate_no_delete BEFORE DELETE ON w2f_acceptance_candidate
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:acceptance-binding-immutable'); END;
CREATE TRIGGER w2f_candidate_head_no_delete BEFORE DELETE ON w2f_candidate_head
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:candidate-head-no-delete'); END;

CREATE TRIGGER w2f_candidate_domain AFTER INSERT ON w2f_candidate
BEGIN
  UPDATE w2f_task_fact_state SET watermark = watermark + 1,
    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
  WHERE task_id = NEW.task_id AND domain = 'candidate';
END;
CREATE TRIGGER w2f_validation_domain AFTER INSERT ON w2f_validation
BEGIN
  UPDATE w2f_task_fact_state SET watermark = watermark + 1,
    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
  WHERE task_id = NEW.task_id AND domain = 'candidate';
END;
CREATE TRIGGER w2f_review_domain AFTER INSERT ON w2f_review
BEGIN
  UPDATE w2f_task_fact_state SET watermark = watermark + 1,
    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
  WHERE task_id = NEW.task_id AND domain = 'candidate';
END;
CREATE TRIGGER w2f_acceptance_domain AFTER INSERT ON w2f_acceptance_candidate
BEGIN
  UPDATE w2f_task_fact_state SET watermark = watermark + 1,
    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
  WHERE task_id = (SELECT task_id FROM w2f_candidate WHERE id = NEW.candidate_id)
    AND domain = 'candidate';
END;







CREATE TABLE w2f_work_item_fact (
  work_item_id TEXT NOT NULL,
  fact_version INTEGER NOT NULL CHECK (fact_version >= 1),
  task_id TEXT NOT NULL REFERENCES task(id),
  task_revision INTEGER NOT NULL,
  from_state TEXT,
  to_state TEXT NOT NULL CHECK (to_state IN ('runnable','running','waiting','finished')),
  wait_kind TEXT CHECK (wait_kind IS NULL OR wait_kind IN
    ('none','clarification','job','validation','review','dependency','budget','assignment')),
  wait_ref TEXT,
  candidate_id TEXT REFERENCES w2f_candidate(id),
  run_id TEXT REFERENCES w2f_run(id),
  assignment_id TEXT REFERENCES assignment(id),
  evidence_ref TEXT,
  observed_at TEXT NOT NULL,
  producer_id TEXT NOT NULL,
  PRIMARY KEY (work_item_id, fact_version),
  CHECK ((to_state = 'waiting') = (wait_kind IS NOT NULL AND wait_kind <> 'none')),
  CHECK (to_state <> 'running' OR run_id IS NOT NULL)
);
CREATE INDEX w2f_work_item_by_task ON w2f_work_item_fact(task_id, work_item_id, fact_version);

CREATE VIEW w2f_work_item_current AS
SELECT f.* FROM w2f_work_item_fact f
WHERE f.fact_version = (
  SELECT MAX(x.fact_version) FROM w2f_work_item_fact x WHERE x.work_item_id = f.work_item_id);

CREATE TRIGGER w2f_work_item_fact_guard BEFORE INSERT ON w2f_work_item_fact
WHEN (NEW.fact_version = 1 AND (NEW.from_state IS NOT NULL OR NEW.to_state NOT IN ('runnable','waiting')))
  OR (NEW.fact_version > 1 AND (
       NEW.from_state IS NULL
       OR NEW.from_state <> (SELECT to_state FROM w2f_work_item_fact
                             WHERE work_item_id = NEW.work_item_id
                               AND fact_version = NEW.fact_version - 1)
       OR (SELECT to_state FROM w2f_work_item_fact
           WHERE work_item_id = NEW.work_item_id AND fact_version = NEW.fact_version - 1) = 'finished'
       OR NOT (
         (NEW.from_state = 'runnable' AND NEW.to_state IN ('running','waiting','finished'))
         OR (NEW.from_state = 'running' AND NEW.to_state IN ('waiting','finished'))
         OR (NEW.from_state = 'waiting' AND NEW.to_state IN ('runnable','running','finished')))))
  OR (NEW.fact_version > 1 AND EXISTS (
       SELECT 1 FROM w2f_work_item_fact x
       WHERE x.work_item_id = NEW.work_item_id
         AND (x.task_id <> NEW.task_id OR x.task_revision <> NEW.task_revision)))
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:work-item-transition'); END;

CREATE TRIGGER w2f_work_item_fact_no_update BEFORE UPDATE ON w2f_work_item_fact
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:work-item-immutable'); END;
CREATE TRIGGER w2f_work_item_fact_no_delete BEFORE DELETE ON w2f_work_item_fact
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:work-item-immutable'); END;

CREATE TRIGGER w2f_work_item_domain AFTER INSERT ON w2f_work_item_fact
BEGIN
  UPDATE w2f_task_fact_state SET watermark = watermark + 1,
    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
  WHERE task_id = NEW.task_id AND domain = 'work_item';
END;

CREATE TABLE w2f_dependency_fact (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES task(id),
  task_revision INTEGER NOT NULL,
  work_item_id TEXT,
  dependency_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('job','validation','review','external','question')),
  state TEXT NOT NULL CHECK (state IN ('waiting','satisfied','unknown')),
  evidence_ref TEXT,
  fact_version INTEGER NOT NULL CHECK (fact_version >= 1),
  created_at TEXT NOT NULL,
  UNIQUE (task_id, dependency_id, fact_version),
  CHECK (state <> 'unknown' OR evidence_ref IS NOT NULL),
  CHECK (state <> 'satisfied' OR evidence_ref IS NOT NULL)
);
CREATE INDEX w2f_dependency_by_task ON w2f_dependency_fact(task_id, dependency_id, fact_version);

CREATE VIEW w2f_dependency_current AS
SELECT f.* FROM w2f_dependency_fact f
WHERE f.fact_version = (
  SELECT MAX(x.fact_version) FROM w2f_dependency_fact x
  WHERE x.task_id = f.task_id AND x.dependency_id = f.dependency_id);

CREATE TRIGGER w2f_dependency_fact_guard BEFORE INSERT ON w2f_dependency_fact
WHEN (NEW.fact_version = 1 AND NEW.state <> 'waiting')
  OR (NEW.fact_version > 1 AND (
       NEW.fact_version <> (SELECT MAX(x.fact_version) + 1 FROM w2f_dependency_fact x
                            WHERE x.task_id = NEW.task_id AND x.dependency_id = NEW.dependency_id)
       OR EXISTS (SELECT 1 FROM w2f_dependency_fact p
                  WHERE p.task_id = NEW.task_id AND p.dependency_id = NEW.dependency_id
                    AND p.fact_version = NEW.fact_version - 1 AND p.state = 'satisfied')
       OR NOT (
         (SELECT p.state FROM w2f_dependency_fact p
          WHERE p.task_id = NEW.task_id AND p.dependency_id = NEW.dependency_id
            AND p.fact_version = NEW.fact_version - 1) IN ('waiting','unknown')
         AND NEW.state IN ('waiting','satisfied','unknown'))
       OR EXISTS (SELECT 1 FROM w2f_dependency_fact p
                  WHERE p.task_id = NEW.task_id AND p.dependency_id = NEW.dependency_id
                    AND (p.kind <> NEW.kind OR p.task_revision <> NEW.task_revision))))
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:dependency-transition'); END;

CREATE TRIGGER w2f_dependency_no_update BEFORE UPDATE ON w2f_dependency_fact
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:dependency-immutable'); END;
CREATE TRIGGER w2f_dependency_no_delete BEFORE DELETE ON w2f_dependency_fact
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:dependency-immutable'); END;

CREATE TRIGGER w2f_dependency_domain AFTER INSERT ON w2f_dependency_fact
BEGIN
  UPDATE w2f_task_fact_state SET watermark = watermark + 1,
    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
  WHERE task_id = NEW.task_id AND domain = 'dependency';
END;





CREATE TRIGGER w2f_job_domain_ins AFTER INSERT ON job
WHEN EXISTS (SELECT 1 FROM task WHERE id = NEW.task_id)
BEGIN
  INSERT INTO w2f_task_fact_state(task_id, domain, watermark, mode, updated_at)
  VALUES(NEW.task_id, 'job', 1, 'tracked', strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  ON CONFLICT(task_id, domain) DO UPDATE
    SET watermark = watermark + 1, updated_at = excluded.updated_at;
END;

CREATE TRIGGER w2f_job_domain_upd AFTER UPDATE OF state ON job
WHEN NEW.state IS NOT OLD.state AND EXISTS (SELECT 1 FROM task WHERE id = NEW.task_id)
BEGIN
  INSERT INTO w2f_task_fact_state(task_id, domain, watermark, mode, updated_at)
  VALUES(NEW.task_id, 'job', 1, 'tracked', strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  ON CONFLICT(task_id, domain) DO UPDATE
    SET watermark = watermark + 1, updated_at = excluded.updated_at;
END;

CREATE TRIGGER w2f_assignment_domain_ins AFTER INSERT ON assignment
WHEN EXISTS (SELECT 1 FROM task WHERE id = NEW.task_id)
BEGIN
  INSERT INTO w2f_task_fact_state(task_id, domain, watermark, mode, updated_at)
  VALUES(NEW.task_id, 'run', 1, 'tracked', strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  ON CONFLICT(task_id, domain) DO UPDATE
    SET watermark = watermark + 1, updated_at = excluded.updated_at;
END;

CREATE TRIGGER w2f_assignment_domain_upd AFTER UPDATE OF status ON assignment
WHEN NEW.status IS NOT OLD.status AND EXISTS (SELECT 1 FROM task WHERE id = NEW.task_id)
BEGIN
  INSERT INTO w2f_task_fact_state(task_id, domain, watermark, mode, updated_at)
  VALUES(NEW.task_id, 'run', 1, 'tracked', strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  ON CONFLICT(task_id, domain) DO UPDATE
    SET watermark = watermark + 1, updated_at = excluded.updated_at;
END;






CREATE TABLE w2f_task_snapshot (
  task_id TEXT NOT NULL REFERENCES task(id),
  sequence INTEGER NOT NULL CHECK (sequence >= 1),
  profile_id TEXT NOT NULL,
  profile_version INTEGER NOT NULL,
  task_revision INTEGER NOT NULL,
  criteria_revision INTEGER NOT NULL,
  input_set_digest TEXT NOT NULL,
  complete INTEGER NOT NULL CHECK (complete IN (0,1)),
  domain_watermarks_json TEXT NOT NULL,
  domain_digest TEXT NOT NULL CHECK (length(domain_digest) = 64),
  candidate_id TEXT REFERENCES w2f_candidate(id),
  blocking_reasons_json TEXT NOT NULL,
  evidence_refs_json TEXT NOT NULL,
  producer_id TEXT NOT NULL,
  published_at TEXT NOT NULL,
  PRIMARY KEY (task_id, sequence),
  CHECK (json_valid(domain_watermarks_json)),
  CHECK (json_valid(blocking_reasons_json)),
  CHECK (json_valid(evidence_refs_json))
);

CREATE TRIGGER w2f_snapshot_sequence BEFORE INSERT ON w2f_task_snapshot
WHEN NEW.sequence <> (SELECT COALESCE(MAX(sequence), 0) + 1 FROM w2f_task_snapshot WHERE task_id = NEW.task_id)
BEGIN SELECT RAISE(ABORT,'E_PROJECTION_FACTS:snapshot-sequence'); END;

CREATE TRIGGER w2f_snapshot_profile BEFORE INSERT ON w2f_task_snapshot
WHEN NOT EXISTS (
  SELECT 1 FROM w2f_fact_profile p
  WHERE p.profile_id = NEW.profile_id AND p.profile_version = NEW.profile_version)
BEGIN SELECT RAISE(ABORT,'E_PROJECTION_FACTS:snapshot-profile'); END;

CREATE TRIGGER w2f_snapshot_binding BEFORE INSERT ON w2f_task_snapshot
WHEN NOT EXISTS (
  SELECT 1 FROM task t WHERE t.id = NEW.task_id AND t.revision = NEW.task_revision
    AND t.criteria_revision = NEW.criteria_revision
    AND t.initial_input_set_digest = NEW.input_set_digest)
BEGIN SELECT RAISE(ABORT,'E_STALE_REVISION:snapshot-binding'); END;

CREATE TRIGGER w2f_snapshot_candidate BEFORE INSERT ON w2f_task_snapshot
WHEN NEW.candidate_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM w2f_candidate c WHERE c.id = NEW.candidate_id
    AND c.task_id = NEW.task_id AND c.task_revision = NEW.task_revision)
BEGIN SELECT RAISE(ABORT,'E_STALE_REVISION:snapshot-candidate'); END;

CREATE TRIGGER w2f_snapshot_complete BEFORE INSERT ON w2f_task_snapshot
WHEN NEW.complete = 1 AND (
  (SELECT COUNT(*) FROM json_each(NEW.domain_watermarks_json))
    <> (SELECT COUNT(*) FROM w2f_fact_profile p, json_each(p.required_domains_json) r
        WHERE p.profile_id = NEW.profile_id AND p.profile_version = NEW.profile_version)
  OR EXISTS (
    SELECT 1 FROM json_each(NEW.domain_watermarks_json) j
    WHERE j.key NOT IN (
      SELECT r.value FROM w2f_fact_profile p, json_each(p.required_domains_json) r
      WHERE p.profile_id = NEW.profile_id AND p.profile_version = NEW.profile_version))
  OR EXISTS (
    SELECT 1 FROM json_each(NEW.domain_watermarks_json) j
    LEFT JOIN w2f_task_fact_state st ON st.task_id = NEW.task_id AND st.domain = j.key
    WHERE st.domain IS NULL
      OR st.watermark <> j.value
      OR st.mode <> CASE WHEN EXISTS (
           SELECT 1 FROM w2f_fact_profile p, json_each(p.not_applicable_domains_json) n
           WHERE p.profile_id = NEW.profile_id AND p.profile_version = NEW.profile_version
             AND n.value = j.key) THEN 'not_applicable' ELSE 'tracked' END
      OR (st.mode = 'not_applicable' AND st.watermark <> 0)))
BEGIN SELECT RAISE(ABORT,'E_PROJECTION_FACTS:snapshot-incomplete'); END;

CREATE TRIGGER w2f_snapshot_no_update BEFORE UPDATE ON w2f_task_snapshot
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:snapshot-immutable'); END;
CREATE TRIGGER w2f_snapshot_no_delete BEFORE DELETE ON w2f_task_snapshot
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:snapshot-immutable'); END;





CREATE VIEW w2f_task_snapshot_binding_check AS
SELECT s.task_id, s.sequence,
  CASE WHEN EXISTS (
    SELECT 1 FROM task t WHERE t.id = s.task_id AND t.revision = s.task_revision
      AND t.criteria_revision = s.criteria_revision
      AND t.initial_input_set_digest = s.input_set_digest)
  THEN 1 ELSE 0 END AS binding_valid
FROM w2f_task_snapshot s;

CREATE VIEW w2f_task_snapshot_watermark_check AS
SELECT s.task_id, s.sequence,
  CASE WHEN EXISTS (
    SELECT 1 FROM w2f_fact_profile p
    WHERE p.profile_id = s.profile_id AND p.profile_version = s.profile_version)
  AND (SELECT COUNT(*) FROM json_each(s.domain_watermarks_json))
      = (SELECT COUNT(*) FROM w2f_fact_profile p, json_each(p.required_domains_json) r
         WHERE p.profile_id = s.profile_id AND p.profile_version = s.profile_version)
  AND NOT EXISTS (
    SELECT 1 FROM json_each(s.domain_watermarks_json) j
    LEFT JOIN w2f_task_fact_state st ON st.task_id = s.task_id AND st.domain = j.key
    WHERE st.domain IS NULL
      OR j.key NOT IN (
        SELECT r.value FROM w2f_fact_profile p, json_each(p.required_domains_json) r
        WHERE p.profile_id = s.profile_id AND p.profile_version = s.profile_version)
      OR st.watermark <> j.value
      OR st.mode <> CASE WHEN EXISTS (
           SELECT 1 FROM w2f_fact_profile p, json_each(p.not_applicable_domains_json) n
           WHERE p.profile_id = s.profile_id AND p.profile_version = s.profile_version
             AND n.value = j.key) THEN 'not_applicable' ELSE 'tracked' END
      OR (st.mode = 'not_applicable' AND st.watermark <> 0))
  THEN 1 ELSE 0 END AS watermark_current
FROM w2f_task_snapshot s;

CREATE VIEW w2f_task_snapshot_check AS
SELECT s.task_id, s.sequence, s.complete,
  b.binding_valid, w.watermark_current,
  CASE WHEN s.complete = 1 AND b.binding_valid = 1 AND w.watermark_current = 1
    THEN 1 ELSE 0 END AS valid
FROM w2f_task_snapshot s
JOIN w2f_task_snapshot_binding_check b ON b.task_id = s.task_id AND b.sequence = s.sequence
JOIN w2f_task_snapshot_watermark_check w ON w.task_id = s.task_id AND w.sequence = s.sequence;





CREATE VIEW w2f_task_blocker AS
SELECT t.id AS task_id, 'unattributed_inbound' AS kind, e.id AS ref
FROM task t
JOIN trigger tr ON tr.id = t.credit_trigger_id
JOIN event origin ON origin.id = tr.event_id
JOIN event e ON e.thread_id = origin.thread_id AND e.sequence > origin.sequence
LEFT JOIN w2f_inbound i ON i.event_id = e.id
WHERE t.closed_at IS NULL AND (i.event_id IS NULL OR i.attribution = 'pending')
UNION ALL
SELECT q.task_id, 'required_question_open', q.id
FROM w2f_question q JOIN task t ON t.id = q.task_id
WHERE t.closed_at IS NULL AND q.required = 1 AND q.status = 'open' AND q.task_revision = t.revision
UNION ALL
SELECT i.task_id, 'attributed_without_delivery', i.event_id
FROM w2f_inbound i JOIN task t ON t.id = i.task_id
WHERE t.closed_at IS NULL AND i.attribution = 'attributed'
  AND i.delivery_requirement = 'required'
  AND NOT EXISTS (SELECT 1 FROM w2f_delivery d
                  WHERE d.event_id = i.event_id AND d.task_id = i.task_id)
UNION ALL
SELECT d.task_id, 'undelivered_input', d.id
FROM w2f_delivery d JOIN task t ON t.id = d.task_id
WHERE t.closed_at IS NULL AND d.subject_kind = 'task'
  AND d.state IN ('pending','dispatching','queued','observed')
UNION ALL
SELECT d.task_id, 'ambiguous_delivery', d.id
FROM w2f_delivery d JOIN task t ON t.id = d.task_id
WHERE t.closed_at IS NULL AND d.subject_kind = 'task' AND d.state = 'ambiguous'
UNION ALL
SELECT d.task_id, 'failed_delivery', d.id
FROM w2f_delivery d JOIN task t ON t.id = d.task_id
WHERE t.closed_at IS NULL AND d.subject_kind = 'task' AND d.state = 'failed'
UNION ALL
SELECT dc.task_id, 'unknown_dependency', dc.dependency_id
FROM w2f_dependency_current dc JOIN task t ON t.id = dc.task_id
WHERE t.closed_at IS NULL AND dc.state = 'unknown';

CREATE INDEX w2f_inbound_by_thread ON w2f_inbound(thread_id, attribution);
CREATE INDEX w2f_delivery_by_task ON w2f_delivery(task_id, state);






CREATE VIEW w2f_task_stage AS
SELECT t.id AS task_id,
  CASE
    WHEN t.closed_at IS NOT NULL THEN UPPER(t.closure)
    WHEN EXISTS (SELECT 1 FROM w2f_task_blocker b WHERE b.task_id = t.id
                 AND b.kind IN ('ambiguous_delivery','failed_delivery','unknown_dependency')) THEN 'BLOCKED'
    WHEN t.control_mode = 'cancel' THEN 'CANCELLING'
    WHEN t.control_mode = 'pause' THEN CASE
      WHEN EXISTS (SELECT 1 FROM w2f_run r WHERE r.task_id = t.id AND r.state IN ('starting','ready','stopping'))
        THEN 'PAUSING' ELSE 'PAUSED' END
    WHEN EXISTS (SELECT 1 FROM w2f_run r WHERE r.task_id = t.id AND r.state = 'unknown') THEN 'RECOVERING'
    WHEN EXISTS (SELECT 1 FROM w2f_work_item_current w WHERE w.task_id = t.id AND w.to_state = 'running')
      THEN 'RUNNING'
    WHEN EXISTS (SELECT 1 FROM w2f_work_item_current w WHERE w.task_id = t.id AND w.to_state = 'runnable')
      THEN 'QUEUED'
    WHEN EXISTS (SELECT 1 FROM w2f_task_blocker b WHERE b.task_id = t.id
                 AND b.kind IN ('unattributed_inbound','attributed_without_delivery',
                                'required_question_open','undelivered_input'))
      THEN 'WAITING_INPUT'
    WHEN EXISTS (SELECT 1 FROM job j WHERE j.task_id = t.id AND j.state IN ('QUEUED','RUNNING','CANCELLING'))
      THEN 'WAITING_EVENT'
    WHEN EXISTS (SELECT 1 FROM w2f_dependency_current dc WHERE dc.task_id = t.id AND dc.state = 'waiting')
      THEN 'WAITING_EVENT'
    WHEN EXISTS (
      SELECT 1 FROM w2f_candidate c
      WHERE c.id = (SELECT c2.id FROM w2f_candidate c2
                    WHERE c2.task_id = t.id AND c2.task_revision = t.revision
                    ORDER BY c2.created_at DESC, c2.id DESC LIMIT 1)
        AND NOT EXISTS (SELECT 1 FROM w2f_validation v WHERE v.candidate_id = c.id AND v.outcome = 'fail')
        AND (NOT EXISTS (SELECT 1 FROM w2f_validation v WHERE v.candidate_id = c.id AND v.outcome = 'pass')
          OR NOT EXISTS (SELECT 1 FROM w2f_review r WHERE r.candidate_id = c.id
                         AND r.reviewer_type = 'human' AND r.overall = 'pass' AND r.unresolved_count = 0)))
      THEN 'VERIFYING'
    WHEN EXISTS (
      SELECT 1 FROM w2f_candidate c
      WHERE c.id = (SELECT c2.id FROM w2f_candidate c2
                    WHERE c2.task_id = t.id AND c2.task_revision = t.revision
                    ORDER BY c2.created_at DESC, c2.id DESC LIMIT 1)
        AND NOT EXISTS (SELECT 1 FROM w2f_validation v WHERE v.candidate_id = c.id AND v.outcome = 'fail')
        AND EXISTS (SELECT 1 FROM w2f_validation v WHERE v.candidate_id = c.id AND v.outcome = 'pass')
        AND EXISTS (SELECT 1 FROM w2f_review r WHERE r.candidate_id = c.id
                    AND r.reviewer_type = 'human' AND r.overall = 'pass' AND r.unresolved_count = 0))
      THEN 'READY'
    ELSE 'QUEUED'
  END AS stage
FROM task t;




CREATE VIEW w2f_task_projection AS
SELECT t.id AS task_id,
  t.revision AS task_revision,
  t.criteria_revision,
  t.initial_input_set_digest,
  t.control_mode,
  t.closure,
  s.sequence AS facts_sequence,
  s.profile_id,
  s.profile_version,
  s.domain_watermarks_json,
  g.stage,
  (SELECT COUNT(*) FROM w2f_task_blocker b WHERE b.task_id = t.id) AS blocker_count,
  (SELECT group_concat(b.kind || '@' || b.ref, '|') FROM w2f_task_blocker b WHERE b.task_id = t.id)
    AS blocking_reasons,
  CASE WHEN EXISTS (
    SELECT 1 FROM w2f_candidate c
    WHERE c.task_id = t.id AND c.task_revision = t.revision
      AND EXISTS (SELECT 1 FROM w2f_acceptance_candidate ac
                  JOIN acceptance a ON a.id = ac.acceptance_id
                  WHERE ac.candidate_id = c.id AND a.task_id = t.id AND a.task_revision = t.revision))
    THEN 1 ELSE 0 END AS adopted
FROM task t
JOIN w2f_task_snapshot_check v ON v.task_id = t.id AND v.valid = 1
  AND v.sequence = (SELECT MAX(x.sequence) FROM w2f_task_snapshot_check x
                    WHERE x.task_id = t.id AND x.valid = 1)
JOIN w2f_task_snapshot s ON s.task_id = v.task_id AND s.sequence = v.sequence
JOIN w2f_task_stage g ON g.task_id = t.id;




CREATE VIEW w2f_task_untracked AS
SELECT t.id AS task_id, t.closed_at
FROM task t
WHERE NOT EXISTS (SELECT 1 FROM w2f_task_fact_state st WHERE st.task_id = t.id);
