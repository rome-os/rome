// @rstest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "@rstest/core";
import { ConciergeEmptyState } from "./ConciergeEmptyState";

afterEach(() => {
  cleanup();
});

describe("ConciergeEmptyState", () => {
  it("shows a new topic chat's greeting above its working folders, and nothing to pick", () => {
    render(<ConciergeEmptyState greeting={<h1>Greeting</h1>} folders={<p>Folders row</p>} />);
    const greeting = screen.getByRole("heading", { name: "Greeting" });
    const folders = screen.getByText("Folders row");
    expect(
      greeting.compareDocumentPosition(folders) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("shows the main chat's greeting alone, with no folders and no suggestions", () => {
    render(<ConciergeEmptyState greeting={<h1>Greeting</h1>} />);
    expect(screen.getByRole("heading", { name: "Greeting" })).toBeTruthy();
    expect(screen.queryByText("Folders row")).toBeNull();
    expect(screen.queryByRole("region")).toBeNull();
    expect(screen.queryByRole("button")).toBeNull();
  });
});
