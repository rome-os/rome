CREATE TABLE `connector_names` (
	`prefix` text PRIMARY KEY NOT NULL,
	`kind` text NOT NULL,
	`account_id` text,
	`connection_id` text
);
--> statement-breakpoint
CREATE UNIQUE INDEX `connector_names_connection_id_unique` ON `connector_names` (`connection_id`);