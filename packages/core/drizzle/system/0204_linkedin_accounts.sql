-- Each row of the LinkedIn mirror names the account of Rome's it was synced from.
-- What is stored goes to the account connected now, else to the one the LinkedIn
-- channel was last, else to none ('').
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_linkedin_messages` (
	`account` text DEFAULT '' NOT NULL,
	`message_id` text NOT NULL,
	`thread_id` text NOT NULL,
	`sent_at` integer,
	`sender_name` text,
	`sender_profile_url` text,
	`sender_headline` text,
	`sender_type` text,
	`sender_is_self` integer DEFAULT false NOT NULL,
	`text` text,
	`subject` text,
	`reaction_count` integer,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`thread_id`, `message_id`, `account`)
);
--> statement-breakpoint
INSERT INTO `__new_linkedin_messages`("account", "message_id", "thread_id", "sent_at", "sender_name", "sender_profile_url", "sender_headline", "sender_type", "sender_is_self", "text", "subject", "reaction_count", "created_at") SELECT coalesce(
  (SELECT coalesce(g.account_id, json_extract(g.profile, '$.plainId')) FROM connection_grants g JOIN connections c ON c.id = g.custody
    WHERE c.connection_kind = 'linkedin' AND coalesce(g.account_id, json_extract(g.profile, '$.plainId')) IS NOT NULL
    ORDER BY g.state = 'unauthorized' LIMIT 1),
  (SELECT platform_account_id FROM channels WHERE connection_kind = 'linkedin' AND platform_account_id IS NOT NULL
    ORDER BY id = 'linkedin' DESC, created_at DESC LIMIT 1),
  ''), "message_id", "thread_id", "sent_at", "sender_name", "sender_profile_url", "sender_headline", "sender_type", "sender_is_self", "text", "subject", "reaction_count", "created_at" FROM `linkedin_messages` ORDER BY rowid;--> statement-breakpoint
DROP TABLE `linkedin_messages`;--> statement-breakpoint
ALTER TABLE `__new_linkedin_messages` RENAME TO `linkedin_messages`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE INDEX `idx_linkedin_messages_thread_sent` ON `linkedin_messages` (`thread_id`,`sent_at`);--> statement-breakpoint
CREATE TABLE `__new_linkedin_thread_participants` (
	`account` text DEFAULT '' NOT NULL,
	`thread_id` text NOT NULL,
	`participant_id` text NOT NULL,
	`first_synced_at` integer NOT NULL,
	PRIMARY KEY(`thread_id`, `participant_id`, `account`)
);
--> statement-breakpoint
INSERT INTO `__new_linkedin_thread_participants`("account", "thread_id", "participant_id", "first_synced_at") SELECT coalesce(
  (SELECT coalesce(g.account_id, json_extract(g.profile, '$.plainId')) FROM connection_grants g JOIN connections c ON c.id = g.custody
    WHERE c.connection_kind = 'linkedin' AND coalesce(g.account_id, json_extract(g.profile, '$.plainId')) IS NOT NULL
    ORDER BY g.state = 'unauthorized' LIMIT 1),
  (SELECT platform_account_id FROM channels WHERE connection_kind = 'linkedin' AND platform_account_id IS NOT NULL
    ORDER BY id = 'linkedin' DESC, created_at DESC LIMIT 1),
  ''), "thread_id", "participant_id", "first_synced_at" FROM `linkedin_thread_participants`;--> statement-breakpoint
DROP TABLE `linkedin_thread_participants`;--> statement-breakpoint
ALTER TABLE `__new_linkedin_thread_participants` RENAME TO `linkedin_thread_participants`;--> statement-breakpoint
CREATE INDEX `idx_linkedin_thread_participants_participant` ON `linkedin_thread_participants` (`participant_id`);--> statement-breakpoint
CREATE TABLE `__new_linkedin_participants` (
	`account` text DEFAULT '' NOT NULL,
	`participant_id` text NOT NULL,
	`name` text,
	`headline` text,
	`profile_url` text,
	`type` text,
	`is_self` integer DEFAULT false NOT NULL,
	`last_successful_sync_at` integer,
	`profile_sync_failure_count` integer DEFAULT 0 NOT NULL,
	`profile_sync_retry_at` integer,
	`first_synced_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`participant_id`, `account`)
);
--> statement-breakpoint
INSERT INTO `__new_linkedin_participants`("account", "participant_id", "name", "headline", "profile_url", "type", "is_self", "last_successful_sync_at", "profile_sync_failure_count", "profile_sync_retry_at", "first_synced_at", "updated_at") SELECT coalesce(
  (SELECT coalesce(g.account_id, json_extract(g.profile, '$.plainId')) FROM connection_grants g JOIN connections c ON c.id = g.custody
    WHERE c.connection_kind = 'linkedin' AND coalesce(g.account_id, json_extract(g.profile, '$.plainId')) IS NOT NULL
    ORDER BY g.state = 'unauthorized' LIMIT 1),
  (SELECT platform_account_id FROM channels WHERE connection_kind = 'linkedin' AND platform_account_id IS NOT NULL
    ORDER BY id = 'linkedin' DESC, created_at DESC LIMIT 1),
  ''), "participant_id", "name", "headline", "profile_url", "type", "is_self", "last_successful_sync_at", "profile_sync_failure_count", "profile_sync_retry_at", "first_synced_at", "updated_at" FROM `linkedin_participants`;--> statement-breakpoint
DROP TABLE `linkedin_participants`;--> statement-breakpoint
ALTER TABLE `__new_linkedin_participants` RENAME TO `linkedin_participants`;--> statement-breakpoint
CREATE TABLE `__new_linkedin_threads` (
	`account` text DEFAULT '' NOT NULL,
	`thread_id` text NOT NULL,
	`thread_url` text NOT NULL,
	`person_name` text,
	`conversation_name` text,
	`is_group` integer,
	`last_message_preview` text,
	`last_message_at` integer,
	`unread` integer DEFAULT false NOT NULL,
	`counterparty_type` text,
	`category` text,
	`last_synced_at` integer,
	`participants_last_read_at` integer,
	`first_synced_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`thread_id`, `account`)
);
--> statement-breakpoint
INSERT INTO `__new_linkedin_threads`("account", "thread_id", "thread_url", "person_name", "conversation_name", "is_group", "last_message_preview", "last_message_at", "unread", "counterparty_type", "category", "last_synced_at", "participants_last_read_at", "first_synced_at", "updated_at") SELECT coalesce(
  (SELECT coalesce(g.account_id, json_extract(g.profile, '$.plainId')) FROM connection_grants g JOIN connections c ON c.id = g.custody
    WHERE c.connection_kind = 'linkedin' AND coalesce(g.account_id, json_extract(g.profile, '$.plainId')) IS NOT NULL
    ORDER BY g.state = 'unauthorized' LIMIT 1),
  (SELECT platform_account_id FROM channels WHERE connection_kind = 'linkedin' AND platform_account_id IS NOT NULL
    ORDER BY id = 'linkedin' DESC, created_at DESC LIMIT 1),
  ''), "thread_id", "thread_url", "person_name", "conversation_name", "is_group", "last_message_preview", "last_message_at", "unread", "counterparty_type", "category", "last_synced_at", "participants_last_read_at", "first_synced_at", "updated_at" FROM `linkedin_threads`;--> statement-breakpoint
DROP TABLE `linkedin_threads`;--> statement-breakpoint
ALTER TABLE `__new_linkedin_threads` RENAME TO `linkedin_threads`;