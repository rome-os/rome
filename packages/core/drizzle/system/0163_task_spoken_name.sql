-- How a task is said aloud, as the Concierge wrote it when it started the
-- task. A voice conversation names the task's late result by it. Tasks made
-- before have none, and keep the template that names them by their title.
ALTER TABLE `task_chats` ADD `spoken_name` text;
