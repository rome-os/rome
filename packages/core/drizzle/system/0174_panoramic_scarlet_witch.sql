CREATE TABLE `watch_state` (
	`service` text NOT NULL,
	`item` text NOT NULL,
	`value` text NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`service`, `item`)
);
--> statement-breakpoint
CREATE TABLE `watched_events` (
	`event_id` text PRIMARY KEY NOT NULL,
	`topic` text NOT NULL,
	`received_at` integer NOT NULL,
	`payload_json` text NOT NULL,
	`published_at` integer
);
--> statement-breakpoint
CREATE INDEX `idx_watched_events_received_at` ON `watched_events` (`received_at`);