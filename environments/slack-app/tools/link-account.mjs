// Ties a Slack account to the person a signed-in session belongs to, the
// product's way: that person asks for an account code (POST /api/account-codes)
// and sends it to Rome's Slack app in a direct message from the account. Used
// for the guardian, whose Slack account a Slack app connect does not tie (the
// grant reaches the bot's account, not the installer's).
//
// Usage: node link-account.mjs <instance origin> <cookies.json> <fake slack url> <team> <slack user id>
import { readFileSync } from "node:fs";

const [instance, cookieFile, fake, team, user] = process.argv.slice(2);
const cookie = Object.entries(JSON.parse(readFileSync(cookieFile, "utf8"))).map(([k, v]) => `${k}=${v}`).join("; ");
const issued = await fetch(`${instance}/api/account-codes`, {
  method: "POST",
  headers: { cookie, origin: instance, "content-type": "application/json" },
  body: "{}",
});
if (!issued.ok) {
  console.log(JSON.stringify({ error: "account code", status: issued.status, body: await issued.text() }));
  process.exit(1);
}
const { code } = await issued.json();
const before = await (await fetch(`${fake}/_control/posts?team=${team}`)).json();
const sent = await (await fetch(`${fake}/_control/dm`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ team, user, text: code }) })).json();
let answer = null;
for (let i = 0; i < 60 && !answer; i++) {
  await new Promise((r) => setTimeout(r, 1000));
  const posts = await (await fetch(`${fake}/_control/posts?team=${team}&channel=${sent.event.channel}&since=${before.seq}`)).json();
  answer = posts.posts?.[0]?.text ?? null;
}
console.log(JSON.stringify({ slack_user: user, answer }));
process.exit(answer && /connected to you/i.test(answer) ? 0 : 1);
