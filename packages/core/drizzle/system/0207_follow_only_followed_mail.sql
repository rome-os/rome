-- Rome asked for the new mail of every connected mailbox, under these ids. Now the Concierge
-- and routines listen for the mail they want, and Rome asks for no other.
DELETE FROM `event_subscriptions` WHERE `id` LIKE 'core:new-mail:%';
