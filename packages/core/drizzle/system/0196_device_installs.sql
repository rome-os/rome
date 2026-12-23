CREATE TABLE `device_installs` (
	`device_id` text PRIMARY KEY NOT NULL,
	`install_id` text NOT NULL,
	`former` integer NOT NULL
);
--> statement-breakpoint
-- The id that reported last is the phone's.
INSERT INTO `device_installs` (`device_id`, `install_id`, `former`)
SELECT `device_id`, `origin_id`,
    row_number() OVER (PARTITION BY `origin_id` ORDER BY `seen` DESC, `device_id`) > 1
FROM (
    SELECT `device_id`, `origin_id`, max(`last_seen_at`) AS `seen`
    FROM `device_connections` WHERE `origin_id` IS NOT NULL GROUP BY `device_id`
);
--> statement-breakpoint
-- As the phone's next report would.
DELETE FROM `device_connections`
WHERE `device_id` IN (SELECT `device_id` FROM `device_installs` WHERE `former`);
