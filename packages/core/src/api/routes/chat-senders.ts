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
import { memberContext, ROME_CLOUD_EMAIL_PLATFORM } from "../../access/application/members.js";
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
 * connection (docs/domains/chats.md#chat-on-a-connection). An account of the
 * guardian's is the guardian, and a member's is that member as the dashboard
 * knows them, so both read as said from the team's side. Anyone else is a
 * participant. Names and pictures come from the platform's account profile
 * when Rome holds none of its own for the person.
 */
export async function resolveConnectionSenders(
  deps: Pick<ApiDeps, "db" | "settingsRepo" | "accountNames">,
  speakers: ReadonlyMap<string, ConnectionSpeaker>,
): Promise<Map<string, ChatMessageSender>> {
  const senders = new Map<string, ChatMessageSender>();
  if (speakers.size === 0) return senders;
  const keyOf = (speaker: ConnectionSpeaker) =>
    JSON.stringify([speaker.platform, speaker.accountId]);
  const accounts = new Map<string, ConnectionSpeaker>();
  for (const speaker of speakers.values()) accounts.set(keyOf(speaker), speaker);
  const list = [...accounts.values()].map((speaker) => ({
    platform: speaker.platform,
    id: speaker.accountId,
  }));
  const [profiles, names] = await Promise.all([
    new AccountProfilesRepository(deps.db).profilesOf(list),
    deps.accountNames.displayNames(list),
  ]);
  const members = memberContext(deps.db);
  const visitors = new VisitorProfilesRepository(deps.db);
  let guardian: Extract<ChatMessageSender, { kind: "guardian" }> | null = null;
  const byAccount = new Map<string, ChatMessageSender>();
  let i = 0;
  for (const [key, speaker] of accounts) {
    const profile = profiles[i];
    // A name the platform holds, else the one the message showed. The last
    // resort of a name lookup is the account's own id, which is no name.
    const named = names[i] !== speaker.accountId ? names[i] : null;
    const platformName = named ?? speaker.name ?? profile?.handle ?? null;
    const platformAvatar = profile?.avatarUrl ?? null;
    i += 1;
    const person = await members.identity.personOf({
      platform: speaker.platform,
      accountId: speaker.accountId,
    });
    const role = person ? await members.access.roleOf(person.id) : null;
    if (person && role === "guardian") {
      guardian ??= await guardianSender(deps);
      byAccount.set(key, {
        ...guardian,
        avatarUrl: guardian.avatarUrl ?? person.avatarUrl ?? platformAvatar,
      });
    } else if (person && role) {
      const email = (await members.identity.accountsOf(person.id)).find(
        (account) => account.platform === ROME_CLOUD_EMAIL_PLATFORM,
      )?.accountId;
      const accountId = email ? await visitors.accountIdOf(email) : null;
      const signedIn = accountId ? (await visitors.getMany([accountId])).get(accountId) : undefined;
      byAccount.set(key, {
        kind: "visitor",
        // A member who never signed in to the dashboard has no account there.
        accountId: accountId ?? `person:${person.id}`,
        name: person.name ?? platformName ?? email ?? null,
        avatarUrl: signedIn?.avatarUrl ?? person.avatarUrl ?? platformAvatar,
      });
    } else {
      byAccount.set(key, {
        kind: "participant",
        accountId: speaker.accountId,
        name: platformName,
        avatarUrl: platformAvatar,
      });
    }
  }
  for (const [messageId, speaker] of speakers) {
    const sender = byAccount.get(keyOf(speaker));
    if (sender) senders.set(messageId, sender);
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
