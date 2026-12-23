PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_device_connections` (
	`device_id` text NOT NULL,
	`capability` text NOT NULL,
	`device_name` text,
	`platform` text,
	`title` text NOT NULL,
	`prefix` text NOT NULL,
	`personal` integer,
	`operations` text NOT NULL,
	`permission` text NOT NULL,
	`live` integer NOT NULL,
	`feeds` text,
	`summary` text,
	`labels` text,
	`icon` text,
	`origin_id` text,
	`last_seen_at` integer NOT NULL,
	PRIMARY KEY(`device_id`, `capability`)
);
--> statement-breakpoint
-- A stored 0 may stand for a device that did not say, so it becomes null. A phone's
-- next report says it again.
INSERT INTO `__new_device_connections`("device_id", "capability", "device_name", "platform", "title", "prefix", "personal", "operations", "permission", "live", "feeds", "summary", "labels", "icon", "origin_id", "last_seen_at") SELECT "device_id", "capability", "device_name", "platform", "title", "prefix", nullif("personal", 0), "operations", "permission", "live", "feeds", "summary", "labels", "icon", "origin_id", "last_seen_at" FROM `device_connections`;--> statement-breakpoint
DROP TABLE `device_connections`;--> statement-breakpoint
ALTER TABLE `__new_device_connections` RENAME TO `device_connections`;--> statement-breakpoint
PRAGMA foreign_keys=ON;