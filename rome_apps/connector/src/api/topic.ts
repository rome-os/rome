export const PROVIDER_EVENT_PREFIX = "provider:event:";

export function buildTopic(provider: string, eventType: string): string {
  return `${PROVIDER_EVENT_PREFIX}${provider.toLowerCase()}.${eventType.toLowerCase()}`;
}

export const GOOGLE_PROVIDER = "google";
export const GMAIL_NEW_MESSAGE_TYPE = "gmail_new_message";
export const GMAIL_NEW_MESSAGE_EVENT = buildTopic(GOOGLE_PROVIDER, GMAIL_NEW_MESSAGE_TYPE);

export const MICROSOFT_PROVIDER = "microsoft";
export const OUTLOOK_NEW_MESSAGE_TYPE = "outlook_new_message";
export const OUTLOOK_NEW_MESSAGE_EVENT = buildTopic(MICROSOFT_PROVIDER, OUTLOOK_NEW_MESSAGE_TYPE);
