// Makes a Slack member of the guardian's workspace a member of the instance,
// the way main's access model makes one, all through product surfaces:
//
// 1. The guardian adds the person's email to the dashboard's sign-in list
//    (GET then PUT /api/dashboard-access), which invites them as a member.
// 2. The person signs in to Rome Cloud (its dev sign-in) and then to the
//    instance as a visitor (POST /api/auth/visitor/start with scope
//    "dashboard", Rome Cloud's consent, the callback), which records their
//    sign-in.
// 3. Signed in, they ask for an account code (POST /api/account-codes) and
//    send it to Rome's Slack app in a direct message from their Slack account
//    (the fake Slack's /_control/dm), which ties that Slack account to them.
//
// Usage: node add-member.mjs <cloud origin> <instance origin> <guardian cookies.json>
//          <fake slack url> <team> <slack user id> <email> <out visitor cookies.json>
// Prints {member, email, slack_user, code_sent, answer} as JSON; exits 1 with
// {error, step} when a step fails.

import { readFileSync, writeFileSync } from "node:fs";

const [cloud, instance, guardianCookies, fake, team, user, email, outCookies] = process.argv.slice(2);
if (!outCookies) {
  console.error("usage: add-member.mjs <cloud> <instance> <guardian-cookies> <fake-slack> <team> <user> <email> <out-cookies>");
  process.exit(2);
}

const jars = new Map();
const jarFor = (url) => {
  const key = new URL(url).host;
  if (!jars.has(key)) jars.set(key, new Map());
  return jars.get(key);
};
async function request(url, init = {}, jarOverride) {
  const jar = jarOverride ?? jarFor(url);
  const headers = new Headers(init.headers);
  if (jar.size) headers.set("cookie", [...jar].map(([k, v]) => `${k}=${v}`).join("; "));
  const response = await fetch(url, { ...init, headers, redirect: "manual" });
  for (const line of response.headers.getSetCookie()) {
    const [pair] = line.split(";");
    const eq = pair.indexOf("=");
    const name = pair.slice(0, eq).trim();
    const value = pair.slice(eq + 1).trim();
    if (/max-age=0/i.test(line) || value === "") jar.delete(name);
    else jar.set(name, value);
  }
  return response;
}
async function follow(url, init = {}) {
  let current = url;
  let response = await request(current, init);
  for (let hops = 0; hops < 20 && response.status >= 300 && response.status < 400; hops++) {
    current = new URL(response.headers.get("location"), current).toString();
    response = await request(current);
  }
  return { response, url: current };
}
function fail(step, detail) {
  console.log(JSON.stringify({ error: `add-member failed at ${step}`, step, detail }));
  process.exit(1);
}
const decode = (s) =>
  s.replace(/&amp;|&quot;|&#x27;|&#39;|&lt;|&gt;/g, (m) => ({ "&amp;": "&", "&quot;": '"', "&#x27;": "'", "&#39;": "'", "&lt;": "<", "&gt;": ">" })[m]);

// 1. The guardian invites the email.
const guardianJar = new Map(Object.entries(JSON.parse(readFileSync(guardianCookies, "utf8"))));
const json = { "content-type": "application/json", origin: instance };
const current = await request(`${instance}/api/dashboard-access`, {}, guardianJar);
if (!current.ok) fail("read sign-in list", { status: current.status, body: await current.text() });
const list = (await current.json()).cloudEmailAccess ?? [];
if (!list.map((e) => e.toLowerCase()).includes(email.toLowerCase())) {
  const put = await request(
    `${instance}/api/dashboard-access`,
    { method: "PUT", headers: json, body: JSON.stringify({ cloudEmailAccess: [...list, email] }) },
    guardianJar,
  );
  if (!put.ok) fail("invite", { status: put.status, body: await put.text() });
}

// 2. The person signs in to Rome Cloud, then to the instance as a visitor.
const login = await follow(`${cloud}/api/auth/dev/start?email=${encodeURIComponent(email)}`);
if (login.response.status >= 400) fail("rome cloud sign-in", { status: login.response.status, url: login.url });
const start = await request(`${instance}/api/auth/visitor/start`, {
  method: "POST",
  headers: json,
  body: JSON.stringify({ scope: "dashboard", next: "/" }),
});
if (!start.ok) fail("visitor start", { status: start.status, body: await start.text() });
const { authorizeUrl } = await start.json();
let landed = await follow(authorizeUrl);
if (new URL(landed.url).origin !== new URL(instance).origin) {
  const html = await landed.response.text();
  const form = html.match(/<form[^>]*action="(\/api\/(?:oauth2|instance)\/authorize)"[^>]*>([\s\S]*?)<\/form>/);
  if (!form) {
    fail("consent form", {
      status: landed.response.status,
      url: landed.url,
      text: html.replace(/<(script|style)[\s\S]*?<\/\1>/g, " ").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 400),
    });
  }
  const fields = new URLSearchParams();
  for (const input of form[2].matchAll(/<input[^>]*>/g)) {
    const name = input[0].match(/name="([^"]*)"/)?.[1];
    const value = input[0].match(/value="([^"]*)"/)?.[1] ?? "";
    if (name && /type="hidden"/.test(input[0])) fields.append(name, decode(value));
  }
  const approve = await request(`${cloud}${form[1]}`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", origin: cloud },
    body: fields,
  });
  if (approve.status < 300 || approve.status >= 400) fail("consent approve", { status: approve.status, body: (await approve.text()).slice(0, 400) });
  landed = await follow(new URL(approve.headers.get("location"), cloud).toString());
}
if (new URL(landed.url).searchParams.get("visitor") === "error") fail("visitor callback", { url: landed.url });
const me = await request(`${instance}/api/auth/me`);
const identity = me.ok ? await me.json() : { status: me.status };

// 3. An account code, sent from the person's Slack account.
const issued = await request(`${instance}/api/account-codes`, { method: "POST", headers: json, body: "{}" });
if (!issued.ok) fail("account code", { status: issued.status, body: await issued.text(), identity });
const { code } = await issued.json();
writeFileSync(outCookies, JSON.stringify(Object.fromEntries(jarFor(instance))), { mode: 0o600 });

const before = await (await fetch(`${fake}/_control/posts?team=${team}`)).json();
const sent = await fetch(`${fake}/_control/dm`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ team, user, text: code }),
});
if (!sent.ok) fail("send code", { status: sent.status, body: await sent.text() });
const { event } = await sent.json();
// The answer comes back as a post in that direct message.
let answer = null;
for (let i = 0; i < 60 && !answer; i++) {
  await new Promise((r) => setTimeout(r, 1000));
  const posts = await (await fetch(`${fake}/_control/posts?team=${team}&channel=${event.channel}&since=${before.seq ?? 0}`)).json();
  answer = (posts.posts ?? []).find((p) => p.channel === event.channel)?.text ?? null;
}
console.log(JSON.stringify({ member: identity, email, slack_user: user, code_sent: true, answer }));
if (!answer || !/connected to you/i.test(answer)) process.exit(1);
