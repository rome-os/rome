// Fixture data: the names core's descriptors give each kind of connection, so
// fixtures carry the `kindLabel` a real core sends. The mock server and the dev
// connection gallery read it too, so a kind renamed in core is renamed here.

/** Each kind's name, as core's descriptor `label` gives it. */
export const KIND_LABELS: Record<string, string> = {
  telegram: "Telegram bot",
  telegram_user: "Telegram account",
  line: "LINE",
  whatsapp: "WhatsApp",
  linkedin: "LinkedIn",
  discord: "Discord (legacy)",
  discord_app: "Discord",
  email: "Rome Email",
  feishu: "Feishu",
  github: "GitHub",
  github_app: "GitHub (by repository)",
  google: "Gmail",
  microsoft: "Outlook",
  notion: "Notion",
  slack: "Slack",
  slack_app: "Slack",
  shopify: "Shopify",
};
