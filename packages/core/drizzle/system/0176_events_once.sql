CREATE TABLE `events` (
	`seq` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`topic` text NOT NULL,
	`event_id` text NOT NULL,
	`publisher` text NOT NULL,
	`ordering_key` text,
	`data` text,
	`published_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `events_repeat_idx` ON `events` (`topic`,`event_id`,`seq`);--> statement-breakpoint
CREATE INDEX `events_published_idx` ON `events` (`published_at`);--> statement-breakpoint
-- Mail owed to the old "core:mail" consumer becomes one event each, under its
-- old row's rowid, so 0178 can owe it again. Old mail ids were
-- ["<topic>","<mailbox>","<messageId>"]; the Connector now publishes
-- ["<mailbox>","<messageId>"], and the mailbox is the ordering key.
INSERT INTO `events` (`seq`, `topic`, `event_id`, `publisher`, `ordering_key`, `data`, `published_at`)
  SELECT rowid, `topic`,
    CASE WHEN json_valid(`event_id`) AND json_array_length(`event_id`) = 3
      THEN json_array(json_extract(`event_id`, '$[1]'), json_extract(`event_id`, '$[2]'))
      ELSE `event_id` END,
    `source`,
    CASE WHEN json_valid(`delivery_key`) AND json_type(`delivery_key`, '$[1]') = 'text'
        AND json_extract(`delivery_key`, '$[1]') <> ''
      THEN json_extract(`delivery_key`, '$[1]') END,
    `payload`, `created_at`
  FROM `event_deliveries` WHERE `consumer` = 'core:mail' ORDER BY rowid;
