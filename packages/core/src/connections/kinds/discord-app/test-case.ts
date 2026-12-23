import { Effect } from "effect";
import { setInstanceTokenInMemory } from "../../../instance/instance-identity.js";
import type { ServiceCase } from "../../../test/connector-services.js";
import { createDiscordAppDescriptor } from "./descriptor.js";
import { romeCloudDiscordApp } from "./worker.js";

const TOKEN = "romeinst_test";

export const discordAppCase: ServiceCase = {
  descriptor: () => {
    setInstanceTokenInMemory(TOKEN);
    return createDiscordAppDescriptor({
      // The tests count the requests of tool calls, so what the connection
      // asks for itself does not go out.
      cloud: {
        ...romeCloudDiscordApp(),
        bindings: () => Effect.succeed({ servers: [], users: [] }),
        disconnect: () => Effect.void,
      },
      depositUrl: async () => null,
      nameOf: async () => undefined,
    });
  },
  account: (which) => ({
    credential: {
      material: { depositKey: `key-${which}`, botId: which, botUsername: `Rome ${which}` },
      expiresAt: "never",
    },
    profile: { botId: which, botUsername: `Rome ${which}` },
    accountId: which,
    name: `Rome ${which}`,
  }),
  secondPrefix: "discord-rome-second",
  call: {
    tool: "call",
    args: { path: "/channels/4/messages", method: "POST", body: { content: "hi" } },
  },
  connectWith: "connect_service",
  answers: () => Response.json({ id: "9" }),
  refusesSignIn: () => Response.json({ error: "invalid_token" }, { status: 401 }),
  // Rome has one Discord bot, and calls it with this Rome's token whichever
  // account it is: no request tells the two of this test apart.
  isFrom: ({ url, headers }) =>
    url.host === "discord.romeos.io" && headers.get("authorization") === `Bearer ${TOKEN}`,
};
