import { describe, expect, it, rs } from "@rstest/core";
import { Effect } from "effect";
import { RomeCloudUnavailable, SlackRefused } from "./errors.js";

const run = Effect.runPromise;

rs.mock("../../../instance/instance-identity.js", () => ({
  cloudBearer: async () => "instance-jwt",
}));
rs.mock("../../../instance/rome-cloud-origin.js", () => ({
  getRomeCloudOrigin: () => "https://cloud.test",
}));

const { romeCloudSlackApp } = await import("./rome-cloud.js");

const WORKER = "https://slack.test";

function answering(status: number, body: unknown) {
  const calls: Array<{ url: string; method: string; auth: string | null; body: unknown }> = [];
  const fetchImpl = (async (url: URL, init: RequestInit) => {
    calls.push({
      url: url.toString(),
      method: String(init.method),
      auth: new Headers(init.headers).get("authorization"),
      body: init.body ? JSON.parse(String(init.body)) : undefined,
    });
    return Response.json(body, { status });
  }) as unknown as typeof fetch;
  return { cloud: romeCloudSlackApp(WORKER, fetchImpl), calls };
}

const WORKSPACE = {
  teamId: "T_A",
  teamName: "Acme",
  botUserId: "U_BOT",
  installerUserId: "U_GUARDIAN",
  boundAt: 1700000000000,
  installationId: "inst-a",
};

describe("the Slack gateway Worker and Rome Cloud, as the instance calls them", () => {
  it("connects with the instance's token and the mailbox's address, and lists the workspaces held", async () => {
    const { cloud, calls } = answering(200, { depositKey: "k", workspaces: [WORKSPACE] });
    expect(await run(cloud.connect("https://ingest.test/h/abc.sig"))).toEqual({
      depositKey: "k",
      workspaces: [WORKSPACE],
    });
    expect(calls).toEqual([
      {
        url: `${WORKER}/v1/connect`,
        method: "POST",
        auth: "Bearer instance-jwt",
        body: { depositUrl: "https://ingest.test/h/abc.sig" },
      },
    ]);
  });

  it("drops a listed workspace with no team or bot, and an installation id that is no string", async () => {
    const { cloud } = answering(200, {
      workspaces: [
        WORKSPACE,
        { ...WORKSPACE, teamId: "T_C", installationId: null },
        { teamId: "T_B" },
        { botUserId: "U" },
        null,
      ],
    });
    const { installationId: _none, ...unnamed } = WORKSPACE;
    expect(await run(cloud.workspaces())).toEqual([WORKSPACE, { ...unnamed, teamId: "T_C" }]);
  });

  it("disconnects with DELETE on the same address", async () => {
    const { cloud, calls } = answering(200, { released: 1 });
    await run(cloud.disconnect());
    expect(calls).toMatchObject([{ url: `${WORKER}/v1/connect`, method: "DELETE" }]);
  });

  it("lets go of one workspace with DELETE on its address", async () => {
    const { cloud, calls } = answering(200, { released: ["T_A"] });
    await run(cloud.release("T_A"));
    expect(calls).toMatchObject([{ url: `${WORKER}/v1/workspaces/T_A`, method: "DELETE" }]);
  });

  it("asks Rome Cloud for Slack's approve link, and refuses one that is not Slack's", async () => {
    const { cloud, calls } = answering(200, { url: "https://slack.com/oauth/v2/authorize?x=1" });
    expect(await run(cloud.installUrl())).toBe("https://slack.com/oauth/v2/authorize?x=1");
    expect(calls).toMatchObject([
      { url: "https://cloud.test/api/instance/slack/install-url", method: "POST" },
    ]);
    await expect(
      run(answering(200, { url: "https://evil.test/oauth" }).cloud.installUrl()),
    ).rejects.toMatchObject({ code: "invalid_response" });
  });

  it("names the person who pressed Connect, so only they finish at Slack", async () => {
    const { cloud, calls } = answering(200, { url: "https://slack.com/oauth/v2/authorize?x=1" });
    await run(cloud.installUrl("acct-member"));
    expect(calls).toMatchObject([
      {
        url: "https://cloud.test/api/instance/slack/install-url",
        body: { byAccountId: "acct-member" },
      },
    ]);
    const unnamed = answering(200, { url: "https://slack.com/oauth/v2/authorize?x=1" });
    await run(unnamed.cloud.installUrl());
    expect(unnamed.calls[0]?.body).toBeUndefined();
  });

  it("asks Rome Cloud for the link that connects one person's account in one workspace", async () => {
    const page = "https://slack.com/openid/connect/authorize?x=1";
    const { cloud, calls } = answering(200, { url: page });
    expect(
      await run(
        cloud.accountLinkUrl({ personId: "person-1", teamId: "T1", byAccountId: "acct-mei" }),
      ),
    ).toBe(page);
    expect(calls).toMatchObject([
      {
        url: "https://cloud.test/api/instance/slack/link-url",
        method: "POST",
        body: { personId: "person-1", teamId: "T1", byAccountId: "acct-mei" },
      },
    ]);
    await expect(
      run(
        answering(200, { url: "https://evil.test/openid" }).cloud.accountLinkUrl({
          personId: "person-1",
          teamId: "T1",
        }),
      ),
    ).rejects.toMatchObject({ code: "invalid_response" });
  });

  it("words each refusal for the guardian, and tells a refused token apart", async () => {
    const refused = await run(
      Effect.flip(
        answering(401, { error: "unauthorized" }).cloud.connect("https://ingest.test/h/a.b"),
      ),
    );
    expect(refused).toBeInstanceOf(RomeCloudUnavailable);
    const bad = await run(
      Effect.flip(
        answering(400, { error: "invalid_deposit_url" }).cloud.connect("https://ingest.test/h/a.b"),
      ),
    );
    expect(bad).toBeInstanceOf(SlackRefused);
    expect(bad.message).toBe("Rome can't receive Slack messages yet. Try again in a minute.");
  });
});
