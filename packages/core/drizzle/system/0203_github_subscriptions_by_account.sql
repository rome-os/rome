-- The id of a subscription to GitHub names its account, so that two accounts can each have
-- one on the same repository. Those made before belong to the account they were made with.
UPDATE `event_subscriptions` SET `id` = 'github_subscribe:' || lower(`account`) || substr(`id`, length('github_subscribe:'))
WHERE `service` = 'github' AND (`id` GLOB 'github_subscribe:repo:*' OR `id` GLOB 'github_subscribe:org:*');
--> statement-breakpoint
UPDATE `event_subscriptions` SET `id` = 'wait:' || lower(`account`) || substr(`id`, length('wait:'))
WHERE `service` = 'github' AND (`id` GLOB 'wait:repo:*' OR `id` GLOB 'wait:org:*');
