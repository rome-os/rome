// Provider events that nothing delivers any more. A routine or a `defer` on one
// would wait forever, so each is refused when it is made or resumed, and one
// from before is ended at boot (routines/retired-event-routines.ts).

const RETIRED: readonly { prefix: string; service: string }[] = [
  // Came through Composio. Why Rome's own Notion connection receives none:
  // https://github.com/rome-os/rome/issues/4005#issuecomment-7964745484
  { prefix: "provider:event:notion.", service: "Notion" },
];

/** The service whose retired event `eventName` is, or null for any other event. */
export function retiredEventService(eventName: string): string | null {
  return RETIRED.find(({ prefix }) => eventName.trim().startsWith(prefix))?.service ?? null;
}

/** Why nothing may wait for a service's retired events, and what works instead. */
export const retiredEventError = (service: string): string =>
  `Rome no longer receives ${service} events, so this would never fire. Read ${service} on a schedule instead.`;
