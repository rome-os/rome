// @rstest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeAll, describe, expect, it, rs } from "@rstest/core";
import i18n from "@/i18n";
import { VoiceTermsRow } from "./voice-terms-row";

beforeAll(async () => {
  await i18n.changeLanguage("en");
});

afterEach(() => {
  cleanup();
  rs.restoreAllMocks();
});

function Where() {
  return <p data-testid="where">{useLocation().pathname}</p>;
}

/** Stands in for the voice terms route, and records what the row asked of it. */
function serve(initial: { send: boolean; exists: boolean }, saveStatus = 200) {
  const calls: Array<{ method: string; body: unknown }> = [];
  let setting = initial;
  rs.spyOn(globalThis, "fetch").mockImplementation((async (
    input: RequestInfo | URL,
    init?: RequestInit,
  ) => {
    const path = new URL(String(input), "http://rome.test").pathname;
    if (path !== "/api/voice-input/terms") return Response.json({}, { status: 404 });
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push({ method, body });
    if (method === "PUT") {
      if (saveStatus !== 200)
        return Response.json({ error: "voice-terms.md is broken" }, { status: saveStatus });
      // Edit's create keeps a file that is already there.
      setting = "create" in body ? { ...setting, exists: true } : { send: body.send, exists: true };
    }
    return Response.json(setting);
  }) as typeof fetch);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/settings/advanced"]}>
        <Routes>
          <Route path="*" element={<VoiceTermsRow />} />
        </Routes>
        <Where />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return calls;
}

const toggle = () => screen.getByRole("switch", { name: "Use voice terms" });

describe("the voice terms row in Settings", () => {
  it("shows the list on by default and turns it off", async () => {
    const calls = serve({ send: true, exists: false });
    const user = userEvent.setup();
    await waitFor(() => expect(toggle().hasAttribute("disabled")).toBe(false));
    expect(toggle().getAttribute("aria-checked")).toBe("true");
    await user.click(toggle());
    await waitFor(() => expect(toggle().getAttribute("aria-checked")).toBe("false"));
    expect(calls).toContainEqual({ method: "PUT", body: { send: false } });
  });

  it("creates a missing file, on, before Edit opens it in Memory", async () => {
    const calls = serve({ send: true, exists: false });
    const user = userEvent.setup();
    const edit = screen.getByRole("button", { name: "Edit voice terms" });
    await waitFor(() => expect(edit.hasAttribute("disabled")).toBe(false));
    await user.click(edit);
    await waitFor(() =>
      expect(screen.getByTestId("where").textContent).toBe("/memory/voice-terms.md"),
    );
    expect(calls).toContainEqual({ method: "PUT", body: { create: true } });
  });

  it("keeps the list off when another tab made the file before Edit", async () => {
    const calls = serve({ send: true, exists: false });
    const user = userEvent.setup();
    const edit = screen.getByRole("button", { name: "Edit voice terms" });
    await waitFor(() => expect(edit.hasAttribute("disabled")).toBe(false));
    // Another tab turns the list off, which creates the file.
    await fetch("/api/voice-input/terms", { method: "PUT", body: JSON.stringify({ send: false }) });
    await user.click(edit);
    await waitFor(() =>
      expect(screen.getByTestId("where").textContent).toBe("/memory/voice-terms.md"),
    );
    expect(calls.filter((call) => call.method === "PUT")).toEqual([
      { method: "PUT", body: { send: false } },
      { method: "PUT", body: { create: true } },
    ]);
    expect(toggle().getAttribute("aria-checked")).toBe("false");
  });

  it("opens an existing file without saving anything", async () => {
    const calls = serve({ send: true, exists: true });
    const user = userEvent.setup();
    const edit = screen.getByRole("button", { name: "Edit voice terms" });
    await waitFor(() => expect(edit.hasAttribute("disabled")).toBe(false));
    expect(toggle().getAttribute("aria-checked")).toBe("true");
    await user.click(edit);
    expect(screen.getByTestId("where").textContent).toBe("/memory/voice-terms.md");
    expect(calls.filter((call) => call.method === "PUT")).toEqual([]);
  });

  it("says why a save failed and keeps the old value", async () => {
    serve({ send: false, exists: true }, 409);
    const user = userEvent.setup();
    await waitFor(() => expect(toggle().hasAttribute("disabled")).toBe(false));
    await user.click(toggle());
    expect((await screen.findByRole("alert")).textContent).toBe("voice-terms.md is broken");
    expect(toggle().getAttribute("aria-checked")).toBe("false");
  });
});
