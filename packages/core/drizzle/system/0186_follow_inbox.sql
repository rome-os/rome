CREATE TABLE `concierge_follow_inbox` (
	`seq` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`owner_key` text NOT NULL,
	`event_id` text NOT NULL,
	`event` text,
	`received_at` integer NOT NULL,
	`triaged_at` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX `idx_concierge_follow_inbox_owner_event` ON `concierge_follow_inbox` (`owner_key`,`event_id`);--> statement-breakpoint
CREATE INDEX `idx_concierge_follow_inbox_triaged` ON `concierge_follow_inbox` (`triaged_at`,`received_at`);