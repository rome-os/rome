CREATE TABLE `rome_system_prompts` (
	`hash` text PRIMARY KEY NOT NULL,
	`content` text NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
ALTER TABLE `rome_agent_trace_blocks` ADD `system_prompt_ref` text;--> statement-breakpoint
CREATE INDEX `idx_rome_agent_trace_blocks_system_prompt_ref` ON `rome_agent_trace_blocks` (`system_prompt_ref`) WHERE "rome_agent_trace_blocks"."system_prompt_ref" IS NOT NULL;