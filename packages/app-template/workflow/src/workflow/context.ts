// App-owned workflow context; the SDK deliberately carries no workflow runtime.

export type Json = unknown;

export interface WorkflowContext {
  /** `account` says which account of a connected service to use, when it has several.
   * `detached` is never set: it is here because an SDK that has no `account` in its
   * options yet accepts them only with a field it knows. Rome takes both. */
  runAction(
    canonicalId: string,
    args: Record<string, unknown>,
    options?: { account?: string; detached?: false },
  ): Promise<Json>;
  log: {
    info(message: string, data?: Record<string, unknown>): void;
    warn(message: string, data?: Record<string, unknown>): void;
  };
  /** True on a verification/preview run. Code that writes to the outside world
   * must short-circuit when this is set. */
  dryRun: boolean;
}

/** Returns a display envelope with a human-readable `message`; `ok: false` means no result. */
export type WorkflowFn = (input: Json, ctx: WorkflowContext) => Json | Promise<Json>;
