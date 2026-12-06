import { describe, expect, it } from "@rstest/core";
import { withConnectCardMarks } from "./connect-card-marks.js";

const message = (parts: unknown[]) => ({ id: "m", content: JSON.stringify(parts) });

describe("withConnectCardMarks", () => {
  it("fills the files of a card saved with only its mark's id", () => {
    const [filled] = withConnectCardMarks([
      message([
        { type: "text", text: "hi" },
        { type: "connect_card", service: "github", label: "GitHub", icon: "brand:github" },
      ]),
    ]);
    const card = JSON.parse(filled!.content)[1];
    expect(card.iconUrl).toMatch(/^\/service-icons\/brand-github\.png\?v=/);
    expect(card.iconDarkUrl).toMatch(/^\/service-icons\/brand-github-dark\.png\?v=/);
  });

  it("draws a Slack bot with Slack's mark", () => {
    const [filled] = withConnectCardMarks([
      message([
        { type: "connect_card", service: "slack_bot", label: "Slack", icon: "brand:slack_bot" },
      ]),
    ]);
    expect(JSON.parse(filled!.content)[0].iconUrl).toMatch(/^\/service-icons\/brand-slack\.png/);
  });

  it("leaves a card with files, one with no known mark, and other messages as they are", () => {
    const written = message([
      { type: "connect_card", service: "x", icon: "brand:github", iconUrl: null },
    ]);
    const unknown = message([{ type: "connect_card", service: "x", icon: "brand:nothing" }]);
    const plain = message([{ type: "text", text: "connect_card" }]);
    const broken = { id: "b", content: '{"connect_card"' };
    const out = withConnectCardMarks([written, unknown, plain, broken]);
    expect(out[0]).toBe(written);
    expect(out[1]).toBe(unknown);
    expect(out[2]).toBe(plain);
    expect(out[3]).toBe(broken);
  });
});
