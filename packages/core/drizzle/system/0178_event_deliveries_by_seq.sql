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
  SELECT 'core:mail:' || o.`topic`, o.rowid, COALESCE(e.`ordering_key`, char(0) || e.`event_id`),
    o.`attempts`, o.`next_attempt_at`, o.`last_error`
  FROM `__old_event_deliveries` o JOIN `events` e ON e.`seq` = o.rowid
  WHERE o.`consumer` = 'core:mail' ORDER BY o.rowid;
--> statement-breakpoint
DROP TABLE `__old_event_deliveries`;
