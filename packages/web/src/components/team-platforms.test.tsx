// @rstest-environment jsdom
import { afterEach, beforeAll, describe, expect, it } from "@rstest/core";
import { cleanup, render, screen } from "@testing-library/react";
import i18n from "@/i18n";
import { PlatformPanels } from "@/components/team-platforms";

beforeAll(async () => {
  await i18n.changeLanguage("en");
});

afterEach(cleanup);

describe("one person's account panels on Settings → Team", () => {
  it("offers more platforms after the person's own panels, and none after someone else's", () => {
    render(<PlatformPanels mine>{null}</PlatformPanels>);
    expect(screen.getByRole("button", { name: /Connect more platforms/ })).toBeTruthy();
    cleanup();
    render(<PlatformPanels mine={false}>{null}</PlatformPanels>);
    expect(screen.queryByRole("button")).toBeNull();
  });
});
