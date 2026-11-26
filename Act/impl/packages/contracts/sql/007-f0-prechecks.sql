SELECT name AS object, type
FROM sqlite_master
WHERE name LIKE 'w2f\_%' ESCAPE '\';



SELECT task_id, task_revision, COUNT(*) AS n
FROM acceptance
GROUP BY task_id, task_revision
HAVING COUNT(*) > 1;


SELECT e.id AS event_id, e.space_id
FROM event e LEFT JOIN space s ON s.id = e.space_id
WHERE s.id IS NULL;


SELECT a.id AS acceptance_id, a.task_id, a.task_revision, t.revision
FROM acceptance a JOIN task t ON t.id = a.task_id
WHERE a.task_revision > t.revision OR a.criteria_revision > t.criteria_revision;


SELECT id, revision, criteria_revision
FROM task
WHERE revision < 1 OR criteria_revision < 1;
