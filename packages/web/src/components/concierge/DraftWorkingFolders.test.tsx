// @rstest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, describe, expect, it, rs } from "@rstest/core";
import type { ChatLocations } from "@/lib/chat-types";
import i18n from "@/i18n";
import { DraftWorkingFolders } from "./DraftWorkingFolders";

const locations: { data: ChatLocations | undefined } = { data: undefined };

rs.mock("@/hooks/use-chat-locations", () => ({
  useChatLocations: () => ({
    query: { data: locations.data, isPending: false, error: null },
    addProject: () => {},
  }),
}));

const catalog = (names: string[]): ChatLocations => ({
  projects: {
    rootPath: "/projects",
    defaultPath: "/projects/default",
    projects: names.map((name) => ({ name, displayName: name, path: `/projects/${name}` })),
  } as ChatLocations["projects"],
  devices: [],
});

beforeAll(async () => {
  await i18n.changeLanguage("en");
});

afterEach(() => {
  cleanup();
  locations.data = undefined;
});

describe("DraftWorkingFolders", () => {
  it("opens on Create project when there is no place to pick but the default project", async () => {
    locations.data = catalog(["default"]);
    const fetchSpy = rs
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(
        Response.json({ name: "launch", path: "/projects/launch" }, { status: 201 }),
      );
    const onChange = rs.fn();
    const user = userEvent.setup();
    render(<DraftWorkingFolders folders={[]} onChange={onChange} />);
    await user.click(screen.getByRole("button", { name: "Add working folder" }));
    expect(await screen.findByText("No projects yet.")).toBeTruthy();
    await user.type(await screen.findByPlaceholderText("New project name"), "launch{Enter}");
    await screen.findByRole("group", { name: "Topic working folders" });
    expect(onChange).toHaveBeenCalledWith([{ kind: "project", path: "launch" }]);
    fetchSpy.mockRestore();
  });

  it("opens on the list when there is a project to pick", async () => {
    locations.data = catalog(["default", "rome"]);
    const user = userEvent.setup();
    render(<DraftWorkingFolders folders={[]} onChange={() => {}} />);
    await user.click(screen.getByRole("button", { name: "Add working folder" }));
    expect(await screen.findByText("Create project")).toBeTruthy();
    expect(screen.queryByPlaceholderText("New project name")).toBeNull();
  });

  it("lists the picked folders by name, the device as a tag, each removable, with a way to add one", async () => {
    locations.data = catalog(["default", "rome"]);
    const onChange = rs.fn();
    const rome = { kind: "project" as const, path: "rome" };
    const mac = {
      kind: "device" as const,
      deviceId: "mac-1",
      deviceName: "MacBook",
      platform: null,
      path: "/Users/ray/code/site",
    };
    render(<DraftWorkingFolders folders={[rome, mac]} onChange={onChange} />);
    const row = screen.getByRole("group", { name: "Topic working folders" });
    // No visible label in front of the chips: the group's name is for screen readers.
    expect(row.textContent?.startsWith("rome")).toBe(true);
    expect(row.querySelector("[data-device-tag]")?.textContent).toBe("MacBook");
    expect(screen.getByRole("button", { name: "Remove site · MacBook" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Add working folder" })).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Remove rome" }));
    expect(onChange).toHaveBeenCalledWith([mac]);
  });

  it("creates a project from the picker and adds it as a working folder", async () => {
    locations.data = catalog(["default", "rome"]);
    const fetchSpy = rs
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(
        Response.json({ name: "launch", path: "/projects/launch" }, { status: 201 }),
      );
    const onChange = rs.fn();
    const user = userEvent.setup();
    render(<DraftWorkingFolders folders={[]} onChange={onChange} />);
    await user.click(screen.getByRole("button", { name: "Add working folder" }));
    await user.click(await screen.findByText("Create project"));
    await user.type(screen.getByPlaceholderText("New project name"), "launch{Enter}");
    await screen.findByRole("group", { name: "Topic working folders" });
    expect(fetchSpy).toHaveBeenCalledWith("/api/chat/projects", expect.anything());
    expect(onChange).toHaveBeenCalledWith([{ kind: "project", path: "launch" }]);
    fetchSpy.mockRestore();
  });

  it("cannot change while the first send starts the chat with them", () => {
    locations.data = catalog(["default", "rome"]);
    render(
      <DraftWorkingFolders
        folders={[{ kind: "project", path: "rome" }]}
        onChange={() => {}}
        disabled
      />,
    );
    expect(screen.queryByRole("button", { name: "Remove rome" })).toBeNull();
    expect(
      (screen.getByRole("button", { name: "Add working folder" }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });
});
