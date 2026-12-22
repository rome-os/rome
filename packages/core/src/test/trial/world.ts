// The outside world of the trial, on one local port: Rome Cloud's sign-in and
// relay mailbox, Google's gateway, two Gmail mailboxes, Telegram, and a model
// that follows a script (./model.ts). `/control/*` makes things happen there.

import { createHmac, randomUUID } from "node:crypto";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { WebSocketServer, type WebSocket } from "ws";
import { startIssueServer } from "../../connections/mcp/test-server.js";
import { answer } from "./model.js";

const PORT = Number(process.env.TRIAL_PORT ?? 4700);
const ORIGIN = `http://localhost:${PORT}`;

interface Mail {
  id: string;
  from: string;
  subject: string;
  body: string;
  historyId: number;
}
interface Mailbox {
  name: string;
  email: string;
  inbox: Mail[];
  sent: { to: string; subject: string; body: string }[];
  watch?: { url: string; secret: string };
}
const mailboxes: Record<string, Mailbox> = {
  home: { name: "Yu", email: "yu.home@example.com", inbox: [], sent: [] },
  work: { name: "Yu (Acme Studio)", email: "yu@acme.example", inbox: [], sent: [] },
};
let history = 100;
const handoffs = new Map<string, string>();
const telegram = { updates: [] as unknown[], sent: [] as string[], next: 1, polls: 0 };

const app = new Hono();

// Rome Cloud: Google sign-in, and the relay mailbox.
app.get("/connections/google/authorize", (c) => {
  const { callbackOrigin, state, person } = c.req.query();
  if (!person) {
    const link = (name: string) => `${c.req.url}&person=${name}`;
    return c.html(
      `<title>Sign in with Google (stand-in)</title><body style="font:16px system-ui;display:grid;place-content:center;gap:14px;height:90vh"><h2 style="margin:0">Choose an account</h2><p style="margin:0;color:#666">to continue to Rome · stand-in for Google</p>${Object.entries(
        mailboxes,
      )
        .map(
          ([id, box]) =>
            `<a id="${id}" href="${link(id)}" style="padding:14px 24px;border:1px solid #ccc;border-radius:10px;color:inherit;text-decoration:none"><b>${box.name}</b><br><span style="color:#666">${box.email}</span></a>`,
        )
        .join("")}</body>`,
    );
  }
  const handoff = randomUUID();
  handoffs.set(handoff, person);
  return c.redirect(`${callbackOrigin}/callback?handoff=${handoff}&state=${state}`);
});
const tokens = (person: string) => ({
  accessToken: `gmail-${person}`,
  refreshToken: `refresh-${person}`,
  expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  scope: [
    "openid",
    "email",
    "profile",
    "https://www.googleapis.com/auth/gmail.readonly",
    "https://www.googleapis.com/auth/gmail.send",
  ].join(" "),
});
app.post("/connections/token", async (c) => {
  const body = await c.req.json();
  const person =
    body.grant_type === "refresh_token"
      ? String(body.refresh_token).replace("refresh-", "")
      : handoffs.get(body.subject_token);
  const box = person && mailboxes[person];
  if (!person || !box) return c.json({ error: "invalid_grant" }, 400);
  const bundle = tokens(person);
  return c.json({
    provider: "google",
    profile: {
      subject: `google-${person}`,
      displayName: box.name,
      email: box.email,
    },
    tokens: bundle,
  });
});

let drainer: WebSocket | undefined;
const waiting: { id: number; path: string; headers: Record<string, string>; body: string }[] = [];
let requestId = 1;
const deliver = () => {
  const request = waiting[0];
  if (request && drainer)
    drainer.send(
      JSON.stringify({ type: "request", receivedAt: Date.now(), method: "POST", ...request }),
    );
};
app.post("/api/relay/mailboxes", (c) =>
  c.json({
    mailboxId: "trial",
    connectUrl: `ws://localhost:${PORT}/c/trial`,
    drainKey: "trial",
    depositUrl: `${ORIGIN}/h/trial`,
    expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
  }),
);

// Google's gateway at Rome Cloud.
app.post("/v1/watch", async (c) => {
  const { userToken, dryRun, depositUrl, depositSecret } = await c.req.json();
  const box = mailboxes[String(userToken).replace("gmail-", "")];
  if (!box) return c.json({ error: "google_token_refused" }, 401);
  if (!dryRun) box.watch = { url: depositUrl, secret: depositSecret };
  return c.json({ emailAddress: box.email, topicName: "projects/trial/topics/gmail" });
});
app.delete("/v1/watch", (c) => c.json({ ok: true }));

