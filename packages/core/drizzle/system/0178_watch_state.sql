CREATE TABLE `watch_state` (
	`kind` text NOT NULL,
	`key` text NOT NULL,
	`value` text NOT NULL,
	PRIMARY KEY(`kind`, `key`)
);
--> statement-breakpoint
-- The old array used GitHub's spelling, with case-insensitive replacement.
-- Only copy watch fields. A malformed settings value must not prevent boot.
INSERT OR REPLACE INTO watch_state (kind, key, value)
SELECT 'github_app', lower(entry.value ->> 'repo'),
       json_object('repo', entry.value ->> 'repo',
                   'depositUrl', entry.value ->> 'depositUrl',
                   'depositSecret', entry.value ->> 'depositSecret')
FROM settings AS s, json_each(CASE WHEN json_valid(s.value) THEN s.value ELSE '[]' END) AS entry
WHERE s.key = 'githubAppWatches'
  AND entry.type = 'object'
  AND typeof(entry.key) = 'integer'
  AND json_type(entry.value, '$.repo') = 'text'
  AND json_type(entry.value, '$.depositUrl') = 'text'
  AND json_type(entry.value, '$.depositSecret') = 'text'
ORDER BY entry.key;
--> statement-breakpoint
-- Keep the protected legacy value for recovery if any entries could not move.
DELETE FROM settings
WHERE key = 'githubAppWatches'
  AND CASE WHEN json_valid(value) THEN
    json_type(value) = 'array' AND json_array_length(value) =
      (SELECT count(*) FROM watch_state WHERE kind = 'github_app')
  END;
