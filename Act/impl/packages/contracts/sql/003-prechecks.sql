SELECT 'intent-origin' AS reason, ar.id AS id
FROM admission_request ar LEFT JOIN trigger t ON t.admission_request_id=ar.id
GROUP BY ar.id HAVING COUNT(DISTINCT t.event_id)<>1
UNION ALL
SELECT 'capacity',t.space_id FROM task t
LEFT JOIN space_capacity c ON c.space_id=t.space_id
WHERE t.closed_at IS NULL GROUP BY t.space_id
HAVING COUNT(*)>COALESCE(MAX(c.open_limit),0)
UNION ALL
SELECT 'capacity',root_task_id FROM task GROUP BY root_task_id HAVING COUNT(*)>16
UNION ALL
SELECT 'legacy-closure',id FROM task
WHERE (closed_at IS NULL)<>(closure IS NULL)
 OR (closure IS NOT NULL AND closure NOT IN ('succeeded','failed','cancelled'))
 OR (closure='succeeded' AND NOT EXISTS (
   SELECT 1 FROM acceptance a WHERE a.task_id=task.id AND a.task_revision=task.revision
   AND a.criteria_revision=task.criteria_revision AND a.initial_input_set_digest=task.initial_input_set_digest
 ));
