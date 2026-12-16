CREATE TABLE `source_records` (
	`record_key` text PRIMARY KEY NOT NULL,
	`source` text NOT NULL,
	`connection_id` text NOT NULL,
	`message_id` text NOT NULL,
	`thread_id` text,
	`account` text NOT NULL,
	`actor_name` text NOT NULL,
	`subject` text NOT NULL,
	`excerpt` text NOT NULL,
	`url` text,
	`by_you` integer NOT NULL,
	`addressed_to` text NOT NULL,
	`labels` text NOT NULL,
	`occurred_at` integer NOT NULL,
	`collected_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `source_records_time_idx` ON `source_records` (`occurred_at`,`record_key`);--> statement-breakpoint
CREATE INDEX `source_records_source_time_idx` ON `source_records` (`source`,`occurred_at`,`record_key`);--> statement-breakpoint
CREATE INDEX `source_records_connection_time_idx` ON `source_records` (`connection_id`,`occurred_at`,`record_key`);--> statement-breakpoint
CREATE INDEX `source_records_thread_time_idx` ON `source_records` (`thread_id`,`occurred_at`,`record_key`);--> statement-breakpoint
CREATE INDEX `source_records_addressed_time_idx` ON `source_records` (`addressed_to`,`occurred_at`,`record_key`);--> statement-breakpoint
ALTER TABLE `concierge_follow_items` ADD `record_key` text;