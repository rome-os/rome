import {
  mainAgentDisplayName,
  prettyAgentName,
  type ChatMessageSender,
} from "@rome/api-types/chat";
import { isCoreMainAgentId } from "../../apps/artifact-id.js";
import { isConciergeAgent } from "../../webchat/privacy.js";
import { guardianAuth } from "../../db/schema.js";
import { VisitorProfilesRepository } from "../../access/visitor-profiles.js";
import type { SessionActor } from "../../access/session-actor.js";
import type { ApiDeps } from "../deps.js";
import { memberContext, memberOfAccount } from "../../access/application/members.js";
import { AccountProfilesRepository } from "../../db/repositories/account-profiles.js";
import type { ConnectionSpeaker } from "../../webchat/repository.js";
import { appIdToPathSegment } from "../../apps/packaging/app-id.js";
import {
  automatedSource,
  speaksForGuardian,
  promptSafeSourceName,
} from "../../webchat/automated-source.js";

/**
 * Resolve each message's source or actor into the sender the dashboard shows. The
 * name and picture are read now, not when the message was sent, so a new
 * picture shows on old messages too.
 */
export async function resolveChatSenders(
  deps: Pick<ApiDeps, "db" | "settingsRepo" | "agentLoader" | "appCatalog">,
  actors: ReadonlyMap<string, SessionActor>,
  sources: ReadonlyMap<string, string> = new Map(),
): Promise<Map<string, ChatMessageSender>> {
  const senders = new Map<string, ChatMessageSender>();
  if (actors.size === 0 && sources.size === 0) return senders;

  const list = [...actors.values()];
  const visitorIds = [
    ...new Set(list.flatMap((actor) => (actor.kind === "visitor" ? [actor.accountId] : []))),
  ];
  const profiles = await new VisitorProfilesRepository(deps.db).getMany(visitorIds);

  const guardian = list.some((actor) => actor.kind === "guardian")
    ? await guardianSender(deps)
    : null;

  for (const [messageId, actor] of actors) {
    if (actor.kind === "guardian" && guardian) {
      senders.set(messageId, guardian);
    } else if (actor.kind === "visitor") {
      const profile = profiles.get(actor.accountId);
      senders.set(messageId, {
        kind: "visitor",
        accountId: actor.accountId,
        name: profile?.email ?? actor.email,
        avatarUrl: profile?.avatarUrl ?? null,
      });
    }
  }
  for (const [messageId, senderId] of sources) {
    const sender = await resolveAutomatedSender(deps, senderId);
    if (sender) {
      const source = automatedSource(senderId)!;
      const actor = actors.get(messageId);
      if (
        guardian &&
        actor?.kind === "guardian" &&
        (source.onBehalf ?? speaksForGuardian(source, actor.kind))
      ) {
        sender.onBehalfOf = guardian;
      }
      senders.set(messageId, sender);
    }
  }
  return senders;
}

/** The guardian as the dashboard shows them: the name they gave, else their
 *  seat's email, and their seat's picture. */
async function guardianSender(
  deps: Pick<ApiDeps, "db" | "settingsRepo">,
): Promise<Extract<ChatMessageSender, { kind: "guardian" }>> {
  const name = await deps.settingsRepo.get("guardianName");
  const [seat] = await deps.db
    .select({ email: guardianAuth.email, avatarUrl: guardianAuth.avatarUrl })
    .from(guardianAuth)
    .limit(1);
  return {
    kind: "guardian",
    name: typeof name === "string" && name ? name : (seat?.email ?? null),
    avatarUrl: seat?.avatarUrl ?? null,
  };
}

/**
 * Who said each message a person said on the platform of a chat on a
 * connection (docs/domains/chats.md#chat-on-a-connection): a participant, by
 * their account there. An account of the guardian's or a member's says so in
 * `team`, and reads with the name and picture Rome holds for that person.
 * Anyone else reads with the platform's account profile, else the name the
 * message showed.
 */
