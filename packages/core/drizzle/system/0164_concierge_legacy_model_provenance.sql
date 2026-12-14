-- Before 0143 a chat kept no record of who chose its model, and Rome put each
-- Concierge chat on its provider's old default: Sonnet, Luna or Terra. Such a
-- chat reads as its owner's pick, so it says "You picked Sonnet 5.5" and never
-- follows the default. Those are Rome's choices: the chat's next turn moves it
-- to the default provider's strong model. A model its owner picked since is
-- recorded as theirs, and any other model with no record stays as it is.
UPDATE `rome_sessions` SET `large_model_selection_by` = 'auto'
WHERE `large_model_selection_by` IS NULL
  AND `large_model_selection` IN ('anthropic/claude-sonnet-5-5', 'openai/gpt-6-luna', 'openai/gpt-5.6-terra')
  AND (`id` = 'concierge' OR `agent_name` IN ('core:concierge', 'concierge'));
