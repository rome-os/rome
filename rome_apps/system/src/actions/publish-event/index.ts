import { createAppLogger, defineAction, z } from "@rome-os/app-runtime";
import type {
  Action,
  ActionConfig,
  AppActionRuntimeDeps,
  EventPublisher,
} from "@rome-os/app-runtime";

const log = createAppLogger("publish-event");

export interface PublishEventDeps {
  /** The event publisher: the real `EventService` in the main process, an
   * `EventBusProxy` (RPC to main) in a worker. Injected per process so this
   * action never branches on where it runs. */
  eventBus: EventPublisher;
}

const data = z.record(z.string(), z.unknown()).optional();

export const publishEventInputSchema = z
  .object({
    topic: z.string().min(1).optional().describe('Required event topic, e.g. "order.created".'),
    publisher: z
      .string()
      .optional()
      .describe("Matched against a routine's sourcePattern. Defaults to the app id."),
    data: data.describe("Event data passed to triggered routines as __triggerPayload."),
    name: z.string().optional().meta({ deprecated: true, description: "Use topic instead." }),
    source: z.string().optional().meta({ deprecated: true, description: "Use publisher instead." }),
    payload: data.meta({ deprecated: true, description: "Use data instead." }),
    id: z
      .string()
      .min(1)
      .max(4096)
      .optional()
      .describe(
        "The publisher's id for this happening. Publishing the same id again within eight days does nothing.",
      ),
  })
  .refine(({ topic, name }) => (topic === undefined) !== (name === undefined), {
    message: "Supply exactly one of topic or name.",
  })
  .refine(({ publisher, source }) => publisher === undefined || source === undefined, {
    message: "Supply only one of publisher or source.",
  })
  .refine(({ data, payload }) => data === undefined || payload === undefined, {
    message: "Supply only one of data or payload.",
  });

export type PublishEventInput = z.infer<typeof publishEventInputSchema>;

export function createPublishEventAction(
  config: ActionConfig,
  appId: string,
  deps: PublishEventDeps,
): Action {
  return defineAction({
    config,
    schema: publishEventInputSchema,
    execute: async (input) => {
      // The schema requires exactly one spelling of the topic.
      const name = input.topic ?? input.name!;
      const source = input.publisher ?? input.source ?? appId;
      const result = await deps.eventBus.publish({
        name,
        source,
        payload: input.data ?? input.payload ?? {},
        ...(input.id ? { id: input.id } : {}),
      });
      log.info("published event", { name, source });
      return { status: "ok", data: result };
    },
  });
}

export function createAction(
  config: ActionConfig,
  deps: AppActionRuntimeDeps<PublishEventDeps>,
): Action {
  return createPublishEventAction(config, deps.appContext.app.id, deps);
}
