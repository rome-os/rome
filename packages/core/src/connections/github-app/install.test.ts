import { describe, expect, it, rs } from "@rstest/core";
import { githubAppInstall } from "./install.js";

const GATEWAY = "https://github.gateway.test";
const INSTALL_URL = "https://github.com/apps/rome-os-dev/installations/new";

function setup(
  options: {
    app?: { status: number; body: unknown };
    installations?: { status: number; body: unknown };
    token?: string | null;
  } = {},
) {
  let clock = 0;
  let token = options.token === undefined ? "ghu_token" : options.token;
  const fetchImpl = rs.fn(async (url: URL | string, _init?: RequestInit) => {
    const answer = String(url).startsWith(GATEWAY)
      ? (options.app ?? { status: 200, body: { slug: "rome-os-dev", installUrl: INSTALL_URL } })
      : (options.installations ?? { status: 200, body: { total_count: 2, installations: [] } });
    return new Response(JSON.stringify(answer.body), { status: answer.status });
  });
  const read = githubAppInstall({
    gatewayUrl: GATEWAY,
    fetchImpl: fetchImpl as unknown as typeof fetch,
    readToken: async () => token,
    now: () => clock,
  });
  const calls = (host: string) =>
    fetchImpl.mock.calls.filter(([url]) => String(url).startsWith(host));
  return {
    read,
    calls,
    tick: (ms: number) => void (clock += ms),
    setToken: (next: string) => void (token = next),
  };
}

describe("githubAppInstall", () => {
  it("names the gateway's install page and counts the installations with the user's token", async () => {
    const { read, calls } = setup();

    expect(await read(true)).toEqual({ url: INSTALL_URL, installations: 2 });

    const [[url, init]] = calls("https://api.github.com");
    expect(String(url)).toBe("https://api.github.com/user/installations?per_page=1");
    expect((init?.headers as Record<string, string>).Authorization).toBe("Bearer ghu_token");
  });

  it("reports no installation as 0, the case the dashboard warns about", async () => {
    const { read } = setup({ installations: { status: 200, body: { total_count: 0 } } });
    expect(await read(true)).toEqual({ url: INSTALL_URL, installations: 0 });
  });

  it("does not ask GitHub when the connection is not working", async () => {
    const { read, calls } = setup();
    expect(await read(false)).toEqual({ url: INSTALL_URL, installations: null });
    expect(calls("https://api.github.com")).toHaveLength(0);
  });

  it("reports the installations unknown when GitHub refuses or there is no token", async () => {
    const refused = setup({ installations: { status: 401, body: { message: "Bad credentials" } } });
    expect((await refused.read(true)).installations).toBeNull();
    const tokenless = setup({ token: null });
    expect((await tokenless.read(true)).installations).toBeNull();
  });

  it("asks the gateway once, and again only a minute after it failed", async () => {
    const ok = setup();
    await ok.read(false);
    ok.tick(10 * 60_000);
    await ok.read(false);
    expect(ok.calls(GATEWAY)).toHaveLength(1);

    const down = setup({ app: { status: 503, body: { error: "github_unavailable" } } });
    expect((await down.read(false)).url).toBeNull();
    await down.read(false);
    expect(down.calls(GATEWAY)).toHaveLength(1);
    down.tick(60_000);
    await down.read(false);
    expect(down.calls(GATEWAY)).toHaveLength(2);
  });

  it("keeps no unanswered count, so the next look asks GitHub again", async () => {
    const { read, calls } = setup({ installations: { status: 502, body: {} } });
    expect((await read(true)).installations).toBeNull();
    await read(true);
    expect(calls("https://api.github.com")).toHaveLength(2);
  });

  it("asks GitHub once for looks that come while it has not answered yet", async () => {
    // The dashboard looks every half second while the count is unknown, more
    // often than a slow GitHub may answer.
    const { read, calls } = setup({ installations: { status: 502, body: {} } });
    const answers = await Promise.all([read(true), read(true), read(true)]);
    expect(answers.map((answer) => answer.installations)).toEqual([null, null, null]);
    expect(calls("https://api.github.com")).toHaveLength(1);
  });

  it("keeps a count 15 seconds for one token, and asks again for a new token", async () => {
    const { read, calls, tick, setToken } = setup();
    await read(true);
    tick(10_000);
    await read(true);
    expect(calls("https://api.github.com")).toHaveLength(1);
    tick(5_000);
    await read(true);
    expect(calls("https://api.github.com")).toHaveLength(2);
    setToken("ghu_renewed");
    await read(true);
    expect(calls("https://api.github.com")).toHaveLength(3);
  });
});
