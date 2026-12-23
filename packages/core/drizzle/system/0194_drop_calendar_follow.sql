-- The iPhone calendar is no longer followed: Following takes mail alone.
-- Its follow goes, on or off, since nothing lists or changes it any more, and
-- so does all Following kept of its changes, those not told yet included.
-- The calendar itself is in personal_data_* and stays.
UPDATE `settings` SET `value` = json_remove(`value`, '$.guardian.apple_calendar')
WHERE `key` = 'conciergeFollowSettings' AND json_valid(`value`)
	AND json_type(`value`, '$.guardian.apple_calendar') IS NOT NULL;
--> statement-breakpoint
DELETE FROM `concierge_follow_inbox` WHERE `event_id` GLOB 'apple_calendar:*';
--> statement-breakpoint
DELETE FROM `concierge_follow_items` WHERE `source` = 'apple_calendar';
