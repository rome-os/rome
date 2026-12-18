import { z } from "zod";
import { Hono } from "hono";
import { enteredPerson } from "../../access/require-entry.js";
import { isSameOriginMutationRequest } from "../../lib/mutation-origin.js";
import { IssuerRequired, connectionInput, type RemoteMcp } from "../../remote-mcp/index.js";

export function remoteMcpRoutes(mcp: RemoteMcp) {
  const app = new Hono();
  app.get("/access", async (c) => {
    c.header("Cache-Control", "private, no-store");
    return c.json({ enabled: await mcp.canUse(enteredPerson(c)) });
  });
  app.use("*", async (c, next) => {
    const actor = enteredPerson(c);
    if (
      !(await mcp.canUse(actor)) ||
      (c.req.method !== "GET" && !isSameOriginMutationRequest(c.req.raw))
    )
      return c.json({ error: "Forbidden" }, 403);
    c.header("Cache-Control", "private, no-store");
    return next();
  });
  app.get("/", (c) => c.json(mcp.list()));
  app.post("/", async (c) => {
    const input = connectionInput.safeParse(await c.req.json().catch(() => null));
    const origin = c.req.header("origin");
    if (!input.success || !origin || origin === "null")
      return c.json({ error: "Invalid MCP settings" }, 400);
    try {
      return c.json(
        await mcp.add(
          input.data,
          new URL("/api/remote-mcp/callback", origin).href,
          enteredPerson(c),
        ),
      );
    } catch (error) {
      if (error instanceof IssuerRequired) return c.json({ error: "issuer_required" }, 422);
      return c.json({ error: "MCP connection failed" }, 422);
    }
  });
  app.get("/callback/:issuerPath?", async (c) => {
    c.header("Referrer-Policy", "no-referrer");
    if (["state", "code", "iss"].some((key) => (c.req.queries(key)?.length ?? 0) > 1))
      return c.json({ ok: false }, 400);
    const ok = await mcp.finish(
      c.req.query("state") ?? "",
      c.req.query("code"),
      c.req.query("iss"),
      c.req.param("issuerPath"),
    );
    if (c.req.header("accept")?.includes("text/html"))
      return c.redirect(ok ? "/api/remote-mcp/authorized" : "/api/remote-mcp/denied", 303);
    return c.json({ ok }, ok ? 200 : 400);
  });
  // Strip OAuth parameters from browser history before showing the outcome.
  app.get("/authorized", (c) =>
    c.html(
      '<!doctype html><title>Rome</title><p>Authorization complete.</p><a href="/settings/mcp">Return to Rome Settings</a>',
    ),
  );
  app.get("/denied", (c) =>
    c.html(
      '<!doctype html><title>Rome</title><p>Authorization failed. Reconnect in Settings to try again.</p><a href="/settings/mcp">Return to Rome Settings</a>',
    ),
  );
  app.post("/:id/reconnect", async (c) => {
    try {
      if (!(await mcp.reconnect(c.req.param("id"))))
        return c.json({ error: "Connection expired" }, 409);
      return c.body(null, 204);
    } catch {
      return c.json({ error: "MCP connection failed" }, 422);
    }
  });
  app.post("/:id/call", async (c) => {
    const body = z
      .object({ tool: z.string(), args: z.record(z.string(), z.unknown()) })
      .safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: "Invalid arguments" }, 400);
    if (!mcp.has(c.req.param("id"))) return c.json({ error: "Connection expired" }, 409);
    return c.json(
      await mcp.call(c.req.param("id"), body.data.tool, body.data.args, {
        actor: enteredPerson(c),
        live: () => !c.req.raw.signal.aborted,
      }),
    );
  });
  app.delete("/:id", async (c) => {
    if (!mcp.has(c.req.param("id"))) return c.json({ error: "Connection expired" }, 409);
    await mcp.remove(c.req.param("id"));
    return c.body(null, 204);
  });
  return app;
}
