CREATE TABLE `turn_tiers` (
	`turn_id` text PRIMARY KEY NOT NULL,
	`session_id` text NOT NULL,
	`tier` text NOT NULL,
	`created_at` integer NOT NULL
);
