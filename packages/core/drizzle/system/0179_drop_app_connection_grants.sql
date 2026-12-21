-- Nothing waits for an approval any more: a call that did ends as failed.
-- A pending call ends now, so its retention window starts now; otherwise cleanup
-- could drop the row at once and a retry with its requestId would run the write.
UPDATE `app_connection_invocations` SET `status` = 'failed', `error_code` = 'capability_unavailable', `input` = NULL, `updated_at` = CASE WHEN `status` = 'pending_approval' THEN CAST(strftime('%s', 'now') AS integer) ELSE `updated_at` END WHERE `status` IN ('pending_approval', 'rejected');--> statement-breakpoint
DROP TABLE `app_connection_access`;--> statement-breakpoint
DROP TABLE `app_connection_audit`;--> statement-breakpoint
ALTER TABLE `app_connection_invocations` DROP COLUMN `access_revision`;