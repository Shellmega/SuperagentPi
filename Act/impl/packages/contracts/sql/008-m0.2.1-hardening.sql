CREATE TRIGGER w2f_task_revision_monotone BEFORE UPDATE OF revision ON task
WHEN OLD.closed_at IS NULL AND NEW.revision <> OLD.revision + 1
BEGIN SELECT RAISE(ABORT,'E_STALE_REVISION:task-revision-rollback'); END;

CREATE TRIGGER w2f_fact_profile_update BEFORE UPDATE ON w2f_fact_profile
WHEN NEW.profile_id IS NOT OLD.profile_id
  OR NEW.profile_version <> OLD.profile_version + 1
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:fact-profile-update'); END;

CREATE TRIGGER w2f_fact_profile_no_delete BEFORE DELETE ON w2f_fact_profile
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:fact-profile-no-delete'); END;


CREATE TRIGGER w2f_task_fact_state_step BEFORE UPDATE OF watermark ON w2f_task_fact_state
WHEN NEW.watermark >= OLD.watermark AND NEW.watermark <> OLD.watermark + 1
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:fact-watermark-jump'); END;

ALTER TABLE w2f_delivery_fact ADD COLUMN evidence_artifact_id TEXT REFERENCES artifact(id);


CREATE TRIGGER w2f_delivery_fact_evidence_artifact BEFORE INSERT ON w2f_delivery_fact
WHEN (SELECT state FROM w2f_delivery WHERE id = NEW.delivery_id) NOT IN ('settled','failed')
 AND NEW.evidence_kind IN ('pi_queue_ack','turn_context_observed','adoption_recorded')
 AND (NEW.evidence_artifact_id IS NULL OR NOT EXISTS (
   SELECT 1 FROM artifact a WHERE a.id = NEW.evidence_artifact_id AND length(a.digest) = 64))
BEGIN SELECT RAISE(ABORT,'E_EVIDENCE_INVALID:delivery-evidence-artifact'); END;

DROP TRIGGER w2f_inbound_attribution_domain;
CREATE TRIGGER w2f_inbound_attribution_domain AFTER UPDATE OF attribution ON w2f_inbound
WHEN COALESCE(NEW.task_id, OLD.task_id) IS NOT NULL AND EXISTS (SELECT 1 FROM task WHERE id = COALESCE(NEW.task_id, OLD.task_id))
BEGIN
  UPDATE w2f_task_fact_state SET watermark = watermark + 1,
    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
  WHERE task_id = COALESCE(NEW.task_id, OLD.task_id) AND domain = 'delivery';
END;

DROP TRIGGER w2f_delivery_fact_version;
CREATE TRIGGER w2f_delivery_fact_version BEFORE INSERT ON w2f_delivery_fact
WHEN (SELECT state FROM w2f_delivery WHERE id = NEW.delivery_id) NOT IN ('settled','failed')
 AND NEW.fact_version <> (SELECT fact_version + 1 FROM w2f_delivery WHERE id = NEW.delivery_id)
BEGIN SELECT RAISE(ABORT,'E_DECISION_CONFLICT:delivery-fact-version'); END;

DROP TRIGGER w2f_delivery_fact_from_state;
CREATE TRIGGER w2f_delivery_fact_from_state BEFORE INSERT ON w2f_delivery_fact
WHEN (SELECT state FROM w2f_delivery WHERE id = NEW.delivery_id) NOT IN ('settled','failed')
 AND NEW.from_state <> (SELECT state FROM w2f_delivery WHERE id = NEW.delivery_id)
BEGIN SELECT RAISE(ABORT,'E_DECISION_CONFLICT:delivery-fact-from-state'); END;

DROP TRIGGER w2f_delivery_fact_observed_evidence;
CREATE TRIGGER w2f_delivery_fact_observed_evidence BEFORE INSERT ON w2f_delivery_fact
WHEN (SELECT state FROM w2f_delivery WHERE id = NEW.delivery_id) NOT IN ('settled','failed')
 AND NEW.to_state IN ('queued','observed','settled')
 AND (NEW.run_id IS NULL OR (NEW.to_state IN ('observed','settled') AND NEW.turn_id IS NULL))
