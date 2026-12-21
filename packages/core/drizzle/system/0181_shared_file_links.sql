ALTER TABLE `chat_outputs` ADD `source_real_path` text;--> statement-breakpoint
ALTER TABLE `shared_chats` ADD `kind` text DEFAULT 'chat' NOT NULL;--> statement-breakpoint
ALTER TABLE `shared_chats` ADD `mode` text DEFAULT 'snapshot' NOT NULL;--> statement-breakpoint
ALTER TABLE `shared_chats` ADD `source_key` text;--> statement-breakpoint
CREATE UNIQUE INDEX `idx_shared_chats_live_source` ON `shared_chats` (`source_key`) WHERE "shared_chats"."revoked_at" IS NULL;