// Checks that agents are taught one way to get a service's event: they name its source, and
// Rome subscribes at the service. So no action shown to agents is named for subscribing or
// unsubscribing, and no text for an agent names such an action. agent-text.ts says which text
// that is.

import { globSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { OLDER_ACTIONS } from "../packages/core/src/apps/actions/older-actions.js";
import { codeFiles, placesInAgentText, stringsOf } from "./agent-text.js";

/** The older actions, which work for apps that name them and are shown to no agent. This list
 *  only gets shorter: a new entry needs a change to rome-os/rome#4358 first. */
const HIDDEN = [
  "connector:connector_github_subscribe",
  "connector:connector_github_unsubscribe",
  "core:github_subscribe",
  "core:github_unsubscribe",
];

/** Rome does not subscribe by itself to the events of services through Composio. */
const THIRD_PARTY = "connector:connector_event_subscribe";

/** The files that hold the older actions' own text. */
const OWN_TEXT = [
  "packages/core/src/connections/github/watch-actions.ts",
  "rome_apps/connector/src/actions/connector-github-subscribe/action.yaml",
  "rome_apps/connector/src/actions/connector-github-unsubscribe/action.yaml",
];

const known = new Set([...HIDDEN, THIRD_PARTY]);

/** The actions for subscribing that `text` names, with or without their app. */
const actionsIn = (text: string) =>
  [...text.matchAll(/(?:[\w-]+:)?[\w-]*subscribe[\w-]*/gi)]
    .map(([name]) => name)
    .filter((name) => /[_:]/.test(name));

const isThirdParty = (name: string) => name === THIRD_PARTY || THIRD_PARTY.endsWith(`:${name}`);

/** Each place under `root` that shows an agent an action for subscribing. `hidden` holds the
 *  actions that Rome shows to no agent. */
export function checkAgentEventTexts(root: string, hidden: ReadonlySet<string>): string[] {
  const findings: string[] = [];
  if ([...hidden].sort().join() !== HIDDEN.join())
    findings.push(
      `OLDER_ACTIONS holds ${[...hidden].sort().join(", ")}, and by design it holds ${HIDDEN.join(", ")}.`,
    );
  const names = [
    ...codeFiles(root).flatMap((file) => {
      const code = readFileSync(join(root, file), "utf8");
      if (!/subscribe/i.test(code)) return [];
      return stringsOf(file, code)
        .filter(
          ({ text, named }) =>
            /^[\w-]+:[\w-]*subscribe[\w-]*$/i.test(text) ||
            (named && /^[\w-]*subscribe[\w-]*$/i.test(text)),
        )
        .map(({ text, line }) => ({ name: text, place: `${file}:${line}` }));
    }),
    ...actionManifests(root),
  ];
  for (const { name, place } of names)
    if (!known.has(name))
      findings.push(
        `${place} names an action ${name}. Rome subscribes for whoever listens: have the caller name the event's source.`,
      );
  for (const place of placesInAgentText(
    root,
    (text) => actionsIn(text).some((name) => !isThirdParty(name)),
    OWN_TEXT,
  ))
    findings.push(
      `${place} names an action for subscribing in text for an agent. Say how to name the event's source, as system:search_event_catalog does.`,
    );
  return findings;
}

/** The actions for subscribing that apps declare, with their apps. */
function actionManifests(root: string): { name: string; place: string }[] {
  return globSync("rome_apps/*/src/**/action.yaml", {
    cwd: root,
    exclude: (name) => name === "node_modules",
  })
    .sort()
    .flatMap((file) => {
      const lines = readFileSync(join(root, file), "utf8").split("\n");
      const index = lines.findIndex((line) => /^name:.*subscribe/i.test(line));
      if (index < 0) return [];
      const name = `${file.split(/[\\/]/)[1]}:${lines[index].slice("name:".length).trim()}`;
      return [{ name, place: `${file}:${index + 1}` }];
    });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const findings = checkAgentEventTexts(root, OLDER_ACTIONS);
  for (const finding of findings) console.error(`  - ${finding}`);
  if (findings.length > 0) process.exitCode = 1;
  else console.log("agent-event-texts: agents wait for an event by its source");
}