BEGIN SELECT RAISE(ABORT,'E_VALIDATION:delivery-run-turn-evidence'); END;

DROP TRIGGER w2f_delivery_fact_settled_revision;
CREATE TRIGGER w2f_delivery_fact_settled_revision BEFORE INSERT ON w2f_delivery_fact
WHEN (SELECT state FROM w2f_delivery WHERE id = NEW.delivery_id) NOT IN ('settled','failed')
 AND NEW.to_state = 'settled' AND (
  NEW.adopted_revision IS NULL
  OR NEW.adopted_revision < (SELECT task_revision FROM w2f_delivery WHERE id = NEW.delivery_id))
BEGIN SELECT RAISE(ABORT,'E_STALE_REVISION:delivery-settled-revision'); END;

DROP TRIGGER w2f_acceptance_review;
CREATE TRIGGER w2f_acceptance_review BEFORE INSERT ON w2f_acceptance_candidate
WHEN ((SELECT review_requirement FROM w2f_fact_profile WHERE profile_id = 'm0') = 'human'
 AND NOT EXISTS (
   SELECT 1 FROM w2f_review r WHERE r.candidate_id = NEW.candidate_id
     AND r.reviewer_type = 'human' AND r.overall = 'pass' AND r.unresolved_count = 0))
 OR EXISTS (SELECT 1 FROM w2f_review r WHERE r.candidate_id = NEW.candidate_id AND r.overall = 'fail')
BEGIN SELECT RAISE(ABORT,'E_CLOSE_NOT_JUSTIFIED:acceptance-review'); END;

DROP TRIGGER w2f_acceptance_binding;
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

CREATE TRIGGER w2f_acceptance_evidence BEFORE INSERT ON w2f_acceptance_candidate
WHEN (NEW.validation_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM w2f_validation v WHERE v.id = NEW.validation_id AND v.candidate_id = NEW.candidate_id))
 OR (NEW.review_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM w2f_review r WHERE r.id = NEW.review_id AND r.candidate_id = NEW.candidate_id))
BEGIN SELECT RAISE(ABORT,'E_EVIDENCE_INVALID:acceptance-evidence-binding'); END;

DROP TRIGGER w2f_snapshot_complete;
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
      OR (st.mode = 'not_applicable' AND st.watermark <> 0))
  OR (SELECT COUNT(DISTINCT j.key) FROM json_each(NEW.domain_watermarks_json) j)
     <> (SELECT COUNT(*) FROM json_each(NEW.domain_watermarks_json))
  OR EXISTS (
    SELECT 1 FROM w2f_fact_profile p, json_each(p.required_domains_json) r
    WHERE p.profile_id = NEW.profile_id AND p.profile_version = NEW.profile_version
      AND NOT EXISTS (SELECT 1 FROM json_each(NEW.domain_watermarks_json) j WHERE j.key = r.value)))
BEGIN SELECT RAISE(ABORT,'E_PROJECTION_FACTS:snapshot-incomplete'); END;

DROP VIEW w2f_task_snapshot_watermark_check;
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
  AND (SELECT COUNT(DISTINCT j.key) FROM json_each(s.domain_watermarks_json) j)
      = (SELECT COUNT(*) FROM json_each(s.domain_watermarks_json))
  AND NOT EXISTS (
    SELECT 1 FROM w2f_fact_profile p, json_each(p.required_domains_json) r
    WHERE p.profile_id = s.profile_id AND p.profile_version = s.profile_version
      AND NOT EXISTS (SELECT 1 FROM json_each(s.domain_watermarks_json) j WHERE j.key = r.value))
  THEN 1 ELSE 0 END AS watermark_current
FROM w2f_task_snapshot s;

DROP VIEW w2f_task_snapshot_check;
CREATE VIEW w2f_task_snapshot_check AS
SELECT s.task_id, s.sequence, s.complete,
  b.binding_valid, w.watermark_current,
  CASE WHEN s.complete = 1 AND b.binding_valid = 1 AND w.watermark_current = 1
    THEN 1 ELSE 0 END AS valid
