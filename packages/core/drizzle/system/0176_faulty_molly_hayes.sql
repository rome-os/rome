PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_event_deliveries` (
	`consumer` text NOT NULL,
	`event_id` text NOT NULL,
	`topic` text NOT NULL,
	`source` text NOT NULL,
	`payload` text NOT NULL,
	`emitted_at` text NOT NULL,
	`delivery_key` text NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL,
	`next_attempt_at` integer NOT NULL,
	`last_error` text,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`topic`, `event_id`, `consumer`)
);
--> statement-breakpoint
INSERT INTO `__new_event_deliveries`("consumer", "event_id", "topic", "source", "payload", "emitted_at", "delivery_key", "attempts", "next_attempt_at", "last_error", "created_at") SELECT "consumer", "event_id", "topic", "source", "payload", "emitted_at", "delivery_key", "attempts", "next_attempt_at", "last_error", "created_at" FROM `event_deliveries` ORDER BY rowid;--> statement-breakpoint
DROP TABLE `event_deliveries`;--> statement-breakpoint
ALTER TABLE `__new_event_deliveries` RENAME TO `event_deliveries`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE INDEX `event_deliveries_due_idx` ON `event_deliveries` (`consumer`,`delivery_key`,`next_attempt_at`);