SELECT 'budget-overcommit' AS reason,account_id AS id,available
FROM account_available WHERE available<0;
