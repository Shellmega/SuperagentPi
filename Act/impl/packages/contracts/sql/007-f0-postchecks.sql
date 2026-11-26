SELECT 'profile' AS check_name, COUNT(*) AS n
FROM w2f_fact_profile WHERE profile_id = 'm0'
HAVING COUNT(*) <> 1;

SELECT 'profile-domains' AS check_name
FROM w2f_fact_profile
WHERE profile_id = 'm0'
  AND (json_array_length(required_domains_json) = 0
    OR json_array_length(not_applicable_domains_json) = 0);


SELECT task_id, domain, watermark
FROM w2f_task_fact_state
WHERE mode = 'not_applicable' AND watermark <> 0;


SELECT task_id, sequence
FROM w2f_task_snapshot_check
WHERE complete = 1 AND valid = 0;


SELECT name FROM sqlite_master
WHERE type = 'index' AND name = 'w2f_one_acceptance_per_revision' AND sql IS NULL;


SELECT st.task_id, st.domain
FROM w2f_task_fact_state st LEFT JOIN task t ON t.id = st.task_id
WHERE t.id IS NULL;
