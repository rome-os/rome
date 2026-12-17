-- Mail owed to the old "core:mail" consumer becomes one event each, numbered
-- after every seq given so far and in its old order. Old mail ids were
-- ["<topic>","<mailbox>","<messageId>"]; the Connector now publishes
-- ["<mailbox>","<messageId>"], and the mailbox is the ordering key.
CREATE TABLE `__mail_seq_base` AS SELECT MAX(
    COALESCE((SELECT `seq` FROM `sqlite_sequence` WHERE `name` = 'events'), 0),
    COALESCE((SELECT MAX(`seq`) FROM `events`), 0)) AS `base`;
--> statement-breakpoint
INSERT INTO `events` (`seq`, `topic`, `event_id`, `publisher`, `ordering_key`, `data`, `published_at`)
  SELECT (SELECT `base` FROM `__mail_seq_base`) + rowid, `topic`,
    CASE WHEN json_valid(`event_id`) AND json_array_length(`event_id`) = 3
      THEN json_array(json_extract(`event_id`, '$[1]'), json_extract(`event_id`, '$[2]'))
      ELSE `event_id` END,
    `source`,
    CASE WHEN json_valid(`delivery_key`) AND json_type(`delivery_key`, '$[1]') = 'text'
        AND json_extract(`delivery_key`, '$[1]') <> ''
      THEN json_extract(`delivery_key`, '$[1]') END,
    `payload`, `created_at`
  FROM `event_deliveries` WHERE `consumer` = 'core:mail' ORDER BY rowid;
--> statement-breakpoint
-- Kept until what it owes has moved, then dropped.
ALTER TABLE `event_deliveries` RENAME TO `__old_event_deliveries`;
--> statement-breakpoint
CREATE TABLE `event_deliveries` (
	`subscription` text NOT NULL,
	`seq` integer NOT NULL,
	`delivery_key` text NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL,
	`next_attempt_at` integer NOT NULL,
	`last_error` text,
	PRIMARY KEY(`subscription`, `seq`)
);
--> statement-breakpoint
CREATE INDEX `event_deliveries_key_idx` ON `event_deliveries` (`subscription`,`delivery_key`,`seq`);--> statement-breakpoint
CREATE INDEX `event_deliveries_seq_idx` ON `event_deliveries` (`seq`);--> statement-breakpoint
-- Each moved mail is owed to the subscription of its topic, in its old order.
INSERT INTO `event_deliveries` (`subscription`, `seq`, `delivery_key`, `attempts`, `next_attempt_at`, `last_error`)
  SELECT 'core:mail:' || o.`topic`, e.`seq`, COALESCE(e.`ordering_key`, char(0) || e.`seq`),
    o.`attempts`, o.`next_attempt_at`, o.`last_error`
  FROM `__old_event_deliveries` o
  JOIN `events` e ON e.`seq` = (SELECT `base` FROM `__mail_seq_base`) + o.rowid
  WHERE o.`consumer` = 'core:mail' ORDER BY o.rowid;
--> statement-breakpoint
DROP TABLE `__old_event_deliveries`;
--> statement-breakpoint
DROP TABLE `__mail_seq_base`;