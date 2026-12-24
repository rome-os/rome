-- What Rome keeps of an added service's account moves from the service, which had
-- one account, to that account.
CREATE TABLE `added_service_accounts` (
	`connection_id` text PRIMARY KEY NOT NULL,
	`address` text NOT NULL,
	`tools` text NOT NULL,
	`tools_read_at` integer NOT NULL,
	FOREIGN KEY (`connection_id`) REFERENCES `connections`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
INSERT INTO `added_service_accounts`("connection_id", "address", "tools", "tools_read_at") SELECT c.id, s.address, s.tools, s.tools_read_at FROM `added_services` s JOIN `connections` c ON c.connection_kind = s.id;--> statement-breakpoint
ALTER TABLE `added_services` DROP COLUMN `address`;--> statement-breakpoint
ALTER TABLE `added_services` DROP COLUMN `tools`;--> statement-breakpoint
ALTER TABLE `added_services` DROP COLUMN `tools_read_at`;
