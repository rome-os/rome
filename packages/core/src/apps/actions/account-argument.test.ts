import { defineAction, z } from "@rome-os/app-runtime";
import { expect, it } from "@rstest/core";
import { onAccount } from "./types.js";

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
