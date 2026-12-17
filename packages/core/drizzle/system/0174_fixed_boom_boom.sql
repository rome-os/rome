CREATE TABLE `event_deliveries` (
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
	PRIMARY KEY(`consumer`, `event_id`)
);
--> statement-breakpoint
CREATE INDEX `event_deliveries_due_idx` ON `event_deliveries` (`consumer`,`delivery_key`,`next_attempt_at`);--> statement-breakpoint
-- Mail is collected by core's `core:mail` consumer (events/deliveries.ts), not
-- by a `source-collector:` routine. The event types those routines listened on
-- are kept first, so mail published after the upgrade, before the sources are
-- read again, is still collected (MAIL_TOPICS_SETTING_KEY).
INSERT OR IGNORE INTO `settings` (`key`, `value`, `updated_at`)
SELECT 'mailCollectionTopics', json_group_array(`event_name`), CAST(strftime('%s', 'now') AS INTEGER)
FROM (
  SELECT DISTINCT json_extract(`trigger`, '$.eventName') AS `event_name`
  FROM `routines`
  WHERE `key` LIKE 'source-collector:%' AND json_extract(`trigger`, '$.eventName') IS NOT NULL
)
WHERE true
HAVING count(*) > 0;
--> statement-breakpoint
-- routine_runs.routine_id does not cascade, so the run history goes first.
DELETE FROM `routine_runs`
WHERE `routine_id` IN (SELECT `id` FROM `routines` WHERE `key` LIKE 'source-collector:%');
--> statement-breakpoint
DELETE FROM `routines` WHERE `key` LIKE 'source-collector:%';
