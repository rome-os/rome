-- Before 0182 a system turn in a chat on a connection, such as a task's
-- report, a reminder or a wake-up, said its prompt in that chat, as the
-- guardian. It was never said on the platform, and the dashboard drew it as
-- the guardian's own message. The legacy chats backfill copied older ones
-- with no sender, keyed `rome:` and the legacy row's id. Those lines go: their
-- turns keep the prompt in the trace. Their turn links and a task's pointer to them go with them, by
-- the foreign keys.
UPDATE `chat_messages` SET `reply_to_message_id` = NULL
WHERE `reply_to_message_id` IN (
  SELECT m.`id` FROM `chat_messages` m JOIN `chats` c ON c.`id` = m.`chat_id`
  WHERE c.`platform` != 'webchat' AND m.`sender_agent` IS NULL
    AND ((m.`sender_account_id` = 'guardian' AND m.`key` LIKE 'transcript-message:%:user')
      OR (m.`sender_account_id` IS NULL AND m.`key` LIKE 'rome:transcript-message:%:user'))
);
--> statement-breakpoint
UPDATE `chat_messages` SET `root_message_id` = NULL
WHERE `root_message_id` IN (
  SELECT m.`id` FROM `chat_messages` m JOIN `chats` c ON c.`id` = m.`chat_id`
  WHERE c.`platform` != 'webchat' AND m.`sender_agent` IS NULL
    AND ((m.`sender_account_id` = 'guardian' AND m.`key` LIKE 'transcript-message:%:user')
      OR (m.`sender_account_id` IS NULL AND m.`key` LIKE 'rome:transcript-message:%:user'))
);
--> statement-breakpoint
DELETE FROM `chat_messages`
WHERE `id` IN (
  SELECT m.`id` FROM `chat_messages` m JOIN `chats` c ON c.`id` = m.`chat_id`
  WHERE c.`platform` != 'webchat' AND m.`sender_agent` IS NULL
    AND ((m.`sender_account_id` = 'guardian' AND m.`key` LIKE 'transcript-message:%:user')
      OR (m.`sender_account_id` IS NULL AND m.`key` LIKE 'rome:transcript-message:%:user'))
);
