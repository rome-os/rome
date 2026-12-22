CREATE TABLE `closed_channels` (
	`connection_id` text PRIMARY KEY NOT NULL,
	FOREIGN KEY (`connection_id`) REFERENCES `connections`(`id`) ON UPDATE no action ON DELETE cascade
);
