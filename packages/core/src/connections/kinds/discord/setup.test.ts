import { describe, expect, it, rs } from "@rstest/core";
import { SetupSession } from "../../setup/session.js";
import type { SetupGrant } from "../../setup/types.js";
import { makeDiscordSetup } from "./descriptor.js";

/** Rome has the bot 42 on the connection the setups below fix. */
const connectedBots = () => [{ connectionId: "c1", botId: "42" }];

describe("discord credential setup", () => {
  it("grants validated credentials without consuming inbound messages or mapping an account", async () => {
    const probeBotIdentity = rs.fn(async () => ({ botId: "42", botUsername: "rome_bot" }));
    const commit = rs.fn(async (_value: SetupGrant) => {});
    const session = new SetupSession({
      fn: makeDiscordSetup({ probeBotIdentity, connectedBots }),
      connectionId: "c1",
      commit,
    });
    await session.started();
    expect(session.state.status).toBe("awaiting-input");
    await session.provideInput({ token: "good-token" });
    await rs.waitFor(() => expect(session.state.status).toBe("done"));
    expect(probeBotIdentity).toHaveBeenCalledWith("good-token", expect.anything());
    expect(commit).toHaveBeenCalledTimes(1);
    expect(commit.mock.calls[0][0]).toMatchObject({
      credential: { material: { token: "good-token" } },
    });
    expect(commit.mock.calls[0][0]).not.toHaveProperty("connectedBy");
  });

  it("keeps its steps in a dialog that leaves out how-to copy, Message Content Intent among them", async () => {
    const probeBotIdentity = rs.fn(async () => ({ botId: "42", botUsername: "rome_bot" }));
    const session = new SetupSession({
      fn: makeDiscordSetup({ probeBotIdentity, connectedBots }),
      connectionId: "c1",
      commit: async () => {},
    });
    await session.started();
    const state = session.state;
    if (state.status !== "awaiting-input") throw new Error(`unexpected ${state.status}`);
    expect(state.form.stepsNeeded).toBe(true);
    expect(state.form.steps?.some((step) => step.text.includes("Message Content Intent"))).toBe(
      true,
    );
  });

  it("re-prompts a refused token and allows retry", async () => {
    const probeBotIdentity = rs.fn(async (token: string) => {
      if (token === "bad") throw new Error("Invalid token");
      return { botId: "42", botUsername: "rome_bot" };
    });
    const commit = rs.fn(async (_value: SetupGrant) => {});
    const session = new SetupSession({
      fn: makeDiscordSetup({ probeBotIdentity, connectedBots }),
      connectionId: "c1",
      commit,
    });
    await session.started();
    await session.provideInput({ token: "bad" });
    expect(session.state.status).toBe("awaiting-input");
    expect(commit).not.toHaveBeenCalled();
    await session.provideInput({ token: "good" });
    await rs.waitFor(() => expect(session.state.status).toBe("done"));
  });

  it("cancels an in-flight probe without writing credentials", async () => {
    const probeBotIdentity = rs.fn(
      (_token: string, signal?: AbortSignal) =>
        new Promise<{ botId: string; botUsername: string }>((_resolve, reject) => {
          signal!.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        }),
    );
    const commit = rs.fn(async (_value: SetupGrant) => {});
    const session = new SetupSession({
      fn: makeDiscordSetup({ probeBotIdentity, connectedBots }),
      connectionId: "c1",
      commit,
    });
    await session.started();
    const input = session.provideInput({ token: "good" });
    await rs.waitFor(() => expect(probeBotIdentity).toHaveBeenCalled());
    await session.cancel();
    await input;
    expect(commit).not.toHaveBeenCalled();
  });

  it("connects no new bot: neither from Connect nor by signing in to another one", async () => {
    const probeBotIdentity = rs.fn(async () => ({ botId: "7", botUsername: "other_bot" }));
    const commit = rs.fn(async (_value: SetupGrant) => {});
    const fn = makeDiscordSetup({ probeBotIdentity, connectedBots });
    const refused = {
      status: "failed",
      reason: "Discord (legacy) is deprecated, so Rome connects no new one.",
    };

    const connect = new SetupSession({ fn, commit });
    await connect.started();
    expect(connect.state).toEqual(refused);

    const fix = new SetupSession({ fn, commit, connectionId: "c1" });
    await fix.started();
    await fix.provideInput({ token: "other-token" });
    await rs.waitFor(() => expect(fix.state).toEqual(refused));
    expect(commit).not.toHaveBeenCalled();
  });

  it("signs in to a connection that never recorded its bot", async () => {
    const commit = rs.fn(async (_value: SetupGrant) => {});
    const session = new SetupSession({
      fn: makeDiscordSetup({
        probeBotIdentity: async () => ({ botId: "42", botUsername: "rome_bot" }),
        connectedBots: () => [{ connectionId: "c1" }],
      }),
      commit,
      connectionId: "c1",
    });
    await session.started();
    await session.provideInput({ token: "good-token" });
    await rs.waitFor(() => expect(session.state.status).toBe("done"));
    expect(commit).toHaveBeenCalledTimes(1);
  });
});
