SELECT name AS object, type FROM sqlite_master WHERE name IN (
 'w2f_task_revision_monotone','w2f_fact_profile_update','w2f_fact_profile_no_delete',
 'w2f_task_fact_state_step','w2f_delivery_fact_evidence_artifact','w2f_acceptance_evidence','w2f_watermark_audit');
SELECT name AS object FROM pragma_table_info('w2f_delivery_fact') WHERE name = 'evidence_artifact_id';
SELECT task_id,domain,watermark FROM w2f_task_fact_state WHERE watermark < 0;
SELECT 'expected-version-7' AS problem WHERE
 (SELECT COUNT(*) FROM schema_migration) <> 7 OR
 (SELECT MAX(version) FROM schema_migration) IS NOT 7 OR
 NOT EXISTS (SELECT 1 FROM schema_migration WHERE version = 7);
SELECT 'missing-profile-m0' AS problem WHERE NOT EXISTS (SELECT 1 FROM w2f_fact_profile WHERE profile_id = 'm0');