export async function resolveConnectionSenders(
  deps: Pick<ApiDeps, "db" | "settingsRepo">,
  speakers: ReadonlyMap<string, ConnectionSpeaker>,
): Promise<Map<string, ChatMessageSender>> {
  const senders = new Map<string, ChatMessageSender>();
  if (speakers.size === 0) return senders;
  const keyOf = (speaker: ConnectionSpeaker) =>
    JSON.stringify([speaker.platform, speaker.accountId]);
  // A channel that knew no name for a sender recorded the account's id.
  const shownOf = (speaker: ConnectionSpeaker) =>
    speaker.name && speaker.name !== speaker.accountId ? speaker.name : null;
  const accounts = new Map<string, { platform: string; id: string }>();
  // A name any of the account's messages showed, for one that showed none.
  const shownByAccount = new Map<string, string>();
  for (const speaker of speakers.values()) {
    const key = keyOf(speaker);
    accounts.set(key, { platform: speaker.platform, id: speaker.accountId });
    const shown = shownOf(speaker);
    if (shown && !shownByAccount.has(key)) shownByAccount.set(key, shown);
  }
  // Only the profile cache, which an address book's copy fills too: a chat
  // on a connection reads itself every 15 seconds.
  const profiles = await new AccountProfilesRepository(deps.db).profilesOf([...accounts.values()]);
  const members = memberContext(deps.db);
  let guardian: Extract<ChatMessageSender, { kind: "guardian" }> | null = null;
  // Who each account is, once per account: what the profile says, and the
  // team's own name and picture for the guardian's or a member's.
  const byAccount = new Map<
    string,
    {
      displayName: string | null;
      handle: string | null;
      avatarUrl: string | null;
      team?: { kind: "guardian" | "member"; name: string | null };
    }
  >();
  let i = 0;
  for (const [key, account] of accounts) {
    const profile = profiles[i];
    i += 1;
    const known = {
      displayName: profile?.displayName ?? null,
      handle: profile?.handle ?? null,
      avatarUrl: profile?.avatarUrl ?? null,
    };
    const person = await members.identity.personOf({
      platform: account.platform,
      accountId: account.id,
    });
    const role = person ? await members.access.roleOf(person.id) : null;
    if (person && role === "guardian") {
      guardian ??= await guardianSender(deps);
      byAccount.set(key, {
        ...known,
        avatarUrl: guardian.avatarUrl ?? person.avatarUrl ?? known.avatarUrl,
        team: { kind: "guardian", name: guardian.name },
      });
    } else if (person && role) {
      // Their name as Access gives it, else their Rome Cloud email. Their
      // Rome Cloud picture is on the person from their sign-in.
      const member = await memberOfAccount(members, {
        platform: account.platform,
        accountId: account.id,
      });
      byAccount.set(key, {
        ...known,
        avatarUrl: person.avatarUrl ?? known.avatarUrl,
        team: { kind: "member", name: member?.name ?? null },
      });
    } else {
      byAccount.set(key, known);
    }
  }
  for (const [messageId, speaker] of speakers) {
    const key = keyOf(speaker);
    const who = byAccount.get(key);
    if (!who) continue;
    // A name the platform holds, else the one this message or another of the
    // account's showed, else its handle, else its id, so two people with no
    // name still read apart. A Discord name may be a server's nickname, which
    // the profile keeps for whichever server spoke last, so there the name
    // this chat recorded comes first.
    const inChat = shownOf(speaker) ?? shownByAccount.get(key) ?? null;
    const named =
      speaker.platform === "discord" ? (inChat ?? who.displayName) : (who.displayName ?? inChat);
    const platformName = named ?? who.handle ?? speaker.accountId;
    senders.set(messageId, {
      kind: "participant",
      accountId: speaker.accountId,
      name: who.team?.name ?? platformName,
      avatarUrl: who.avatarUrl,
      ...(who.team ? { team: who.team.kind } : {}),
    });
  }
  return senders;
}

export async function resolveAutomatedSender(
  deps: Pick<ApiDeps, "agentLoader" | "appCatalog" | "settingsRepo">,
  senderId: string,
): Promise<Extract<ChatMessageSender, { kind: "automated" }> | null> {
  const source = automatedSource(senderId);
  if (!source) return null;
  let name = source.id;
  let appId: string | undefined;
  if (source.type === "agent" && source.id) {
    const agent = deps.agentLoader.list().find((candidate) => candidate.name === source.id);
    // The main agent and the Concierge go by the name the guardian gave the
    // agent, else by the same default.
    if (isCoreMainAgentId(source.id) || isConciergeAgent(source.id)) {
      name = mainAgentDisplayName(await deps.settingsRepo.get("agentName"));
    } else {
      name = agent ? prettyAgentName(source.id) : source.id;
    }
    appId = agent?.ownerId;
  } else if (source.type === "app" && source.id) {
    appId = source.id;
    name = deps.appCatalog.get(source.id)?.displayName ?? source.id;
  }
  const app = appId ? deps.appCatalog.get(appId) : undefined;
  return {
    kind: "automated",
    sourceType: source.type,
    name,
    iconUrl: appId && app?.iconAbsolutePath ? `/api/apps/${appIdToPathSegment(appId)}/icon` : null,
  };
}

/**
 * Who a dashboard message's sender is, as the agent reads it in the message's
 * `who`: a person by name and role, as a connected account's sender reads,
 * or what sent it for them, such as `agent Atlas` or `routine Morning brief`.
 */
export function whoWrote(sender: ChatMessageSender): string {
  if (sender.kind === "automated") {
    const name = sender.name ? promptSafeSourceName(sender.name) : "";
    return [sender.sourceType ?? "automation", name].filter(Boolean).join(" ");
  }
  const role = sender.kind === "guardian" ? "guardian" : "member";
  return sender.name ? `${sender.name}, ${role}` : role;
}
