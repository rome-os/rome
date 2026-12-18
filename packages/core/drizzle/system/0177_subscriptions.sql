CREATE TABLE `__new_event_deliveries` (
	`subscription` text NOT NULL,
	`seq` integer NOT NULL,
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
    + row_number() OVER (ORDER BY created_at, event_id, consumer) AS seq
FROM event_deliveries;
--> statement-breakpoint
INSERT INTO events(seq, topic, event_id, publisher, ordering_key, data, published_at)
-- Legacy IDs include addresses. Keep those only in the payload until acknowledgment.
SELECT seq, topic, lower(hex(randomblob(16))), source, NULL, payload,
    coalesce(cast(round(unixepoch(emitted_at, 'subsec') * 1000) AS INTEGER), created_at)
FROM owed_mail;
--> statement-breakpoint
INSERT INTO __new_event_deliveries(subscription, seq, attempts, next_attempt_at, last_error)
SELECT consumer || ':' || topic, seq,
    attempts, next_attempt_at, last_error FROM owed_mail;
--> statement-breakpoint
-- A failed CHECK aborts the migration before either source table is dropped.
-- Drizzle rolls back the transaction, including the new events and their sequence.
CREATE TEMP TABLE delivery_copy_check (
    expected INTEGER NOT NULL,
    copied INTEGER NOT NULL,
    matched INTEGER NOT NULL,
    CONSTRAINT event_deliveries_copy_complete CHECK (expected = copied AND expected = matched)
);
--> statement-breakpoint
INSERT INTO delivery_copy_check (expected, copied, matched)
SELECT (SELECT count(*) FROM event_deliveries),
       (SELECT count(*) FROM __new_event_deliveries),
       count(*)
FROM owed_mail AS m
JOIN event_deliveries AS old ON old.consumer = m.consumer AND old.event_id = m.event_id
JOIN events AS e ON e.seq = m.seq
JOIN __new_event_deliveries AS d ON d.seq = m.seq AND d.subscription = old.consumer || ':' || old.topic
WHERE e.topic = old.topic AND e.publisher = old.source AND e.data = old.payload
  AND e.published_at = coalesce(cast(round(unixepoch(old.emitted_at, 'subsec') * 1000) AS INTEGER), old.created_at)
  AND d.attempts = old.attempts AND d.next_attempt_at = old.next_attempt_at
  AND d.last_error IS old.last_error;
--> statement-breakpoint
DROP TABLE delivery_copy_check;
--> statement-breakpoint
DROP TABLE owed_mail;
--> statement-breakpoint
DROP TABLE `event_deliveries`;--> statement-breakpoint
ALTER TABLE `__new_event_deliveries` RENAME TO `event_deliveries`;--> statement-breakpoint
CREATE INDEX `event_deliveries_due_idx` ON `event_deliveries` (`subscription`,`next_attempt_at`,`seq`);--> statement-breakpoint
CREATE INDEX `event_deliveries_seq_idx` ON `event_deliveries` (`seq`);