import { composioWait } from "../../shared/composio.js";
import type { ComposioTriggerSpec } from "../../types.js";

export const CALENDAR_STARTING_SOON: ComposioTriggerSpec = {
  toolkit: "googlecalendar",
  slug: "GOOGLECALENDAR_EVENT_STARTING_SOON_TRIGGER",
  // Composio fixes the lead time per trigger, and one calendar account is
  // connected at a time, so waits fire ten minutes ahead.
  config: { calendarId: "primary", minutesBeforeStart: 10, includeAllDay: false },
};
/** Created, updated and deleted events with their attendees, which the narrower triggers lack. */
export const CALENDAR_EVENT_SYNC: ComposioTriggerSpec = {
  toolkit: "googlecalendar",
  slug: "GOOGLECALENDAR_GOOGLE_CALENDAR_EVENT_SYNC_TRIGGER",
  config: { calendarId: "primary", showDeleted: true },
};
export const CALENDAR_RSVP: ComposioTriggerSpec = {
  toolkit: "googlecalendar",
  slug: "GOOGLECALENDAR_ATTENDEE_RESPONSE_CHANGED_TRIGGER",
  config: { calendarId: "primary" },
};

export const calendarAdapter = composioWait(
  { toolkit: "googlecalendar", label: "Google Calendar" },
  [CALENDAR_STARTING_SOON, CALENDAR_EVENT_SYNC, CALENDAR_RSVP],
);
