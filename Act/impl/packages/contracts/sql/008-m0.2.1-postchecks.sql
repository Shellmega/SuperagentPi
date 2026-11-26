SELECT a.acceptance_id FROM w2f_acceptance_candidate a JOIN w2f_validation v ON v.id = a.validation_id
WHERE v.candidate_id <> a.candidate_id;
SELECT a.acceptance_id FROM w2f_acceptance_candidate a JOIN w2f_review r ON r.id = a.review_id
WHERE r.candidate_id <> a.candidate_id;
