CREATE TABLE `connection_sync_states` (
	`connection_id` text PRIMARY KEY NOT NULL,
	`state` text NOT NULL,
	FOREIGN KEY (`connection_id`) REFERENCES `connections`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `event_subscriptions` (
	`id` text PRIMARY KEY NOT NULL,
	`service` text NOT NULL,
	`account` text NOT NULL,
	`event` text NOT NULL,
	`args` text NOT NULL
);
