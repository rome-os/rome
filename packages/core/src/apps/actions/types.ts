import type { Action } from "@rome-os/app-runtime";
import type { ArtifactMetadata } from "../types.js";
import { accountFieldOf } from "./account-argument.js";

// Canonical action and envelope types live in @rome-os/app-runtime so apps and
// core agree on the shape without two copies drifting.
export type {
  Action,
  ActionConfig,
  FavorRequirementConfig,
  PreviewPayload,
  ActionResult,
  PendingApproval,
  PendingInteraction,
} from "@rome-os/app-runtime";

const APPROVAL_PER_CALL = Symbol("approval-per-call");

/** Marks a `requiresApproval` action whose `preview` also decides each call:
 *  a call it words no card for runs without approval. Core's agent tools are
 *  marked (agent-tool.ts); the mark is core's, so no app action carries it. */
export function withApprovalPerCall<A extends Action>(action: A): A {
  return Object.assign(action, { [APPROVAL_PER_CALL]: true });
}

export function decidesApprovalPerCall(action: Action): boolean {
  return (action as { [APPROVAL_PER_CALL]?: boolean })[APPROVAL_PER_CALL] === true;
}

/** An action on the account a call means. For a device's tool, the account is
 *  the device's id. */
export interface AccountAction extends Action {
  /** Kept with the call, wherever it is recorded, approved or run again. */
  readonly account?: string;
  /** The account as the call wrote it, if it did. A replay knows the call by
   *  this, because `account` changes when another account is connected. */
  readonly asked?: string;
  /** Why it reaches no account, or no tool there. It then answers this and does nothing. */
  readonly refused?: string;
  /** Set when it is refused because the call must name an account and does not. */
  readonly unnamed?: true;
  /** With `unnamed`: the accounts a call can name, where the service has several. */
  readonly accounts?: readonly string[];
}

const MISSING_TOOL = Symbol("missing-tool");

/** Marks an action that stands for a tool that is not there. A call only says
 *  why, so an agent that may call any such tool may make it. */
export function withMissingTool(action: Action): Action {
  return Object.assign(action, { [MISSING_TOOL]: true });
}

export function isMissingTool(action: Action): boolean {
  return (action as { [MISSING_TOOL]?: boolean })[MISSING_TOOL] === true;
}

const ON_ACCOUNT = Symbol("on-account");

/** Marks an action whose calls may name an account beside their arguments. */
export function withAccounts(action: Action, on: (account?: string) => AccountAction): Action {
  return Object.assign(action, { [ON_ACCOUNT]: on });
}

/** `action` on the account a call names, or on the one it means when it names
 *  none. An action that is no service's tool takes no account. */
export function onAccount(action: Action, account?: string): AccountAction {
  const on = (action as { [ON_ACCOUNT]?: (account?: string) => AccountAction })[ON_ACCOUNT];
  if (on) return on(account);
  if (account === undefined) return action;
  const field = accountFieldOf(action.inputSchema);
  const refused = field
    ? `${action.config.name} takes the account among its arguments, as ${field}. Call it again with it there.`
    : `${action.config.name} is not a tool of a connected service or a device, so it takes no account. Call it again without one.`;
  return {
    config: { ...action.config, requiresApproval: false },
    account,
    refused,
    execute: async () => ({ status: "error", error: refused }),
  };
}

/** Actions that come and go with what they act on. The registry asks each time
 *  and keeps no copy. */
export interface ActionSource {
  list(): readonly Action[];
  get(name: string): Action | undefined;
  /** The connected accounts of `service`, for a source whose actions are services' tools. */
  accountsOf?(service: string): readonly string[];
}

export interface ActionRegistry {
  register(action: Action): void;
  get(name: string): Action | undefined;
  has(name: string): boolean;
  getCanonicalName?(name: string): string | undefined;
  /** Who registered action `name`, under any of its names. */
  getMetadata?(name: string): ArtifactMetadata | undefined;
  /** Why a saved call of action `name` must name an account and does not, beside its
   *  arguments or among them, or names it beside when it belongs among. Null when the
   *  call may stay as it is. */
  accountToName?(name: string, args: Record<string, unknown>, account?: string): string | null;
  list(): string[];
  /** Return named agent-callable actions plus public actions when "*" is present. */
  getForAgent(names: string[]): Action[];
}
