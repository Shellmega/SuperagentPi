SELECT 'integer-budget' AS reason,id FROM reservation WHERE typeof(amount)<>'integer'
UNION ALL
SELECT 'integer-budget',id FROM budget_account WHERE typeof(allocated)<>'integer' OR typeof(spent)<>'integer';
