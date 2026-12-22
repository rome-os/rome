-- Models retired from the directory: every chat on one, whoever chose it,
-- moves to the newest model of its line, as does the default preference.
-- docs/adrs/fixed-model-identities.md#retiring-a-model
UPDATE `rome_sessions` SET `large_model_selection` = CASE `large_model_selection`
  WHEN 'anthropic/claude-opus-5[1m]' THEN 'anthropic/claude-opus-5-6[1m]'
  WHEN 'anthropic/claude-opus-4-8[1m]' THEN 'anthropic/claude-opus-5-6[1m]'
  WHEN 'anthropic/claude-opus-4-6[1m]' THEN 'anthropic/claude-opus-5-6[1m]'
  WHEN 'openai/gpt-6-astra' THEN 'openai/gpt-6.3-astra'
  WHEN 'openai/gpt-6-sol' THEN 'openai/gpt-6.2-sol'
  WHEN 'openai/gpt-5.6-sol' THEN 'openai/gpt-6.2-sol'
  WHEN 'openai/gpt-5.6-luna' THEN 'openai/gpt-6-luna'
  ELSE `large_model_selection` END
WHERE `large_model_selection` IN ('anthropic/claude-opus-5[1m]', 'anthropic/claude-opus-4-8[1m]', 'anthropic/claude-opus-4-6[1m]', 'openai/gpt-6-astra', 'openai/gpt-6-sol', 'openai/gpt-5.6-sol', 'openai/gpt-5.6-luna');
--> statement-breakpoint
UPDATE `settings` SET `value` = json_quote(CASE json_extract(`value`, '$')
  WHEN 'anthropic/claude-opus-5[1m]' THEN 'anthropic/claude-opus-5-6[1m]'
  WHEN 'anthropic/claude-opus-4-8[1m]' THEN 'anthropic/claude-opus-5-6[1m]'
  WHEN 'anthropic/claude-opus-4-6[1m]' THEN 'anthropic/claude-opus-5-6[1m]'
  WHEN 'openai/gpt-6-astra' THEN 'openai/gpt-6.3-astra'
  WHEN 'openai/gpt-6-sol' THEN 'openai/gpt-6.2-sol'
  WHEN 'openai/gpt-5.6-sol' THEN 'openai/gpt-6.2-sol'
  WHEN 'openai/gpt-5.6-luna' THEN 'openai/gpt-6-luna'
  ELSE json_extract(`value`, '$') END)
WHERE `key` = 'webchatLargeModel' AND json_valid(`value`) AND json_type(`value`) = 'text'
  AND json_extract(`value`, '$') IN ('anthropic/claude-opus-5[1m]', 'anthropic/claude-opus-4-8[1m]', 'anthropic/claude-opus-4-6[1m]', 'openai/gpt-6-astra', 'openai/gpt-6-sol', 'openai/gpt-5.6-sol', 'openai/gpt-5.6-luna');
