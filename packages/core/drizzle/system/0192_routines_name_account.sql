ALTER TABLE `routines` ADD `account` text;--> statement-breakpoint
-- A tool was named by its account's prefix, such as `shopify-2:call`. It is now
-- named by its service, and the routine keeps the account beside it. A routine
-- named for its action has no name of its own, and still has none.
UPDATE `routines` AS `r` SET
	`action_name` = `c`.`platform` || substr(`r`.`action_name`, instr(`r`.`action_name`, ':')),
	`name` = CASE
		WHEN `r`.`name` IN (`r`.`action_name`, substr(`r`.`action_name`, instr(`r`.`action_name`, ':') + 1))
		THEN `c`.`platform` || substr(`r`.`action_name`, instr(`r`.`action_name`, ':'))
		ELSE `r`.`name` END,
	`account` = `c`.`account_id`
FROM `connector_names` AS `c`
WHERE instr(`r`.`action_name`, ':') > 1
	AND `c`.`prefix` = substr(`r`.`action_name`, 1, instr(`r`.`action_name`, ':') - 1);
--> statement-breakpoint
-- A call by service held the service, the account and the tool in its arguments.
-- One saved for a connection that is gone names an account no service has, so it
-- never runs on another.
UPDATE `routines` SET
	`action_name` = json_extract(`args`, '$.service') || ':' || json_extract(`args`, '$.tool'),
	`name` = CASE
		WHEN `name` IN ('system:call_account_tool', 'call_account_tool')
		THEN json_extract(`args`, '$.service') || ':' || json_extract(`args`, '$.tool')
		ELSE `name` END,
	`account` = CASE
		WHEN json_extract(`args`, '$.connection') IS NULL THEN json_extract(`args`, '$.account')
		ELSE coalesce(
			(SELECT `account_id` FROM `connector_names` WHERE `connection_id` = json_extract(`routines`.`args`, '$.connection')),
			json_extract(`args`, '$.account'),
			'an account that was disconnected'
		) END,
	`args` = coalesce(json_extract(`args`, '$.args'), '{}')
WHERE `action_name` = 'system:call_account_tool'
	AND json_type(`args`, '$.service') = 'text'
	AND json_type(`args`, '$.tool') = 'text';
--> statement-breakpoint
DROP TABLE `connector_names`;
