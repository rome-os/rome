import { Effect } from "effect";
import type { ServiceCase } from "../../../test/connector-services.js";
import { makeSlackAppDescriptor } from "./descriptor.js";
import { fakeSlackCloud } from "./test-fakes.js";
import { createSlackAppWebApi, SLACK_TEAM_HEADER } from "./web-api.js";

const workspace = (which: "first" | "second") => ({
  teamId: `T_${which.toUpperCase()}`,
  botUserId: "U_BOT",
  workspaceName: which,
});

export const slackCase: ServiceCase = {
  descriptor: () =>
    makeSlackAppDescriptor({
      readBack: async () => {},
      api: createSlackAppWebApi("https://slack.test", { bearer: async () => "instance-token" }),
      cloud: fakeSlackCloud(
        (["first", "second"] as const).map((which) => {
          const { workspaceName: teamName, ...ids } = workspace(which);
          return { ...ids, teamName, boundAt: 1 };
        }),
        { disconnect: () => Effect.void },
      ),
      depositUrl: async () => null,
    }),
  account: (which) => {
    const { teamId, botUserId, workspaceName } = workspace(which);
    return {
      credential: { material: { teamId, botUserId, depositKey: "key" }, expiresAt: "never" },
      profile: { teamId, botUserId, workspaceName },
      accountId: `${teamId}/${botUserId}`,
      name: `Rome (${which})`,
    };
  },
  secondPrefix: "slack-rome-second",
  call: { tool: "send_message", args: { channel: "C1", text: "hi" } },
  connectWith: "settings",
  answers: () => Response.json({ ok: true, ts: "1700000000.000100" }),
  refusesSignIn: () => Response.json({ ok: false, error: "token_revoked" }),
  isFrom: ({ url, headers }, which) =>
    url.pathname === "/v1/slack/chat.postMessage" &&
    headers.get(SLACK_TEAM_HEADER) === workspace(which).teamId,
};
