-- Each row of the WhatsApp mirror names the account of Rome's it was synced from.
-- What is stored goes to the account connected now, else to the one the WhatsApp
-- channel was last, else to none ('').
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_wa_messages` (
	`account` text DEFAULT '' NOT NULL,
	`id` text NOT NULL,
	`chat_jid` text NOT NULL,
	`sender_jid` text,
	`from_me` integer DEFAULT false NOT NULL,
	`timestamp` integer NOT NULL,
	`type` text,
	`text` text,
	`has_media` integer DEFAULT false NOT NULL,
	`push_name` text,
	`reacts_to_id` text,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`chat_jid`, `id`, `account`)
);
--> statement-breakpoint
INSERT INTO `__new_wa_messages`("account", "id", "chat_jid", "sender_jid", "from_me", "timestamp", "type", "text", "has_media", "push_name", "reacts_to_id", "created_at") SELECT coalesce(
  (SELECT coalesce(g.account_id, json_extract(g.profile, '$.jid')) FROM connection_grants g JOIN connections c ON c.id = g.custody
    WHERE c.connection_kind = 'whatsapp' AND coalesce(g.account_id, json_extract(g.profile, '$.jid')) IS NOT NULL
    ORDER BY g.state = 'unauthorized' LIMIT 1),
  (SELECT platform_account_id FROM channels WHERE connection_kind = 'whatsapp' AND platform_account_id IS NOT NULL
    ORDER BY id = 'whatsapp' DESC, created_at DESC LIMIT 1),
  ''), "id", "chat_jid", "sender_jid", "from_me", "timestamp", "type", "text", "has_media", "push_name", "reacts_to_id", "created_at" FROM `wa_messages` ORDER BY rowid;--> statement-breakpoint
DROP TABLE `wa_messages`;--> statement-breakpoint
ALTER TABLE `__new_wa_messages` RENAME TO `wa_messages`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE INDEX `idx_wa_messages_chat_ts` ON `wa_messages` (`chat_jid`,`timestamp`);--> statement-breakpoint
CREATE INDEX `idx_wa_messages_account_ts` ON `wa_messages` (`account`,`timestamp`);--> statement-breakpoint
CREATE TABLE `__new_wa_chats` (
	`account` text DEFAULT '' NOT NULL,
	`jid` text NOT NULL,
	`name` text,
	`is_group` integer DEFAULT false NOT NULL,
	`last_message_at` integer,
	`unread_count` integer,
	`archived` integer DEFAULT false NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`account`, `jid`)
);
--> statement-breakpoint
INSERT INTO `__new_wa_chats`("account", "jid", "name", "is_group", "last_message_at", "unread_count", "archived", "updated_at") SELECT coalesce(
  (SELECT coalesce(g.account_id, json_extract(g.profile, '$.jid')) FROM connection_grants g JOIN connections c ON c.id = g.custody
    WHERE c.connection_kind = 'whatsapp' AND coalesce(g.account_id, json_extract(g.profile, '$.jid')) IS NOT NULL
    ORDER BY g.state = 'unauthorized' LIMIT 1),
  (SELECT platform_account_id FROM channels WHERE connection_kind = 'whatsapp' AND platform_account_id IS NOT NULL
    ORDER BY id = 'whatsapp' DESC, created_at DESC LIMIT 1),
  ''), "jid", "name", "is_group", "last_message_at", "unread_count", "archived", "updated_at" FROM `wa_chats`;--> statement-breakpoint
DROP TABLE `wa_chats`;--> statement-breakpoint
ALTER TABLE `__new_wa_chats` RENAME TO `wa_chats`;--> statement-breakpoint
CREATE TABLE `__new_wa_contacts` (
	`account` text DEFAULT '' NOT NULL,
	`jid` text NOT NULL,
	`phone_number` text,
	`name` text,
	`notify` text,
	`verified_name` text,
	`img_url` text,
	`first_synced_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`account`, `jid`)
);
--> statement-breakpoint
INSERT INTO `__new_wa_contacts`("account", "jid", "phone_number", "name", "notify", "verified_name", "img_url", "first_synced_at", "updated_at") SELECT coalesce(
  (SELECT coalesce(g.account_id, json_extract(g.profile, '$.jid')) FROM connection_grants g JOIN connections c ON c.id = g.custody
    WHERE c.connection_kind = 'whatsapp' AND coalesce(g.account_id, json_extract(g.profile, '$.jid')) IS NOT NULL
    ORDER BY g.state = 'unauthorized' LIMIT 1),
  (SELECT platform_account_id FROM channels WHERE connection_kind = 'whatsapp' AND platform_account_id IS NOT NULL
    ORDER BY id = 'whatsapp' DESC, created_at DESC LIMIT 1),
  ''), "jid", "phone_number", "name", "notify", "verified_name", "img_url", "first_synced_at", "updated_at" FROM `wa_contacts`;--> statement-breakpoint
DROP TABLE `wa_contacts`;--> statement-breakpoint
ALTER TABLE `__new_wa_contacts` RENAME TO `wa_contacts`;