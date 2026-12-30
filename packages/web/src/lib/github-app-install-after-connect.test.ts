import { afterEach, describe, expect, it, rs } from "@rstest/core";
import { installPageAfterConnect } from "./github-app-install-after-connect";

const INSTALL_URL = "https://github.com/apps/rome-os/installations/new";
const FAST = { intervalMs: 1, limitMs: 50 };
const LEG = { state: "s-app", handoff: "h-app" };

afterEach(() => {
  rs.restoreAllMocks();
});

const answer = (state: Record<string, unknown>, installPage?: string | null) => ({
  matched: true,
  connectionKind: "github_app",
  state,
  ...(installPage === undefined ? {} : { installPage }),
});
const presenting = answer({ status: "presenting", view: { progress: true } });
const counting = answer({ status: "done", grant: { connectionId: "conn-app" } });
const counted = (page: string | null) =>
  answer({ status: "done", grant: { connectionId: "conn-app" } }, page);

/** Core answering each repeated return leg in turn; the last answer repeats. */
function stubCore(...answers: ReturnType<typeof answer>[]) {
  let reads = 0;
  return rs.spyOn(globalThis, "fetch").mockImplementation(async () => {
    const body = answers[Math.min(reads, answers.length - 1)];
    reads += 1;
    return new Response(JSON.stringify(body), { status: 409 });
  });
}

const after = (returned: unknown) =>
  installPageAfterConnect(LEG, returned as Parameters<typeof installPageAfterConnect>[1], FAST);

describe("installPageAfterConnect", () => {
  it("asks with the return leg alone until core names the install page", async () => {
    const core = stubCore(presenting, counting, counted(INSTALL_URL));
    expect(await after(presenting)).toEqual({ install: INSTALL_URL });
    expect(core.mock.calls.map(([url]) => url)).toEqual(Array(3).fill("/api/setups/return"));
    expect(JSON.parse(String(core.mock.calls[0]?.[1]?.body))).toEqual(LEG);
  });

  it("names none when the account needs none", async () => {
    const core = stubCore(presenting);
    expect(await after(counted(null))).toBeNull();
    expect(core).not.toHaveBeenCalled();
  });

  it("reports a setup that fails while it waits", async () => {
    stubCore(presenting, answer({ status: "failed", reason: "invalid_grant" }));
    expect(await after(presenting)).toEqual({ failed: "invalid_grant" });
  });

  it("names none for a cancelled setup, or when a read fails", async () => {
    stubCore(answer({ status: "cancelled" }));
    expect(await after(presenting)).toBeNull();
    rs.restoreAllMocks();
    rs.spyOn(globalThis, "fetch").mockImplementation(
      async () => new Response("{}", { status: 500 }),
    );
    expect(await after(presenting)).toBeNull();
  });

  it("gives up at the limit, also while a read is still pending", async () => {
    stubCore(counting);
    expect(await after(counting)).toBeNull();
    rs.restoreAllMocks();
    rs.spyOn(globalThis, "fetch").mockImplementation(() => new Promise<Response>(() => {}));
    expect(await after(counting)).toBeNull();
  });
});