FROM w2f_task_snapshot s
JOIN w2f_task_snapshot_binding_check b ON b.task_id = s.task_id AND b.sequence = s.sequence
JOIN w2f_task_snapshot_watermark_check w ON w.task_id = s.task_id AND w.sequence = s.sequence;

DROP VIEW w2f_task_blocker;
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
  AND ((i.delivery_requirement = 'required' AND NOT EXISTS (
         SELECT 1 FROM w2f_delivery d WHERE d.event_id = i.event_id AND d.task_id = i.task_id))
    OR (i.delivery_requirement = 'none' AND NOT EXISTS (
         SELECT 1 FROM w2f_answer a WHERE a.answer_event_id = i.event_id AND a.task_id = i.task_id)))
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

DROP VIEW w2f_task_stage;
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
                         AND r.reviewer_type = 'human' AND r.overall = 'pass' AND r.unresolved_count = 0)
          OR EXISTS (SELECT 1 FROM w2f_review r WHERE r.candidate_id = c.id AND r.overall = 'fail')))
      THEN 'VERIFYING'
    WHEN EXISTS (
      SELECT 1 FROM w2f_candidate c
      WHERE c.id = (SELECT c2.id FROM w2f_candidate c2
                    WHERE c2.task_id = t.id AND c2.task_revision = t.revision
                    ORDER BY c2.created_at DESC, c2.id DESC LIMIT 1)
        AND NOT EXISTS (SELECT 1 FROM w2f_validation v WHERE v.candidate_id = c.id AND v.outcome = 'fail')
        AND EXISTS (SELECT 1 FROM w2f_validation v WHERE v.candidate_id = c.id AND v.outcome = 'pass')
        AND EXISTS (SELECT 1 FROM w2f_review r WHERE r.candidate_id = c.id
                    AND r.reviewer_type = 'human' AND r.overall = 'pass' AND r.unresolved_count = 0)
        AND NOT EXISTS (SELECT 1 FROM w2f_review r WHERE r.candidate_id = c.id AND r.overall = 'fail'))
      THEN 'READY'
    ELSE 'QUEUED'
  END AS stage
FROM task t;

DROP VIEW w2f_task_projection;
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




CREATE VIEW w2f_watermark_audit AS
SELECT st.task_id, st.domain, st.watermark AS recorded,
  CASE st.domain
    WHEN 'work_item' THEN (SELECT COUNT(*) FROM w2f_work_item_fact f WHERE f.task_id = st.task_id)
    WHEN 'dependency' THEN (SELECT COUNT(*) FROM w2f_dependency_fact f WHERE f.task_id = st.task_id)
    WHEN 'candidate' THEN (SELECT COUNT(*) FROM w2f_candidate c WHERE c.task_id = st.task_id)
      + (SELECT COUNT(*) FROM w2f_validation v WHERE v.task_id = st.task_id)
      + (SELECT COUNT(*) FROM w2f_review r WHERE r.task_id = st.task_id)
      + (SELECT COUNT(*) FROM w2f_acceptance_candidate ac JOIN w2f_candidate c ON c.id = ac.candidate_id WHERE c.task_id = st.task_id)
    WHEN 'delivery' THEN (SELECT COUNT(*) FROM w2f_delivery d WHERE d.task_id = st.task_id)
      + (SELECT COUNT(*) FROM w2f_delivery_fact df JOIN w2f_delivery d ON d.id = df.delivery_id WHERE d.task_id = st.task_id)
    WHEN 'run' THEN (SELECT COUNT(*) FROM w2f_run r WHERE r.task_id = st.task_id)
      + (SELECT COUNT(*) FROM w2f_run_fact rf JOIN w2f_run r ON r.id = rf.run_id WHERE r.task_id = st.task_id)
      + (SELECT COUNT(*) FROM assignment a WHERE a.task_id = st.task_id)
    WHEN 'job' THEN (SELECT COUNT(*) FROM job j WHERE j.task_id = st.task_id)
    WHEN 'question' THEN (SELECT COUNT(*) FROM w2f_question q WHERE q.task_id = st.task_id)
      + (SELECT COUNT(*) FROM w2f_answer a WHERE a.task_id = st.task_id)
    ELSE NULL
  END AS observed
FROM w2f_task_fact_state st;
