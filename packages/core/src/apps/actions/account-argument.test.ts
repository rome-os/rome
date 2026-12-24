import {
  type ActionConfig,
  type AppActionRuntimeDeps,
  type ChannelsService,
  defineAction,
  z,
} from "@rome-os/app-runtime";
import { expect, it } from "@rstest/core";
import { accountArgumentMissing, withAccountArgument } from "./account-argument.js";
import { onAccount } from "./types.js";
import { createAction as subscribeToGithub } from "../../../../../rome_apps/connector/src/actions/connector-github-subscribe/index.js";
import { createAction as unsubscribeFromGithub } from "../../../../../rome_apps/connector/src/actions/connector-github-unsubscribe/index.js";
import { createAction as fetchChannelHistory } from "../../../../../rome_apps/system/src/actions/fetch-channel-history/index.js";
import { createSendMessageAction } from "../../../../../rome_apps/system/src/actions/send-message/index.js";

it("tells a call that names the account beside the arguments to put it among them", async () => {
  const request = defineAction({
    config: {
      name: "relay:request",
      type: "custom",
      description: "Calls a service.",
      complexity: "simple",
      speed: "fast",
      reliability: "high",
      sideEffects: "write",
    },
    schema: z.object({
      toolkit: z.string(),
      account: z.string().optional().meta({ "x-account-of": "toolkit" }),
    }),
    execute: async () => ({ status: "ok" }),
  });

  expect(await onAccount(request, "yu").execute({ toolkit: "forge" })).toEqual({
    status: "error",
    error: expect.stringMatching(/among its arguments, as account/),
  });
});

it("keeps a saved GitHub subscription on the only account", () => {
  const deps = {} as AppActionRuntimeDeps;
  const config = {} as ActionConfig;
  const args = { repo: "acme/web" };
  for (const { inputSchema } of [
    subscribeToGithub(config, deps),
    unsubscribeFromGithub(config, deps),
  ]) {
    const only = (service: string) => ({ ofService: { service, account: "octocat" } });
    expect(withAccountArgument(inputSchema, args, only("github"))).toEqual({
      ...args,
      account: "octocat",
    });
    expect(withAccountArgument(inputSchema, args, only("slack"))).toBeUndefined();
    expect(accountArgumentMissing(inputSchema, args, () => ["octocat", "mona"])).toContain(
      "octocat, mona",
    );
  }
});

it("keeps a saved send and a saved read of messages on the only account's channel", () => {
  const config = {} as ActionConfig;
  const channelsService = {} as ChannelsService;
  for (const { inputSchema } of [
    createSendMessageAction(config, channelsService),
    fetchChannelHistory(config, { channelsService }),
  ]) {
    expect(
      withAccountArgument(
        inputSchema,
        { platform: "whatsapp", threadId: "ada" },
        { onPlatform: { platform: "whatsapp", channel: "whatsapp" } },
      ),
    ).toEqual({ channel: "whatsapp", threadId: "ada" });
  }
});
