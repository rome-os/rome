CREATE TABLE `mailbox_cursors` (
	`mailbox_id` text PRIMARY KEY NOT NULL,
	`seq` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `mailbox_requests` (
	`position` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`id` text NOT NULL,
	`owner` text NOT NULL,
	`path` text NOT NULL,
	`order_key` text NOT NULL,
	`method` text NOT NULL,
	`query` text NOT NULL,
	`headers` text NOT NULL,
	`body` blob NOT NULL,
	`received_at` integer NOT NULL,
	`fetched_at` integer NOT NULL,
	`failures` integer DEFAULT 0 NOT NULL,
	`waits` integer DEFAULT 0 NOT NULL,
	`next_attempt_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `mailbox_requests_id_unique` ON `mailbox_requests` (`id`);--> statement-breakpoint
CREATE INDEX `idx_mailbox_requests_order` ON `mailbox_requests` (`order_key`,`position`);