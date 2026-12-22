CREATE TABLE `dream__mail_reads` (
	`run_id` text NOT NULL,
	`mailbox` text NOT NULL,
	`since` integer NOT NULL,
	`until` integer,
	`learned_at` integer,
	PRIMARY KEY(`run_id`, `mailbox`)
);
