import { type Action, type ActionRegistry, type ActionSource, onAccount } from "./types.js";
import { accountArgumentMissing, accountFieldOf } from "./account-argument.js";
import type { ArtifactMetadata } from "../types.js";
import { validateActionArgs } from "./validate-action-args.js";
import {
  formatArtifactId,
  resolveArtifactId,
  type ArtifactIdentityContext,
} from "../artifact-id.js";

const coreAction = (publicName: string): ArtifactMetadata => ({
  kind: "action",
  ownerType: "core",
  ownerId: "core",
  publicName,
  aliases: [],
  sourcePath: "",
});

export class ActionRegistryImpl implements ActionRegistry {
  private actions = new Map<string, Action>();
  private metadata = new Map<string, ArtifactMetadata>();
  private readonly sources: ActionSource[] = [];

  constructor(private readonly identity?: ArtifactIdentityContext) {}

  register(action: Action, metadata?: ArtifactMetadata): void {
    const artifactId =
      metadata && this.identity
        ? formatArtifactId(metadata.ownerId, action.config.name)
        : action.config.name;
    const registeredAction =
      artifactId === action.config.name
        ? action
        : { ...action, config: { ...action.config, name: artifactId } };
    this.actions.set(artifactId, registeredAction);
    this.metadata.set(artifactId, metadata ?? coreAction(action.config.name));
  }

  /** Offers the actions of `source` as core's own. A registered action of the same
   *  name comes first, so an app keeps its actions whatever is connected later. */
  provide(source: ActionSource): void {
    this.sources.push(source);
  }

  private provided(name: string): Action | undefined {
    for (const source of this.sources) {
      const action = source.get(name);
      if (action) return action;
    }
    return undefined;
  }

  unregister(name: string): boolean {
    this.metadata.delete(name);
    return this.actions.delete(name);
  }

  unregisterOwnedBy(ownerType: ArtifactMetadata["ownerType"], ownerId?: string): string[] {
    const removed: string[] = [];

    for (const [name, metadata] of this.metadata.entries()) {
      if (metadata.ownerType !== ownerType) {
        continue;
      }
      if (ownerId !== undefined && metadata.ownerId !== ownerId) {
        continue;
      }

      this.metadata.delete(name);
      this.actions.delete(name);
      removed.push(name);
    }

    return removed;
  }

  get(name: string): Action | undefined {
    return this.actions.get(this.resolveName(name)) ?? this.provided(name);
  }

  has(name: string): boolean {
    return this.get(name) !== undefined;
  }

  isExplicit(name: string): boolean {
    return this.get(name)?.config.visibility === "explicit";
  }

  /** Checks the args of a call to save: against the named action's input schema, and
   * whether they must name an account. Returns an error message, or null when the
   * args fit or the action is unknown (`has()` answers that). */
  validateArgs(name: string, args: Record<string, unknown>, account?: string): string | null {
    const action = this.get(name);
    if (!action) return null;
    return (
      validateActionArgs(action.config.name, args, onAccount(action, account).inputSchema) ??
      this.#accountMissingIn(action, args)
    );
  }

  accountToName(name: string, args: Record<string, unknown>, account?: string): string | null {
    const action = this.get(name);
    if (!action) return null;
    const { unnamed, refused } = onAccount(action, account);
    if (account !== undefined) return (accountFieldOf(action.inputSchema) && refused) || null;
    return (unnamed && refused) || this.#accountMissingIn(action, args);
  }

  #accountMissingIn(action: Action, args: Record<string, unknown>): string | null {
    return accountArgumentMissing(action.inputSchema, args, (service) =>
      this.sources.flatMap((source) => source.accountsOf?.(service) ?? []),
    );
  }

  /** The account a call of the named action means, or why it reaches none.
   *  Neither for an action that takes no account. `accounts` lists those to choose from
   *  when the call must name one and does not. */
  accountFor(
    name: string,
    account?: string,
  ): { account?: string; error?: string; accounts?: readonly string[] } {
    const action = this.get(name);
    if (!action) return {};
    const { account: meant, refused, accounts } = onAccount(action, account);
    if (refused === undefined) return { account: meant };
    return { error: refused, ...(accounts ? { accounts } : {}) };
  }

  getCanonicalName(name: string): string | undefined {
    return this.get(name)?.config.name;
  }

  list(): string[] {
    return [
      ...new Set([
        ...this.actions.keys(),
        ...this.sources.flatMap((source) => source.list().map(({ config }) => config.name)),
      ]),
    ];
  }

  getMetadata(name: string): ArtifactMetadata | undefined {
    return (
      this.metadata.get(this.resolveName(name)) ??
      (this.provided(name) ? coreAction(name) : undefined)
    );
  }

  listMetadata(): ArtifactMetadata[] {
    return Array.from(this.metadata.values());
  }

  /**
   * Return agent-callable actions (those with inputSchema) the agent may use:
   * public actions when the allow-list contains "*", plus actions named in the
   * allow-list. An explicit action never enters through
   * the wildcard. This is the single resolution point for both the model-facing
   * tool catalog and the execution gate, so the two cannot disagree about what
   * an agent is permitted to call.
   */
  getForAgent(names: string[]): Action[] {
    const result: Action[] = [];
    const included = new Set<string>();

    if (names.includes("*")) {
      const provided = this.sources.flatMap((source) => source.list());
      for (const action of [...this.actions.values(), ...provided]) {
        if (
          action.inputSchema &&
          action.config.visibility !== "explicit" &&
          !included.has(action.config.name)
        ) {
          result.push(action);
          included.add(action.config.name);
        }
      }
    }

    for (const name of new Set(names.filter((name) => name !== "*"))) {
      const action = this.get(name);
      if (action && action.inputSchema && !included.has(action.config.name)) {
        result.push(action);
        included.add(action.config.name);
      }
    }
    return result;
  }

  private resolveName(name: string): string {
    if (!this.identity) return name;
    try {
      return resolveArtifactId({
        kind: "action",
        value: name,
        legacyBindings: this.identity.legacyBindings,
      });
    } catch {
      return name;
    }
  }
}
