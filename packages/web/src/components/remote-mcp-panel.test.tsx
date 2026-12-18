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

it("retains the submitted call through collapse and a connection rotation", async () => {
  await i18n.changeLanguage("en");
  const client = new QueryClient();
  let id = "original";
  let resolve!: (response: Response) => void;
  const pending = new Promise<Response>((done) => {
    resolve = done;
  });
  rs.stubGlobal("fetch", async (_url: string, init: RequestInit) =>
    init.method === "POST"
      ? pending
      : Response.json([
          {
            id,
            name: "docs",
            host: "tools.example",
            auth: "none",
            status: "ready",
            tools: ["echo"],
            schemas: [
              { additionalProperties: false, patternProperties: { "^item": {} }, minProperties: 1 },
            ],
          },
        ]),
  );
  render(
    <QueryClientProvider client={client}>
      <RemoteMcpPanel />
    </QueryClientProvider>,
  );
  fireEvent.click(await screen.findByText("echo"));
  const args = screen.getByRole("textbox") as HTMLTextAreaElement;
  fireEvent.change(args, { target: { value: '{"item":"one"}' } });
  fireEvent.click(screen.getByText("Run tool"));
  expect(args.readOnly).toBe(true);
  fireEvent.click(screen.getByText("echo"));
  id = "new";
  await client.refetchQueries();
  await waitFor(() => expect(client.getQueryData(["remote-mcp"])).toMatchObject([{ id }]));
  fireEvent.click(screen.getByText("echo"));
  expect((screen.getByRole("button", { name: /Running/ }) as HTMLButtonElement).disabled).toBe(
    true,
  );
  resolve(Response.json({ content: [{ text: "completed" }] }));
  await screen.findByText("completed");
  expect(screen.getByText('{"item":"one"}')).toBeTruthy();
});

it("keeps reconnect errors visible and retries with the new ID", async () => {
  await i18n.changeLanguage("en");
  const urls: string[] = [];
  rs.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    if (init.method === "POST") {
      urls.push(String(url));
      return Response.json({}, { status: 422 });
    }
    return Response.json([
      {
        id: "id" + urls.length,
        name: "docs",
        host: "tools.example",
        auth: "none",
        status: "failed",
        tools: [],
      },
    ]);
  });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <RemoteMcpPanel />
    </QueryClientProvider>,
  );
  fireEvent.click(await screen.findByText("Reconnect"));
  await screen.findByRole("alert");
  await waitFor(() =>
    expect((screen.getByText("Reconnect").closest("button") as HTMLButtonElement).disabled).toBe(
      false,
    ),
  );
  fireEvent.click(screen.getByText("Reconnect"));
  await waitFor(() => expect(urls[1]).toContain("/id1/reconnect"));
});
