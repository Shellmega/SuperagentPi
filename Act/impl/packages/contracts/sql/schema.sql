PRAGMA journal_mode = WAL;
PRAGMA synchronous = FULL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;
PRAGMA wal_autocheckpoint = 1000;

CREATE TABLE schema_migration (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);


CREATE TABLE idempotency (
  key TEXT PRIMARY KEY,
  request_digest TEXT NOT NULL,
  receipt_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE space (id TEXT PRIMARY KEY, name TEXT NOT NULL, policy_version INTEGER NOT NULL,
  quota_json TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE thread (id TEXT PRIMARY KEY, space_id TEXT NOT NULL REFERENCES space(id),
  topic TEXT, created_at TEXT NOT NULL);

CREATE TABLE event (
  id TEXT PRIMARY KEY, space_id TEXT NOT NULL, source TEXT NOT NULL, source_event_id TEXT NOT NULL,
  thread_id TEXT NOT NULL, actor_kind TEXT NOT NULL, actor_id TEXT NOT NULL,
  type TEXT NOT NULL, sequence INTEGER NOT NULL, occurred_at TEXT NOT NULL, received_at TEXT NOT NULL,
  payload_ref TEXT NOT NULL, sensitivity TEXT NOT NULL,
  UNIQUE (space_id, source, source_event_id)
);


CREATE TABLE request_unit (
  id TEXT PRIMARY KEY, space_id TEXT NOT NULL, thread_id TEXT NOT NULL, actor_ref TEXT NOT NULL,
  opened_at TEXT NOT NULL, closed_at TEXT
);


CREATE TABLE admission_request (
  id TEXT PRIMARY KEY, request_unit_id TEXT NOT NULL REFERENCES request_unit(id),
  task_kind TEXT NOT NULL, intent_digest TEXT NOT NULL, created_at TEXT NOT NULL,
  UNIQUE (request_unit_id, intent_digest)
);


CREATE TABLE admission_context (
  id TEXT PRIMARY KEY, admission_request_id TEXT NOT NULL REFERENCES admission_request(id),
  version INTEGER NOT NULL, schema_version TEXT NOT NULL,
  grant_ref TEXT NOT NULL, scope_version INTEGER NOT NULL,
  criteria_ref TEXT NOT NULL, criteria_revision INTEGER NOT NULL,
  requirement_set_ref TEXT NOT NULL, initial_input_set_digest TEXT NOT NULL,
  budget_policy_ref TEXT NOT NULL, funding_origin TEXT NOT NULL,
  policy_version INTEGER NOT NULL, expires_at TEXT NOT NULL, superseded_at TEXT,
  UNIQUE (admission_request_id, version)
);
CREATE UNIQUE INDEX one_current_context ON admission_context(admission_request_id)
  WHERE superseded_at IS NULL;

CREATE TABLE trigger (
  id TEXT PRIMARY KEY, event_id TEXT NOT NULL UNIQUE REFERENCES event(id),
  thread_id TEXT NOT NULL, request_unit_id TEXT NOT NULL REFERENCES request_unit(id),
  admission_request_id TEXT NOT NULL REFERENCES admission_request(id),
  admitted_at TEXT NOT NULL, disposition TEXT NOT NULL DEFAULT 'pending',
  credit_consumed INTEGER NOT NULL DEFAULT 0 CHECK (credit_consumed IN (0,1)),
  correction_count INTEGER NOT NULL DEFAULT 0, omitted_count INTEGER NOT NULL DEFAULT 0
);


CREATE TABLE router_batch (
  id TEXT PRIMARY KEY, space_id TEXT NOT NULL, policy_version INTEGER NOT NULL,
  created_at TEXT NOT NULL, closed_at TEXT
);
CREATE TABLE batch_trigger (
  batch_id TEXT NOT NULL REFERENCES router_batch(id), trigger_id TEXT NOT NULL REFERENCES trigger(id),
  ordinal INTEGER NOT NULL, included_at TEXT NOT NULL, PRIMARY KEY (batch_id, trigger_id)
);
CREATE TABLE batch_attempt (
  id TEXT PRIMARY KEY, batch_id TEXT NOT NULL REFERENCES router_batch(id),
  attempt_seq INTEGER NOT NULL, snapshot_json TEXT NOT NULL, snapshot_digest TEXT NOT NULL,
  opened_at TEXT NOT NULL, closed_at TEXT,
  submissions INTEGER NOT NULL DEFAULT 0, model_requests INTEGER NOT NULL DEFAULT 0,
  UNIQUE (batch_id, attempt_seq)
);

CREATE TABLE decision (
  id TEXT PRIMARY KEY, attempt_id TEXT NOT NULL REFERENCES batch_attempt(id),
  actor_kind TEXT NOT NULL, actor_id TEXT NOT NULL, outcome TEXT NOT NULL,
  reasons_json TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE TABLE decision_trigger (
  decision_id TEXT NOT NULL REFERENCES decision(id), trigger_id TEXT NOT NULL REFERENCES trigger(id),
  role TEXT NOT NULL, PRIMARY KEY (decision_id, trigger_id)
);

CREATE TABLE task (
  id TEXT PRIMARY KEY, space_id TEXT NOT NULL, kind TEXT NOT NULL,
  objective TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1,
  acceptance_criteria_ref TEXT NOT NULL, criteria_revision INTEGER NOT NULL,
  parent_task_id TEXT, root_task_id TEXT NOT NULL,
  control_mode TEXT NOT NULL DEFAULT 'run', closure TEXT,
  batch_id TEXT NOT NULL REFERENCES router_batch(id),
  credit_trigger_id TEXT NOT NULL UNIQUE REFERENCES trigger(id),
  initial_input_set_digest TEXT NOT NULL, deadline_at TEXT,
  created_at TEXT NOT NULL, closed_at TEXT, archived_at TEXT,
  CHECK (archived_at IS NULL OR closed_at IS NOT NULL)
);
CREATE INDEX task_family ON task(root_task_id);
CREATE INDEX task_capacity ON task(space_id) WHERE closed_at IS NULL;


CREATE TABLE context_consumption (
  context_id TEXT PRIMARY KEY REFERENCES admission_context(id),
  task_id TEXT NOT NULL UNIQUE REFERENCES task(id),
  consumed_at TEXT NOT NULL
);

CREATE TABLE assignment (
  id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES task(id), run_id TEXT NOT NULL,
  session_id TEXT NOT NULL, owner TEXT NOT NULL, lease_epoch INTEGER NOT NULL,
  lease_until TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX one_active_assignment ON assignment(task_id)
  WHERE status IN ('active','recovering');


CREATE TABLE budget_account (
  id TEXT PRIMARY KEY, scope TEXT NOT NULL, owner_id TEXT NOT NULL,
  unit TEXT NOT NULL CHECK (unit IN ('input_tokens','output_tokens','tool_calls')),
  allocated INTEGER NOT NULL, spent INTEGER NOT NULL DEFAULT 0, reserved INTEGER NOT NULL DEFAULT 0,
  CHECK (spent >= 0 AND reserved >= 0 AND spent + reserved <= allocated),
  UNIQUE (owner_id, unit)
);
CREATE TABLE reservation (
  id TEXT PRIMARY KEY, group_id TEXT NOT NULL,
  account_id TEXT NOT NULL REFERENCES budget_account(id), task_id TEXT NOT NULL,
  request_id TEXT NOT NULL, amount INTEGER NOT NULL CHECK (amount > 0),
  state TEXT NOT NULL CHECK (state IN ('reserved','settled','released')),
  created_at TEXT NOT NULL, settled_at TEXT,
  UNIQUE (request_id, account_id)
);
CREATE TABLE storage_gauge (
  task_id TEXT PRIMARY KEY REFERENCES task(id),
  used_bytes INTEGER NOT NULL DEFAULT 0,
  peak_reserved_bytes INTEGER NOT NULL DEFAULT 0,
  limit_bytes INTEGER NOT NULL,
  CHECK (used_bytes >= 0 AND peak_reserved_bytes >= 0)
);

CREATE TABLE job (
  id TEXT PRIMARY KEY, request_id TEXT NOT NULL UNIQUE, task_id TEXT NOT NULL,
  run_id TEXT NOT NULL, lease_epoch INTEGER NOT NULL, state TEXT NOT NULL,
  deadline_at TEXT NOT NULL, result_ref TEXT, state_version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);

CREATE TABLE artifact (id TEXT PRIMARY KEY, digest TEXT NOT NULL UNIQUE, media_type TEXT NOT NULL,
  size INTEGER NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE artifact_version (
  id TEXT PRIMARY KEY, artifact_id TEXT NOT NULL REFERENCES artifact(id),
  version INTEGER NOT NULL, manifest_json TEXT NOT NULL, producer_run_id TEXT NOT NULL,
  parents_json TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE (artifact_id, version)
);
CREATE TABLE head (object_id TEXT PRIMARY KEY, version_id TEXT NOT NULL, updated_at TEXT NOT NULL);

CREATE TABLE acceptance (
  id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES task(id),
  manifest_digest TEXT NOT NULL, task_revision INTEGER NOT NULL,
  criteria_revision INTEGER NOT NULL, initial_input_set_digest TEXT NOT NULL,
  accepted_by TEXT NOT NULL, accepted_at TEXT NOT NULL,
  UNIQUE (task_id, manifest_digest)
);

CREATE TABLE outbox (id TEXT PRIMARY KEY, kind TEXT NOT NULL, payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL, sent_at TEXT, attempts INTEGER NOT NULL DEFAULT 0);

CREATE TABLE tool_audit (
  id TEXT PRIMARY KEY, run_id TEXT NOT NULL, tool TEXT NOT NULL, args_digest TEXT NOT NULL,
  verdict TEXT NOT NULL, code TEXT, at TEXT NOT NULL
);
