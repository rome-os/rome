// @rstest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, rs } from "@rstest/core";
import i18n from "@/i18n";
import type { ReasoningEffort } from "@/lib/chat-types";
import { ReasoningEffortMenu } from "./ReasoningEffortMenu";

beforeAll(async () => {
  await i18n.changeLanguage("en");
});

afterEach(cleanup);

describe("ReasoningEffortMenu", () => {
  it("shows an effort it does not know as Think, the default, not by its place in the list", () => {
    render(
      <ReasoningEffortMenu
        open={false}
        onOpenChange={rs.fn()}
        value={"max" as ReasoningEffort}
        onChange={rs.fn()}
        disabled={false}
      />,
    );
    expect(screen.getByRole("button", { name: "Reasoning effort" }).textContent).toBe("Think");
  });
});
