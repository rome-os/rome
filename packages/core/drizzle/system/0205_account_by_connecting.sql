ALTER TABLE `identity_accounts` ADD `by_connecting` integer DEFAULT false NOT NULL;--> statement-breakpoint
-- Of a person's connected accounts on one platform, the first keeps the messages sent
-- to them, as it did before this column.
UPDATE `identity_accounts` SET `by_connecting` = true
WHERE EXISTS (
  SELECT 1 FROM `connection_grants` g
  WHERE g.`platform` = `identity_accounts`.`platform`
    AND g.`account_id` = `identity_accounts`.`account_id` AND g.`state` != 'unauthorized'
) AND EXISTS (
  SELECT 1 FROM `identity_accounts` earlier
  JOIN `connection_grants` g ON g.`platform` = earlier.`platform`
    AND g.`account_id` = earlier.`account_id` AND g.`state` != 'unauthorized'
  WHERE earlier.`identity_id` = `identity_accounts`.`identity_id`
    AND earlier.`platform` = `identity_accounts`.`platform`
    AND (earlier.`created_at`, earlier.rowid) < (`identity_accounts`.`created_at`, `identity_accounts`.rowid)
);
