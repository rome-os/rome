// @rstest-environment jsdom
import { afterEach, describe, expect, it, rs } from "@rstest/core";
import { installPageAfterConnect } from "./github-app-install-after-connect";
import type { SetupState } from "./setup-api";

const INSTALL_URL = "https://github.com/apps/rome-os/installations/new";
const FAST = { intervalMs: 1, limitMs: 50 };

afterEach(() => {
  rs.restoreAllMocks();
});

const presenting = { status: "presenting", view: { progress: true } } as unknown as SetupState;
const done = (grant: Record<string, unknown>) =>
  ({ status: "done", grant }) as unknown as SetupState;

/** Core answering the setup's polls with `setups` in turn and the connections
 *  with `counts` in turn (each list's last answer repeats). */
function stubCore({
  setups = [],
  counts = [],
  connectionState = "working",
}: {
  setups?: (SetupState | null)[];
  counts?: (number | null)[];
  connectionState?: string;
}) {
  let setupReads = 0;
  let connectionReads = 0;
  const fetchMock = rs.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = typeof input === "string" ? input : (input as Request).url;
    if (url.includes("/api/setups/")) {
      const state = setups[Math.min(setupReads, setups.length - 1)];
      setupReads += 1;
      if (!state) return new Response("{}", { status: 404 });
      return new Response(JSON.stringify({ state }), { status: 200 });
    }
    const count = counts[Math.min(connectionReads, counts.length - 1)];
    connectionReads += 1;
    return new Response(
      JSON.stringify({
        connections: [
          { id: "conn-other", connectionKind: "github", state: "working" },
          {
            id: "conn-app",
            connectionKind: "github_app",
            state: connectionState,
            install: { url: INSTALL_URL, installations: count, accounts: null },
          },
        ],
      }),
      { status: 200 },
    );
  });
  return {
    fetchMock,
    connectionReads: () => connectionReads,
  };
}

describe("installPageAfterConnect", () => {
  it("waits for the setup to finish and the count to arrive, then names the install page", async () => {
    const core = stubCore({
      setups: [presenting, done({ connectionId: "conn-app" })],
      counts: [null, null, 0],
    });
    expect(await installPageAfterConnect("setup-1", presenting, FAST)).toEqual({
      install: INSTALL_URL,
    });
    expect(core.connectionReads()).toBe(3);
  });

  it("names none when the account reaches an installation", async () => {
    stubCore({ counts: [1] });
    expect(await installPageAfterConnect("setup-1", done({ connectionId: "conn-app" }), FAST)).toBe(
      null,
    );
  });

  it("names none when the count is still unknown at the limit", async () => {
    const core = stubCore({ counts: [null] });
    expect(
      await installPageAfterConnect("setup-1", done({ connectionId: "conn-app" }), FAST),
    ).toBeNull();
    expect(core.connectionReads()).toBeGreaterThan(1);
  });

  it("reports a setup that fails while it waits", async () => {
    stubCore({
      setups: [presenting, { status: "failed", reason: "invalid_grant" } as unknown as SetupState],
      counts: [0],
    });
    expect(await installPageAfterConnect("setup-1", presenting, FAST)).toEqual({
      failed: "invalid_grant",
    });
  });

  it("names none for a setup that ended another connection, was cancelled, or core no longer knows", async () => {
    stubCore({ counts: [0] });
    expect(
      await installPageAfterConnect(
        "setup-1",
        done({ connectionId: "conn-app", ended: "conn-old" }),
        FAST,
      ),
    ).toBeNull();
    rs.restoreAllMocks();

    stubCore({ setups: [{ status: "cancelled" } as unknown as SetupState], counts: [0] });
    expect(await installPageAfterConnect("setup-1", presenting, FAST)).toBeNull();
    rs.restoreAllMocks();

    stubCore({ setups: [null], counts: [0] });
    expect(await installPageAfterConnect("setup-1", presenting, FAST)).toBeNull();
  });

  it("gives up at the limit while a read is still pending", async () => {
    rs.spyOn(globalThis, "fetch").mockImplementation(() => new Promise<Response>(() => {}));
    const started = Date.now();
    expect(
      await installPageAfterConnect("setup-1", done({ connectionId: "conn-app" }), FAST),
    ).toBeNull();
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it("waits for the connection to work before trusting its count", async () => {
    stubCore({ counts: [0], connectionState: "broken" });
    expect(
      await installPageAfterConnect("setup-1", done({ connectionId: "conn-app" }), FAST),
    ).toBeNull();
  });

  it("names none when the connections cannot be read", async () => {
    rs.spyOn(globalThis, "fetch").mockImplementation(
      async () => new Response("{}", { status: 500 }),
    );
    expect(
      await installPageAfterConnect("setup-1", done({ connectionId: "conn-app" }), FAST),
    ).toBeNull();
  });
});