// Gmail.
const gmail = new Hono<{ Variables: { box: Mailbox } }>();
gmail.use(async (c, next) => {
  const box = mailboxes[c.req.header("authorization")?.replace("Bearer gmail-", "") ?? ""];
  if (!box) return c.json({ error: { code: 401 } }, 401);
  c.set("box", box);
  await next();
});
const messageOf = (box: Mailbox, mail: Mail) => ({
  id: mail.id,
  threadId: mail.id,
  labelIds: ["INBOX", "UNREAD"],
  snippet: mail.body.slice(0, 120),
  historyId: String(mail.historyId),
  internalDate: String(Date.now()),
  payload: {
    mimeType: "text/plain",
    headers: [
      { name: "From", value: mail.from },
      { name: "To", value: box.email },
      { name: "Subject", value: mail.subject },
      { name: "Date", value: new Date().toUTCString() },
    ],
    body: { size: mail.body.length, data: Buffer.from(mail.body).toString("base64url") },
  },
});
gmail.get("/gmail/v1/users/me/profile", (c) =>
  c.json({ emailAddress: c.get("box").email, historyId: String(history) }),
);
gmail.post("/gmail/v1/users/me/watch", (c) =>
  c.json({ historyId: String(history), expiration: String(Date.now() + 6 * 86_400_000) }),
);
gmail.get("/gmail/v1/users/me/history", (c) => {
  const since = Number(c.req.query("startHistoryId"));
  return c.json({
    historyId: String(history),
    history: c
      .get("box")
      .inbox.filter((mail) => mail.historyId > since)
      .map((mail) => ({
        id: String(mail.historyId),
        messagesAdded: [{ message: { id: mail.id, threadId: mail.id, labelIds: ["INBOX"] } }],
      })),
  });
});
gmail.get("/gmail/v1/users/me/messages", (c) =>
  c.json({ messages: c.get("box").inbox.map(({ id }) => ({ id, threadId: id })) }),
);
gmail.get("/gmail/v1/users/me/messages/:id", (c) => {
  const mail = c.get("box").inbox.find(({ id }) => id === c.req.param("id"));
  return mail ? c.json(messageOf(c.get("box"), mail)) : c.json({ error: { code: 404 } }, 404);
});
gmail.on(
  "POST",
  ["/gmail/v1/users/me/messages/send", "/upload/gmail/v1/users/me/messages/send"],
  async (c) => {
    const sent = await c.req.text();
    // Without files the message comes as base64url in JSON.
    const raw = c.req.path.includes("/upload/")
      ? sent
      : Buffer.from(JSON.parse(sent).raw, "base64url").toString();
    const header = (name: string) =>
      new RegExp(`^${name}: (.*)$`, "im").exec(raw)?.[1]?.trim() ?? "";
    c.get("box").sent.push({ to: header("To"), subject: header("Subject"), body: raw });
    return c.json({ id: randomUUID(), threadId: "t" });
  },
);
app.route("/gmail.googleapis.com", gmail);

// Telegram.
app.all("/api.telegram.org/:bot/:method", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
  switch (c.req.param("method")) {
    case "getMe":
      return c.json({
        ok: true,
        result: { id: 777, is_bot: true, first_name: "Rome", username: "yu_rome_bot" },
      });
    case "getUpdates": {
      telegram.polls++;
      const from = Number(body.offset ?? 0);
      const news = () =>
        telegram.updates.filter((each) => (each as { update_id: number }).update_id >= from);
      for (let waited = 0; waited < 20 && news().length === 0; waited++)
        await new Promise((resolve) => setTimeout(resolve, 250));
      return c.json({ ok: true, result: news() });
    }
    case "sendMessage":
      telegram.sent.push(String(body.text));
      return c.json({
        ok: true,
        result: {
          message_id: 10_000 + telegram.sent.length,
          date: Math.floor(Date.now() / 1000),
          chat: { id: body.chat_id, type: "private" },
          text: body.text,
        },
      });
    default:
      return c.json({ ok: true, result: true });
  }
});

// The model.
app.post("/v1/messages/count_tokens", (c) => c.json({ input_tokens: 100 }));
app.post("/v1/messages", async (c) => answer(await c.req.json()));

// What the trial makes happen.
app.get("/control/state", (c) => c.json({ mailboxes, telegram: { ...telegram, updates: [] } }));
app.post("/control/mail", async (c) => {
  const { mailbox, from, subject, body } = await c.req.json();
  const box = mailboxes[mailbox]!;
  box.inbox.push({ id: `m${++history}`, from, subject, body, historyId: history });
  if (box.watch) {
    const told = JSON.stringify({ emailAddress: box.email, historyId: history });
    waiting.push({
      id: requestId++,
      path: new URL(box.watch.url).pathname,
      headers: {
        "content-type": "application/json",
        "x-rome-google-signature": createHmac("sha256", box.watch.secret)
          .update(told)
          .digest("hex"),
      },
      body: Buffer.from(told).toString("base64"),
    });
    if (waiting.length === 1) deliver();
  }
  return c.json({ watched: Boolean(box.watch) });
});
app.post("/control/telegram", async (c) => {
  const { text } = await c.req.json();
  const id = telegram.next++;
  const person = { id: 4242, first_name: "Lin", username: "lin" };
  telegram.updates.push({
    update_id: id,
    message: {
      message_id: id,
      date: Math.floor(Date.now() / 1000),
      from: { ...person, is_bot: false },
      chat: { ...person, type: "private" },
      text,
    },
  });
  return c.json({ ok: true });
});

const server = serve({ fetch: app.fetch, port: PORT });
new WebSocketServer({ server: server as never }).on("connection", (socket) => {
  drainer = socket;
  socket.send(JSON.stringify({ type: "ready", backlog: waiting.length }));
  deliver();
  socket.on("message", (frame) => {
    const said = JSON.parse(String(frame)) as { type: string; id?: number; outcome?: string };
    if (said.type !== "answer" || said.id !== waiting[0]?.id) return;
    if (said.outcome === "not_yet" || said.outcome === "failed")
      return void setTimeout(deliver, 2000);
    waiting.shift();
    deliver();
  });
});
const linear = await startIssueServer({ port: PORT + 1 });
console.log(`The stand-in world is at ${ORIGIN}, and its MCP server at ${linear.url}`);
