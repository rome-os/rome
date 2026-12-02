// @rstest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, rs } from "@rstest/core";
import i18n from "@/i18n";
import { ConciergeEmptyState } from "./ConciergeEmptyState";

beforeAll(async () => {
  await i18n.changeLanguage("en");
});

afterAll(async () => {
  await i18n.changeLanguage("en");
});

afterEach(() => {
  cleanup();
  rs.restoreAllMocks();
});

describe("ConciergeEmptyState", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
  });

  it("offers three short suggestions at once, with no request, and hands over the picked one's full message", async () => {
    const fetchSpy = rs.spyOn(globalThis, "fetch");
    const onStart = rs.fn();
    render(<ConciergeEmptyState onStart={onStart} />);
    const region = screen.getByRole("region", { name: "Suggestions" });
    // Only the suggestions: no title, description, link or icon.
    expect(region.textContent).toBe(
      "Keep my bills and errands hereTrack my work and meetingsPlan next month's trip",
    );
    expect(screen.queryByRole("link")).toBeNull();
    expect(region.querySelector("svg")).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Track my work and meetings" }));
    expect(onStart).toHaveBeenCalledWith("Track my work here: project progress, PRs and meetings");
  });

  it("offers none without suggestions, and shows the working folders it is given", () => {
    render(
      <ConciergeEmptyState onStart={() => {}} suggestions={false} folders={<p>Folders row</p>} />,
    );
    expect(screen.queryByRole("region", { name: "Suggestions" })).toBeNull();
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.getByText("Folders row")).toBeTruthy();
  });

  it("shows a topic draft's greeting above its working folders", () => {
    render(
      <ConciergeEmptyState
        onStart={() => {}}
        suggestions={false}
        greeting={<h1>Greeting</h1>}
        folders={<p>Folders row</p>}
      />,
    );
    const greeting = screen.getByRole("heading", { name: "Greeting" });
    const folders = screen.getByText("Folders row");
    expect(
      greeting.compareDocumentPosition(folders) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("offers them in the guardian's language", async () => {
    await i18n.changeLanguage("zh-CN");
    const onStart = rs.fn();
    render(<ConciergeEmptyState onStart={onStart} />);
    expect(screen.getByRole("region", { name: "建议" })).toBeTruthy();
    expect(screen.getAllByRole("button").map((button) => button.textContent)).toEqual([
      "账单和杂事放这里",
      "跟进工作和会议",
      "规划下个月的旅行",
    ]);
    await userEvent.click(screen.getByRole("button", { name: "规划下个月的旅行" }));
    expect(onStart).toHaveBeenCalledWith("帮我规划下个月的旅行，相关的事都放在这里");
    await i18n.changeLanguage("en");
  });
});
