-- Follows no longer have routines: a mailbox's mail comes from the mail
-- collector, and no other service can be followed. A `concierge-follow:`
-- routine's action is gone too, so it could only fail.
-- GLOB matches case, as the code that reserved the prefix did. LIKE does not.
-- routine_runs.routine_id does not cascade, so the run history goes first.
DELETE FROM `routine_runs`
WHERE `routine_id` IN (SELECT `id` FROM `routines` WHERE `key` GLOB 'concierge-follow:*');
--> statement-breakpoint
DELETE FROM `routines` WHERE `key` GLOB 'concierge-follow:*';
