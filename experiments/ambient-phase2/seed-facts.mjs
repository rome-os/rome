// Puts the facts nobody says in chat: one in Rome's files (the projects tree),
// one in Rome's memory (a topic file named from MEMORY.md), and a routine
// record, all as the guardian through the dashboard's own routes.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { EXPECTED, INSTANCE, STATE } from "./lib.mjs";

const cookies = JSON.parse(readFileSync(join(STATE, "rome-a-cookies.json"), "utf8"));
const cookie = Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join("; ");
const headers = { cookie, origin: INSTANCE, "content-type": "application/json" };
async function api(method, path, body) {
  const r = await fetch(`${INSTANCE}/api${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const text = await r.text();
  return { status: r.status, body: text.slice(0, 400) };
}
const f = EXPECTED.facts;
const out = {};
out.file = await api("PUT", "/projects/file", { path: f.file.path, content: f.file.content });
out.memory_topic = await api("PUT", "/memory/file", { path: f.memory.topic_path, content: f.memory.topic_content });
const index = await fetch(`${INSTANCE}/api/memory/file?path=${encodeURIComponent("memory/MEMORY.md")}`, { headers });
let content = "";
if (index.ok) {
  const j = await index.json();
  content = j.content ?? "";
}
if (!content.includes(f.memory.index_line)) {
  out.memory_index = await api("PUT", "/memory/file", { path: "memory/MEMORY.md", content: `${content.replace(/\n*$/, "\n")}${f.memory.index_line}\n` });
}
out.memory_index_before = content.slice(0, 600);
// The routine: a weekly digest bound to an action that takes no arguments it
// would reject. Created disabled so it never fires during the experiment.
const actions = await (await fetch(`${INSTANCE}/api/routines`, { headers })).text();
out.routines_before = actions.slice(0, 200);
const existing = JSON.parse(actions).some?.((r) => r.name === f.routine.name);
for (const actionName of existing ? [] : ["system:send_user_message"]) {
  const r = await api("POST", "/routines", {
    name: f.routine.name,
    trigger: f.routine.trigger,
    actionName,
    args: { text: "Post the weekly metrics digest to #ops." },
    enabled: false,
  });
  out[`routine_${actionName}`] = r;
  if (r.status < 300) break;
}
console.log(JSON.stringify(out, null, 2));
