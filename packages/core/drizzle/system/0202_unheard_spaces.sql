CREATE TABLE `unheard_spaces` (
	`platform` text NOT NULL,
	`account_id` text NOT NULL,
	`space_id` text NOT NULL,
	`name` text,
	`since` integer NOT NULL,
	PRIMARY KEY(`platform`, `account_id`, `space_id`)
);
