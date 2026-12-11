-- A Rome that has no chat list layout shows Agent only. A Rome someone already
-- used keeps the list it had, Chat and Agent: it holds a dashboard chat, since
-- the main chat is made at the guardian's first sign-in. A fresh database, or a
-- warm-pool VM nobody signed in to, holds none and keeps the default.
--
-- A dashboard chat is a `channel` row of the `webchat` platform. A row from
-- before the Chats switch learns its `chat_platform` only at startup, after
-- this runs, so its `source_channel` counts too.
INSERT INTO `settings` (`key`, `value`, `updated_at`)
SELECT 'chatListLayout', '"chat_and_agent"', CAST(strftime('%s', 'now') AS integer)
WHERE EXISTS (
  SELECT 1 FROM `rome_sessions`
  WHERE `type` = 'channel'
    AND (`chat_platform` = 'webchat' OR `source_channel` = 'webchat')
)
ON CONFLICT(`key`) DO NOTHING;
