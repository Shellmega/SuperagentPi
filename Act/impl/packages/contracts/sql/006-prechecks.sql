SELECT 'legacy-trigger-state' AS reason,id FROM trigger
WHERE disposition NOT IN ('pending','accepted','ignored','stopped','unavailable')
 OR typeof(credit_consumed)<>'integer' OR credit_consumed NOT IN (0,1)
 OR typeof(correction_count)<>'integer' OR correction_count<0
 OR typeof(omitted_count)<>'integer' OR omitted_count<0;
