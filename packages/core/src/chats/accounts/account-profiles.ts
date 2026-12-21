// What each platform says about the accounts Rome meets: the account profile
// cache (docs/domains/chats.md#account-profile). The channels fill it as they
// learn, from an address book's sync and from the messages senders send, and
// a connect or fix fills it for Rome's own account (own-account-profiles.ts).
// Every read is keyed by the `Account` value, the platform and its own id.
//
// It is a read model. A channel's own mirror stays the source for what it
// mirrors, so `AccountNames` (account-names.ts) asks the mirror first and this
// cache after it.

import type { Account, ChannelMessage } from "@rome-os/app-runtime";
import type { AccountProfilesRepository } from "../../db/repositories/account-profiles.js";
import { createLogger } from "../../logger.js";
import type { Accounts } from "./accounts.js";

const log = createLogger("account-profiles");

/** Large enough that an address book arrives as one page. */
const WHOLE_BOOK = Number.MAX_SAFE_INTEGER;

export class AccountProfiles {
  /** The platforms whose address book is being copied now, and whether a sync
   *  landed during the copy, so one more copy follows it. */
  private readonly copying = new Map<string, { again: boolean }>();
  /** The platforms an address book fills. Their ids are the book's own, so a
   *  message's sender address, which may be another of the account's aliases,
   *  never keys a row there. */
  private readonly booked = new Set<string>();

  constructor(
    private readonly repo: Pick<
      AccountProfilesRepository,
      "fromAddressBook" | "fromMessage" | "profilesOf"
    >,
  ) {}

  /**
   * Copy `book` into the cache as `platform`'s address book holds it now.
   * Called after each sync that can change a name, and once at boot so a cache
   * that was dropped is rebuilt. Syncs arrive in bursts, so a call during a
   * copy asks for one more copy after it rather than a copy of its own.
   */
  refresh(platform: string, book: Pick<Accounts, "listAccounts">): void {
    this.booked.add(platform);
    const running = this.copying.get(platform);
    if (running) {
      running.again = true;
      return;
    }
    const state = { again: false };
    this.copying.set(platform, state);
    void (async () => {
      try {
        do {
          state.again = false;
          await this.copy(platform, book);
        } while (state.again);
      } catch (err) {
        log.warn("could not copy an address book into the account profile cache", {
          platform,
          error: err instanceof Error ? err.message : String(err),
        });
      } finally {
        this.copying.delete(platform);
      }
    })();
  }

  /**
   * Learn what an inbound message's sender called themselves, and the picture
   * the platform showed for them. The sender is on
   * the platform of the account the message arrived on, so a message that
   * names no account, such as one on a channel Rome serves itself, teaches
   * nothing. A platform an address book fills
   * learns nothing from messages: a sender's address there may be an alias of
   * an account the book keys by another, and the book already holds the name.
   * Never throws: a profile is a cache, and failing to fill it must not hold
   * up the message.
   */
  heard(
    message: Pick<
      ChannelMessage,
      | "account"
      | "direction"
      | "senderId"
      | "senderDisplayName"
      | "senderUsername"
      | "senderAvatarUrl"
    >,
  ): void {
    if (message.direction !== "inbound" || !message.senderId || !message.account) return;
    const displayName = notAnId(named(message.senderDisplayName), message.senderId);
    const handle = named(message.senderUsername);
    const avatarUrl = picture(message.senderAvatarUrl);
    if (!displayName && !handle && !avatarUrl) return;
    const { platform } = message.account;
    if (this.booked.has(platform)) return;
    this.repo
      .fromMessage({ platform, id: message.senderId }, { displayName, handle, avatarUrl })
      .catch((err) => {
        log.warn("could not record a sender's profile", {
          platform,
          error: err instanceof Error ? err.message : String(err),
        });
      });
  }

  /** The display name the cache holds for each account, positionally, or null. */
  async displayNames(accounts: readonly Account[]): Promise<Array<string | null>> {
    const profiles = await this.repo.profilesOf([...accounts]);
    return profiles.map((profile) => named(profile?.displayName));
  }

  private async copy(platform: string, book: Pick<Accounts, "listAccounts">): Promise<void> {
    const { accounts } = await book.listAccounts({ limit: WHOLE_BOOK });
    await this.repo.fromAddressBook(
      accounts.map((account) => ({
        account: { platform, id: account.id } satisfies Account,
        displayName: named(account.name),
        handle: named(account.identifiers.username),
        avatarUrl: null,
      })),
    );
  }
}

/**
 * `sink`, with `refresh` called after each of the `writes` it completes.
 *
 * An address book's sync writes its mirror through a sink. Wrapping the sink
 * is how the cache hears a sync landed without the channel that syncs knowing
 * the cache exists.
 */
export function refreshingAfter<S extends object>(
  sink: S,
  writes: ReadonlyArray<keyof S & string>,
  refresh: () => void,
): S {
  const watched = new Set<string | symbol>(writes);
  return new Proxy(sink, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (typeof value !== "function") return value;
      if (!watched.has(property)) return value.bind(target);
      return async (...args: unknown[]) => {
        const result = await value.apply(target, args);
        refresh();
        return result;
      };
    },
  });
}

/**
 * A name, or null where it only echoes the sender's id. Some channels label a
 * nameless sender with its id, or the part of it a person would read: an email
 * address for an `unauthenticated:` sender, a WhatsApp number before its `@`.
 */
function notAnId(name: string | null, senderId: string): string | null {
  if (!name) return null;
  const echoes =
    name === senderId || senderId.startsWith(`${name}@`) || senderId.endsWith(`:${name}`);
  return echoes ? null : name;
}

/** A value, or null where there is only blank space. */
function named(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

/** `value` when it is an https URL, the only kind a client loads as a picture. */
function picture(value: string | undefined): string | null {
  if (!value) return null;
  try {
    return new URL(value).protocol === "https:" ? value : null;
  } catch {
    return null;
  }
}
