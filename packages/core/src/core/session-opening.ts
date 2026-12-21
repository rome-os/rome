import type { ThreadContext } from "@rome-os/app-runtime";
import type { ConnectionKindOfChannel } from "../db/repositories/channel-records.js";
import { createLogger } from "../logger.js";
import { sessionKeyChannel } from "./agent-session-key.js";
import type { SessionOpening } from "../agent/index.js";
import { takesWakeUps } from "./wake-up-channels.js";

const log = createLogger("session-opening");

/** The parts of a channel's surface that change how its sessions prompt. */
export interface ChannelSurface {
  /** The next human turn arrives on a surface that renders interactive cards. */
  interactiveCards: boolean;
  /** Prompts carry the stored messages the agent has not seen. */
  promptContext: boolean;
}

/** What the named channel's surface supports, or null for a name no channel has. */
export type ChannelSurfaces = (channel: string) => ChannelSurface | null;

const MESSAGING_CHANNEL_SURFACE: ChannelSurface = {
  interactiveCards: false,
  promptContext: true,
};

/** The surface a channel's talker declares, with an omitted fact read as a
 *  messaging channel's. */
export function talkerChannelSurface(talker: {
  interactiveCards?: boolean;
  promptContext?: boolean;
}): ChannelSurface {
  return {
    interactiveCards: talker.interactiveCards ?? MESSAGING_CHANNEL_SURFACE.interactiveCards,
    promptContext: talker.promptContext ?? MESSAGING_CHANNEL_SURFACE.promptContext,
  };
}

/** A channel's surface. A name no channel has reads as a messaging channel. */
export function surfaceOf(surfaces: ChannelSurfaces, channel: string): ChannelSurface {
  return surfaces(channel) ?? MESSAGING_CHANNEL_SURFACE;
}

export interface SessionOpeningDeps {
  channelSurface: ChannelSurfaces;
  /** The connection kind behind a channel id. When absent, every channel id reads as
   *  its own connection kind, which holds only where no connection kind has a second channel. */
  connectionKindOfChannel?: ConnectionKindOfChannel;
  /** The global git config of the chat with this continuity key, which Rome
   *  rewrites for each turn's author. It never throws: a config it could not
   *  make yet is made, or fails the turn, when the turn names its author.
   *  Absent, the tools read the user's own. */
  gitConfigFor?: (continuityKey: string) => string;
}

/** What an opener states for the session it opens under `continuityKey`. */
export type SessionOpeningFor = (
  continuityKey: string,
  threadContext?: ThreadContext,
) => Promise<
  Required<Pick<SessionOpening, "drawsCards" | "takesWakeUps" | "toolEnv" | "spanAttributes">>
>;

/**
 * What an opener states for a session it opens: whether its conversation
 * shows cards and faces the guardian, and what its tools and spans carry.
 * The opener's thread context names the conversation; an opener without one
 * falls back to the channel the continuity key names.
 */
export function sessionOpeningFor(deps: SessionOpeningDeps): SessionOpeningFor {
  return async (continuityKey, threadContext) => {
    const keyChannel = sessionKeyChannel(continuityKey);
    const openingChannel = threadContext?.channel ?? keyChannel;
    if (keyChannel && openingChannel !== keyChannel && deps.channelSurface(keyChannel) !== null) {
      log.warn("session opener's channel differs from the channel its key names", {
        channelThreadKey: continuityKey,
        openingChannel,
      });
    }
    const gitConfig = deps.gitConfigFor?.(continuityKey);
    return {
      drawsCards:
        !!openingChannel && surfaceOf(deps.channelSurface, openingChannel).interactiveCards,
      takesWakeUps: takesWakeUps(continuityKey, deps.connectionKindOfChannel),
      // ROME_CHANNEL is the channel the session's turns are delivered on.
      // Shell tools such as the Discord CLI read it to act as that channel's
      // account. Set even when undefined, so a value Rome itself inherited
      // never leaks in.
      toolEnv: {
        ROME_CHANNEL: keyChannel,
        ...(gitConfig ? { GIT_CONFIG_GLOBAL: gitConfig } : {}),
      },
      spanAttributes: keyChannel ? { "channel.name": keyChannel } : {},
    };
  };
}
