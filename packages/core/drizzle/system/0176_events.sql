CREATE TABLE `events` (
	`seq` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`topic` text NOT NULL,
	`event_id` text NOT NULL,
	`publisher` text NOT NULL,
	`ordering_key` text,
	`data` text NOT NULL,
	`published_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `events_repeat_idx` ON `events` (`topic`,`event_id`,`seq`);--> statement-breakpoint
CREATE INDEX `events_published_idx` ON `events` (`published_at`);