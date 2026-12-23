import { checkWidgetUi } from "@rome-os/app-runtime";
import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";
import { connectCardToolOutput } from "../connections/connect-card.js";
import {
  connectCardRequest,
  connectCardUiFromProps,
  type ConnectServiceSources,
  parseConnectServiceInput,
} from "./connect-service-tool.js";

/** What `connect_service` hands back for `kind`, where a card shows or not. */
async function toolOutput(
  kind: string,
  widgetsShow: boolean,
  sources: ConnectServiceSources = {},
): Promise<unknown> {
  const request = await connectCardRequest({ kind }, sources);
  if (request.status === "refused") throw new Error(request.error);
  return connectCardToolOutput(request, widgetsShow);
}

describe("connect_service for a kind Rome connects itself", () => {
  // Where Rome Cloud is set up, as on a provisioned instance.
  beforeEach(() => {
    rs.stubEnv("PANTHEON_BASE_ORIGIN", "https://cloud.example");
  });
  afterEach(() => {
    rs.unstubAllEnvs();
  });

  it("shows a card every reader can draw, which the agent waits on", async () => {
    expect(await toolOutput("github", true)).toMatchObject({
      pendingInteraction: true,
      appId: "core",
      render: { componentId: "connect-card", props: { kind: "github_app" }, builtin: true },
    });
    const ui = connectCardUiFromProps({ kind: "github" });
    expect(ui && checkWidgetUi(ui)).toEqual([]);
  });

  it("asks the model to send the guardian to Settings where no card shows", async () => {
    expect(await toolOutput("github", false)).toContain("Settings › Connections");
  });

  it("says why instead of showing a card whose Connect could only fail", async () => {
    rs.stubEnv("PANTHEON_BASE_ORIGIN", "");
    rs.stubEnv("PANTHEON_DOMAIN", "");
    const output = await toolOutput("github", true);
    expect(typeof output).toBe("string");
    expect(output).toContain("Settings › Connections");
  });

  it("connects GitHub through the GitHub App when it is offered, unless GitHub's OAuth app is connected", async () => {
    const kindShown = async (sources: ConnectServiceSources) =>
      ((await toolOutput("github", true, sources)) as { render: { props: { kind: string } } })
        .render.props.kind;

    expect(await kindShown({ connected: () => false })).toBe("github_app");
    expect(await kindShown({ connected: (kind) => kind === "github" })).toBe("github");
    // A Rome Cloud with no GitHub App set up turns it off: the OAuth card is back.
    rs.stubEnv("SHOW_GITHUB_APP_OAUTH", "false");
    expect(await kindShown({ connected: () => false })).toBe("github");
  });

  it("names the GitHub App's card GitHub, as Settings does", async () => {
    rs.stubEnv("SHOW_GITHUB_APP_OAUTH", "true");
    const ui = connectCardUiFromProps({ kind: "github_app" });
    expect(JSON.stringify(ui)).toContain('"text":"Connect GitHub"');
    expect(JSON.stringify(ui)).not.toContain("by repository");
    const noCard = await toolOutput("github_app", false);
    expect(noCard).toContain("connect GitHub in Settings › Connections");
  });

  it("refuses a kind Rome does not connect itself", () => {
    expect(parseConnectServiceInput({ kind: "notion" })).toMatchObject({ ok: false });
    expect(parseConnectServiceInput({ kind: "github" })).toEqual({ ok: true, kind: "github" });
  });

  it("takes a kind by its card's name or its connector toolkit, in any case", () => {
    rs.stubEnv("SHOW_MICROSOFT_OAUTH", "1");
    expect(parseConnectServiceInput({ kind: "Outlook" })).toEqual({ ok: true, kind: "microsoft" });
    expect(parseConnectServiceInput({ kind: "outlook" })).toEqual({ ok: true, kind: "microsoft" });
    // GitHub's two connections share the name: the card picks one.
    expect(parseConnectServiceInput({ kind: "GitHub" })).toEqual({ ok: true, kind: "github" });
    expect(parseConnectServiceInput({ kind: "github_app" })).toEqual({
      ok: true,
      kind: "github_app",
    });
    // A toolkit for a kind this Rome does not offer names nothing.
    rs.stubEnv("SHOW_GOOGLE_OAUTH", "");
    expect(parseConnectServiceInput({ kind: "gmail" })).toMatchObject({ ok: false });
  });
});
