ALTER TABLE `concierge_follow_inbox` ADD `decision` text;
--> statement-breakpoint
-- Triaged before the decision was kept: with no stored item, it was ignored.
UPDATE `concierge_follow_inbox` SET `decision` = 'ignore'
WHERE `triaged_at` IS NOT NULL AND NOT EXISTS (
	SELECT 1 FROM `concierge_follow_items` AS i
	WHERE i.`owner_key` = `concierge_follow_inbox`.`owner_key` AND i.`event_id` = `concierge_follow_inbox`.`event_id`
);
--> statement-breakpoint
-- Mail that arrived before the inbox was kept has no row there. Without one, the
-- first brief after the upgrade, which reads one day, would tell what triage had
-- ignored. Mail whose event is still owed is left out, and so are the last ten
-- minutes: triage has not seen the first, and may not have reached the others.
INSERT OR IGNORE INTO `concierge_follow_inbox` (`owner_key`, `event_id`, `received_at`, `triaged_at`, `decision`)
SELECT o.`owner_key`, m.`event_id`, m.`collected_at`, m.`collected_at`, 'ignore'
FROM (
	SELECT `source` || ':' || lower(`account`) || ':' || `message_id` AS `event_id`, `message_id`, `collected_at`
	FROM `source_records`
	WHERE `occurred_at` > (SELECT max(`occurred_at`) FROM `source_records`) - 2 * 86400000
		AND `collected_at` < (SELECT max(`collected_at`) FROM `source_records`) - 600000
) AS m
CROSS JOIN (SELECT 'guardian' AS `owner_key` UNION SELECT `owner_key` FROM `concierge_follow_items`) AS o
WHERE NOT EXISTS (
	SELECT 1 FROM `concierge_follow_items` AS i
	WHERE i.`owner_key` = o.`owner_key` AND i.`event_id` = m.`event_id`
) AND NOT EXISTS (
	SELECT 1 FROM `event_deliveries` AS d JOIN `events` AS e ON e.`seq` = d.`seq`
	WHERE e.`event_id` LIKE '%:' || m.`message_id`
);
