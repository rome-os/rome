DROP INDEX `idx_routine_runs_routine_id`;--> statement-breakpoint
CREATE INDEX `idx_routine_runs_latest` ON `routine_runs` (`routine_id`,`fired_at`,`id`,`status`);