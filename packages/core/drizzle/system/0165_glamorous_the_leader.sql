CREATE TABLE `concierge_brief_runs` (
	`id` text PRIMARY KEY NOT NULL,
	`run_key` text NOT NULL,
	`owner_key` text NOT NULL,
	`slot` text NOT NULL,
	`local_date` text NOT NULL,
	`phase` text NOT NULL,
	`lease_token` text NOT NULL,
	`lease_until` integer NOT NULL,
	`seen` text NOT NULL,
	`draft` text,
	`chat_id` text,
	`message_id` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `concierge_brief_runs_run_key_unique` ON `concierge_brief_runs` (`run_key`);--> statement-breakpoint
CREATE INDEX `idx_concierge_brief_runs_owner` ON `concierge_brief_runs` (`owner_key`,`created_at`);--> statement-breakpoint
CREATE TABLE `concierge_told` (
	`id` text PRIMARY KEY NOT NULL,
	`owner_key` text NOT NULL,
	`topic_key` text NOT NULL,
	`fingerprint` text NOT NULL,
	`via` text NOT NULL,
	`chat_id` text NOT NULL,
	`message_id` text NOT NULL,
	`told_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uq_concierge_told_fact` ON `concierge_told` (`owner_key`,`topic_key`,`fingerprint`);--> statement-breakpoint
CREATE INDEX `idx_concierge_told_recent` ON `concierge_told` (`owner_key`,`told_at`);