import { Hono } from "hono";
import { expect, it, rs } from "@rstest/core";
import type { MailboxAnswer } from "../../connections/mailbox.js";
import type { ApiDeps } from "../deps.js";
import { appApiPublicRoutes } from "./app-api.js";

const URL = "/api/app-api/connector/webhook";

function setup(answer: MailboxAnswer = "taken") {
  const receive = rs.fn(async () => answer);
  const app = new Hono().route(
    "/api",
    appApiPublicRoutes({
      githubFormerUrls: { receive },
      appCatalog: { get: () => null },
    } as unknown as ApiDeps),
  );
  return { app, receive };
}
const post = (headers: Record<string, string>) => ({ method: "POST", headers, body: '{"a":1}' });

it("hands a delivery on this Rome's own address to the former GitHub URLs, whole", async () => {
  const { app, receive } = setup();
  const response = await app.request(URL, post({ "X-GitHub-Event": "push", "X-Other": "1" }));
  expect(response.status).toBe(200);
  const [delivery] = receive.mock.calls[0] as unknown as [
    { headers: Record<string, string>; body: Uint8Array },
  ];
  expect(delivery.headers).toMatchObject({ "x-github-event": "push", "x-other": "1" });
  expect(new TextDecoder().decode(delivery.body)).toBe('{"a":1}');
});

it("answers a refused delivery, and one that comes too early, so that GitHub shows each as failed", async () => {
  const statusOf = async (answer: MailboxAnswer) =>
    (await setup(answer).app.request(URL, post({ "X-GitHub-Event": "push" }))).status;
  expect(await statusOf("rejected")).toBe(401);
  expect(await statusOf("not_yet")).toBe(503);
});

it("leaves every other request on the path to the app", async () => {
  const { app, receive } = setup();
  await app.request(URL, post({ "x-rome-composio": "1" }));
  expect(receive).not.toHaveBeenCalled();
});
