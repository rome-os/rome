import { useEffect, useRef } from "react";
import { z } from "zod";

export interface SseEventHandler<Schema extends z.ZodType = z.ZodType> {
  schema: Schema;
  fn: (value: z.output<Schema>) => void | Promise<void>;
}

export interface UseSseEventsOptions {
  enabled?: boolean;
  onReconnect?: () => void | Promise<void>;
  /**
   * The stream first opened: read again what was read before it, since an
   * event sent in between never arrived. Not called on reopens, which call
   * `onReconnect`.
   */
  onSubscribed?: () => void;
  onError?: (context: SseErrorContext) => void | Promise<void>;
}

export interface SseErrorContext {
  readyState: EventSource["readyState"];
}

export type SseEventHandlers<Schemas extends Record<string, z.ZodType>> = {
  [EventName in keyof Schemas]: SseEventHandler<Schemas[EventName]>;
};

interface ConnectionState {
  source: EventSource;
  listeners: Map<string, EventListener>;
  /** Set at teardown; a listener a wrapper refuses to remove stays silent. */
  closed: boolean;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function invokeObservedCallback(
  callback: () => void | Promise<void>,
  messages: { rejected: string; failed: string },
  context: Record<string, unknown>,
): void {
  try {
    const pending = callback();
    void Promise.resolve(pending).catch((error: unknown) => {
      console.error(messages.rejected, { ...context, error: errorMessage(error) });
    });
  } catch (error) {
    console.error(messages.failed, { ...context, error: errorMessage(error) });
  }
}

function invokeHandler<
  Schemas extends Record<string, z.ZodType>,
  EventName extends keyof Schemas & string,
>(
  handlersRef: { current: SseEventHandlers<Schemas> },
  url: string,
  eventName: EventName,
  event: MessageEvent<string>,
): void {
  let payload: unknown;
  try {
    payload = JSON.parse(event.data);
  } catch {
    console.error("Invalid SSE event JSON", { url, eventName });
    return;
  }
  dispatchValidatedEvent(handlersRef.current[eventName], payload, "SSE", { url, eventName });
}

/**
 * Validates a parsed payload against the handler's schema and calls it. An
 * invalid payload is logged with `context` and the Zod issue codes only, never
 * the payload itself, and dropped.
 */
export function dispatchValidatedEvent<Schema extends z.ZodType>(
  handler: SseEventHandler<Schema>,
  payload: unknown,
  transport: "SSE" | "Live",
  context: Record<string, unknown>,
): void {
  const result = handler.schema.safeParse(payload);
  if (!result.success) {
    console.error(`Invalid ${transport} event payload`, {
      ...context,
      issueCount: result.error.issues.length,
      issueCodes: result.error.issues.map(({ code }) => code),
    });
    return;
  }

  invokeObservedCallback(
    () => handler.fn(result.data),
    {
      rejected: `${transport} event handler rejected`,
      failed: `${transport} event handler failed`,
    },
    context,
  );
}

function addEventListener<
  Schemas extends Record<string, z.ZodType>,
  EventName extends keyof Schemas & string,
>(
  state: ConnectionState,
  handlersRef: { current: SseEventHandlers<Schemas> },
  url: string,
  eventName: EventName,
): void {
  const listener = ((event: MessageEvent<string>) => {
    if (state.closed) return;
    invokeHandler(handlersRef, url, eventName, event);
  }) as EventListener;
  state.listeners.set(eventName, listener);
  state.source.addEventListener(eventName, listener);
}

/**
 * Removes one listener without letting a wrapper's failure stop teardown.
 * An extension can expose `removeEventListener` through a proxy that throws
 * `Illegal invocation` on the native receiver, and that must not skip
 * `close()` or the listeners after it.
 */
function removeListener(
  source: EventSource,
  eventName: string,
  listener: EventListener,
  url: string,
): void {
  try {
    source.removeEventListener(eventName, listener);
  } catch (error) {
    console.error("SSE listener removal failed", {
      url,
      eventName,
      error: errorMessage(error),
    });
  }
}

export function useSseEvents<const Schemas extends Record<string, z.ZodType>>(
  url: string,
  /** Event names are captured when the connection opens; keep this key set stable. */
  handlers: SseEventHandlers<Schemas>,
  options?: UseSseEventsOptions,
): void {
  const handlersRef = useRef(handlers);
  handlersRef.current = handlers;
  const optionsRef = useRef(options);
  optionsRef.current = options;
  const enabled = options?.enabled ?? true;

  useEffect(() => {
    if (!enabled || typeof EventSource !== "function") return;

    const source = new EventSource(url, { withCredentials: true });
    const state: ConnectionState = { source, listeners: new Map(), closed: false };
    const activeHandlers = handlersRef.current;
    for (const eventName in activeHandlers) {
      addEventListener(state, handlersRef, url, eventName);
    }

    let hasOpened = false;
    const handleOpen = () => {
      if (state.closed) return;
      if (!hasOpened) {
        hasOpened = true;
        invokeObservedCallback(
          () => optionsRef.current?.onSubscribed?.(),
          { rejected: "SSE subscribed handler rejected", failed: "SSE subscribed handler failed" },
          { url },
        );
        return;
      }
      invokeObservedCallback(
        () => optionsRef.current?.onReconnect?.(),
        { rejected: "SSE reconnect handler rejected", failed: "SSE reconnect handler failed" },
        { url },
      );
    };
    source.addEventListener("open", handleOpen);
    const handleError = () => {
      if (state.closed) return;
      const context: SseErrorContext = { readyState: source.readyState };
      invokeObservedCallback(
        () => optionsRef.current?.onError?.(context),
        { rejected: "SSE error handler rejected", failed: "SSE error handler failed" },
        { url, readyState: context.readyState },
      );
    };
    source.addEventListener("error", handleError);

    return () => {
      state.closed = true;
      removeListener(source, "open", handleOpen, url);
      removeListener(source, "error", handleError, url);
      for (const [eventName, listener] of state.listeners) {
        removeListener(source, eventName, listener, url);
      }
      state.listeners.clear();
      try {
        source.close();
      } catch (error) {
        console.error("SSE connection close failed", { url, error: errorMessage(error) });
      }
    };
  }, [enabled, url]);
}
