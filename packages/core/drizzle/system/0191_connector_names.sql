CREATE TABLE `connector_names` (
	`prefix` text PRIMARY KEY NOT NULL,
	`platform` text NOT NULL,
	`account_id` text,
	`connection_id` text
);
--> statement-breakpoint
CREATE UNIQUE INDEX `connector_names_connection_id_unique` ON `connector_names` (`connection_id`);--> statement-breakpoint
-- GitHub's two connections reach one account, which Rome knows by its platform.
UPDATE OR IGNORE `connection_grants` SET `platform` = 'github' WHERE `platform` = 'github_app';
