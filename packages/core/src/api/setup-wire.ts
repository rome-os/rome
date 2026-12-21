// What the connect routes share with the sources that answer them: a setup's
// state as the wire carries it, and who starts a connect and from where.

import { currentChatOwner, currentSessionActor } from "../access/session-actor.js";
import type { SetupState } from "../connections/setup/types.js";

/** The state as the wire carries it. A finished setup also carries its grant
 *  under `conferral`, the field's old name, because a dashboard tab loaded
 *  before an upgrade still reads it. Remove the alias once those tabs are gone. */
export function wireState(state: SetupState) {
  return state.status === "done" ? { ...state, conferral: state.grant } : state;
}

/** The Rome Cloud account of the person this request runs for, when they
 *  signed in through Rome Cloud: a member, or a guardian whose seat is bound
 *  to a Rome Cloud account. A community account's is an account on its
 *  platform, never one of Rome Cloud's. */
export async function requestRomeCloudAccount(): Promise<string | undefined> {
  const actor = await currentSessionActor();
  return actor?.kind === "visitor" || actor?.kind === "guardian" ? actor.accountId : undefined;
}

/**
 * Who is starting a connect and from which chat, for what Rome posts once it
 * is connected. A client names the chat its connect card is in; Rome checks
 * it is that person's when it posts.
 */
export async function originOf(
  chatId: unknown,
): Promise<{ owner: string | null; fromChat?: string }> {
  return {
    owner: await currentChatOwner().catch(() => null),
    ...(typeof chatId === "string" && chatId.trim() ? { fromChat: chatId.trim() } : {}),
  };
}
