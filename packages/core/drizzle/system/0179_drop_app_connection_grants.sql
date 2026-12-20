-- Nothing waits for an approval any more: a call that did ends as failed.
UPDATE `app_connection_invocations` SET `status` = 'failed', `error_code` = 'capability_unavailable', `input` = NULL WHERE `status` IN ('pending_approval', 'rejected');--> statement-breakpoint
DROP TABLE `app_connection_access`;--> statement-breakpoint
DROP TABLE `app_connection_audit`;--> statement-breakpoint
ALTER TABLE `app_connection_invocations` DROP COLUMN `access_revision`;