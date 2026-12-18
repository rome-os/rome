// @rstest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, it, expect, rs } from "@rstest/core";
import i18n from "@/i18n";
import { RemoteMcpPanel } from "./remote-mcp-panel";

afterEach(() => {
  cleanup();
  rs.unstubAllGlobals();
});

it("sends a bearer credential only on connect and removes the server", async () => {
  await i18n.changeLanguage("en");
  const requests: RequestInit[] = [];
  let connected = false;
  rs.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    requests.push(init);
    if (init.method === "POST") connected = true;
    if (init.method === "DELETE") connected = false;
    return Response.json(
      connected
        ? [
            {
              id: "connection-id",
              name: "docs",
              host: "tools.example",
              auth: "bearer",
              status: "ready",
              tools: ["echo"],
            },
          ]
        : [],
    );
  });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <RemoteMcpPanel />
    </QueryClientProvider>,
  );
  fireEvent.click(await screen.findByText("Add server"));
  fireEvent.change(screen.getByLabelText("Server name"), { target: { value: "docs" } });
  fireEvent.change(screen.getByLabelText("Streamable HTTP URL"), {
    target: { value: "https://tools.example/mcp" },
  });
  fireEvent.click(screen.getByLabelText("Bearer token"));
  const token = screen.getByLabelText("Access token");
  expect(token.getAttribute("type")).toBe("password");
  fireEvent.change(token, { target: { value: "dummy-token" } });
  fireEvent.click(screen.getByText("Connect"));
  await screen.findByText("echo");
  expect(
    requests.filter((r) => String(r.body).includes("dummy-token")).map((r) => r.method),
  ).toEqual(["POST"]);
  expect(document.body.innerHTML).not.toContain("dummy-token");
  fireEvent.click(screen.getByLabelText("Disconnect"));
  fireEvent.click(screen.getByText("Confirm disconnect"));
  await waitFor(() => expect(screen.queryByText("echo")).toBeNull());
});

it("keeps desktop OAuth in the signed-in browser dashboard", async () => {
  await i18n.changeLanguage("en");
  window.rome = {};
  try {
    rs.stubGlobal("fetch", async () =>
      Response.json([
        {
          id: "one",
          name: "docs",
          host: "tools.example",
          status: "authorizing",
          auth: "oauth",
          authorize: "https://login.example/consent",
          tools: [],
        },
      ]),
    );
    render(
      <QueryClientProvider client={new QueryClient()}>
        <RemoteMcpPanel />
      </QueryClientProvider>,
    );
    await screen.findByText(/Sign in to Rome Cloud in your browser/);
    expect(document.querySelector('a[href^="https://login.example"]')).toBeNull();
    fireEvent.click(screen.getByText("Add server"));
    expect((screen.getByText("Connect").closest("button") as HTMLButtonElement).disabled).toBe(
      true,
    );
  } finally {
    delete window.rome;
  }
});
