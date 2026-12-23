-- Outlook's new mail is published on `provider:event:outlook.new_message`. What waits for it
-- under its old name moves along: routines and event waits, and the mail that the
-- collector still has to take, whose subscription is named after its topic.
UPDATE `routines` SET `trigger` = json_set(`trigger`, '$.eventName', 'provider:event:outlook.new_message')
WHERE json_extract(`trigger`, '$.type') = 'event-bus'
  AND trim(json_extract(`trigger`, '$.eventName')) = 'provider:event:microsoft.outlook_new_message';
--> statement-breakpoint
UPDATE `routines` SET `args` = json_set(`args`, '$.waitingFor', 'provider:event:outlook.new_message')
WHERE json_extract(`args`, '$.waitingFor') = 'provider:event:microsoft.outlook_new_message';
--> statement-breakpoint
UPDATE `events` SET `topic` = 'provider:event:outlook.new_message' WHERE `topic` = 'provider:event:microsoft.outlook_new_message';
--> statement-breakpoint
UPDATE `event_deliveries` SET `subscription` = 'core:mail:provider:event:outlook.new_message' WHERE `subscription` = 'core:mail:provider:event:microsoft.outlook_new_message';
