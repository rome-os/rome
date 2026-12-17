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

export const publishEventInputSchema = z
  .object({
    topic: z
      .string()
      .min(1)
      .optional()
      .describe(
        'What kind of happening this is, e.g. "order.created". Routines with an event-bus trigger whose eventName equals this fire.',
      ),
    publisher: z
      .string()
      .min(1)
      .optional()
      .describe(
        "Who published it (matched against a routine's sourcePattern). Defaults to the app id.",
      ),
    data: z
      .record(z.string(), z.unknown())
      .optional()
      .describe("What the event carries, passed to triggered routines as __triggerPayload."),
    name: z.string().min(1).optional().describe("Deprecated: use topic."),
    source: z.string().min(1).optional().describe("Deprecated: use publisher."),
    payload: z.record(z.string(), z.unknown()).optional().describe("Deprecated: use data."),
    id: z
      .string()
      .min(1)
      .max(200)
      .optional()
      .describe(
        "The publisher's id for this happening. Publishing the same id again within eight days does nothing.",
      ),
    orderingKey: z
      .string()
      .min(1)
      .max(200)
      .optional()
      .describe(
        "Events with one ordering key are handled in the order published, such as one mailbox.",
      ),
  })
  .refine((input) => (input.topic ?? input.name) !== undefined, {
    message: "topic is required",
    path: ["topic"],
  });

export type PublishEventInput = z.infer<typeof publishEventInputSchema>;

export function createPublishEventAction(
  config: ActionConfig,
  source: string,
  deps: PublishEventDeps,
): Action {
  return defineAction({
    config,
    schema: publishEventInputSchema,
    execute: async (input) => {
      const topic = (input.topic ?? input.name) as string;
      const publisher = input.publisher ?? input.source ?? source;
      const result = await deps.eventBus.publish({
        topic,
        publisher,
        data: input.data ?? input.payload ?? {},
        ...(input.id !== undefined ? { id: input.id } : {}),
        ...(input.orderingKey !== undefined ? { orderingKey: input.orderingKey } : {}),
      });
      log.info("published event", { topic, publisher });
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
