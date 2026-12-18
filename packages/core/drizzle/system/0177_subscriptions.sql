CREATE TABLE `__new_event_deliveries` (
	`subscription` text NOT NULL,
	`seq` integer NOT NULL,
	`is_head` integer NOT NULL,
	`ordering_key` text,
	`attempts` integer DEFAULT 0 NOT NULL,
	`next_attempt_at` integer NOT NULL,
	`last_error` text,
	PRIMARY KEY(`subscription`, `seq`),
	FOREIGN KEY (`seq`) REFERENCES `events`(`seq`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
-- Preserve the old queue order even when publishes shared a millisecond.
-- Deleted events may have used numbers above the greatest surviving seq.
CREATE TEMP TABLE owed_mail AS
SELECT *, coalesce((SELECT seq FROM sqlite_sequence WHERE name = 'events'), 0)
    + row_number() OVER (ORDER BY created_at, event_id, consumer) AS seq,
    nullif(json_extract(delivery_key, '$[1]'), '') AS mailbox
FROM event_deliveries;
--> statement-breakpoint
INSERT INTO events(seq, topic, event_id, publisher, ordering_key, data, published_at)
SELECT seq, topic, event_id, source, mailbox, payload,
    coalesce(cast(round(unixepoch(emitted_at, 'subsec') * 1000) AS INTEGER), created_at)
FROM owed_mail;
--> statement-breakpoint
INSERT INTO __new_event_deliveries(subscription, seq, ordering_key, is_head, attempts, next_attempt_at, last_error)
SELECT consumer || ':' || topic, seq, mailbox,
    mailbox IS NULL OR row_number() OVER (PARTITION BY consumer, topic, mailbox ORDER BY seq) = 1,
    attempts, next_attempt_at, last_error FROM owed_mail;
--> statement-breakpoint
-- SQLite lacks SHA-256. Keep the work list until runMigrations commits both updates.
CREATE TABLE __legacy_mail_keys AS
SELECT DISTINCT subscription, ordering_key FROM __new_event_deliveries
WHERE subscription GLOB 'core:mail:*' AND length(cast(ordering_key AS blob)) > 200;
--> statement-breakpoint
DROP TABLE owed_mail;
--> statement-breakpoint
DROP TABLE `event_deliveries`;--> statement-breakpoint
ALTER TABLE `__new_event_deliveries` RENAME TO `event_deliveries`;--> statement-breakpoint
CREATE INDEX `event_deliveries_heads_idx` ON `event_deliveries` (`subscription`,`is_head`,`next_attempt_at`,`seq`);--> statement-breakpoint
CREATE INDEX `event_deliveries_key_idx` ON `event_deliveries` (`subscription`,`ordering_key`,`seq`);--> statement-breakpoint
CREATE INDEX `event_deliveries_seq_idx` ON `event_deliveries` (`seq`);