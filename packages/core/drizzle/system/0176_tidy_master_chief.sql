PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_event_deliveries` (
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
	PRIMARY KEY(`topic`, `event_id`, `consumer`)
);
--> statement-breakpoint
INSERT INTO `__new_event_deliveries`("consumer", "event_id", "topic", "source", "payload", "emitted_at", "delivery_key", "attempts", "next_attempt_at", "last_error", "created_at") SELECT "consumer", "event_id", "topic", "source", "payload", "emitted_at", "delivery_key", "attempts", "next_attempt_at", "last_error", "created_at" FROM `event_deliveries` ORDER BY rowid;--> statement-breakpoint
DROP TABLE `event_deliveries`;--> statement-breakpoint
ALTER TABLE `__new_event_deliveries` RENAME TO `event_deliveries`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE INDEX `event_deliveries_due_idx` ON `event_deliveries` (`consumer`,`delivery_key`,`next_attempt_at`);--> statement-breakpoint
-- Mail owed to the one "core:mail" consumer moves to one subscription per mail topic.
UPDATE `event_deliveries` SET `consumer` = 'core:mail:' || `topic` WHERE `consumer` = 'core:mail';
--> statement-breakpoint
-- Old mail keys were ["<topic>","<mailbox>"]; a new mail's key is its mailbox, so both queue together.
UPDATE `event_deliveries` SET `delivery_key` = json_extract(`delivery_key`, '$[1]')
  WHERE `consumer` LIKE 'core:mail:%' AND json_valid(`delivery_key`)
    AND json_type(`delivery_key`, '$[1]') = 'text' AND json_extract(`delivery_key`, '$[1]') <> '';
--> statement-breakpoint
-- Old mail ids were ["<topic>","<mailbox>","<messageId>"]; the Connector now publishes ["<mailbox>","<messageId>"].
UPDATE `event_deliveries` SET `event_id` = json_array(json_extract(`event_id`, '$[1]'), json_extract(`event_id`, '$[2]'))
  WHERE `consumer` LIKE 'core:mail:%' AND json_valid(`event_id`) AND json_array_length(`event_id`) = 3;
--> statement-breakpoint
-- Each owed event gets its publish record (consumer "", naming who is owed it), so the
-- Connector publishing it again is a repeat. Its time is now, so it is kept a full eight days from the upgrade.
INSERT OR IGNORE INTO `event_deliveries`
  (`consumer`, `event_id`, `topic`, `source`, `payload`, `emitted_at`, `delivery_key`, `attempts`, `next_attempt_at`, `created_at`)
  SELECT '', `event_id`, `topic`, MIN(`source`), json_object('subscriptions', json_group_array(`consumer`)), MIN(`emitted_at`), '', 0,
    CAST(unixepoch('subsec') * 1000 AS INTEGER), CAST(unixepoch('subsec') * 1000 AS INTEGER)
  FROM `event_deliveries` WHERE `consumer` <> '' GROUP BY `topic`, `event_id`;
