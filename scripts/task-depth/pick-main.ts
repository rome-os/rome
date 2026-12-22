// pnpm task-depth:pick — asks a model which depth the Concierge would pass for
// each labelled request in pick-cases.ts, through the Codex or Claude CLI, and
// reports how many match. docs/domains/agents.md#task-depth

import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { TASK_DEPTH_DESCRIPTION } from "../../packages/core/src/concierge/task-depth-copy.js";
import { PICK_CASES } from "./pick-cases.js";
import { type Picked, instructionsOf, pickPrompt, pickReport, pickedOf } from "./pick.js";

const USAGE = `pnpm task-depth:pick [--cli codex|claude] [--model <id>] [--effort low] [--runs 3]

Options:
  --cli codex|claude  the CLI that runs the model, logged in already (default codex)
  --model <id>        the model; the CLI's default when absent
  --effort <level>    reasoning effort (default low, the Concierge's for a guardian's turn)
  --runs N            runs per case (default 3)
  --only a,b          only these case ids
  --agent <path>      the Concierge's agent YAML (default packages/core/agents/concierge.yaml)
  --depth-text <path> chat_start's depth text from a file, to compare another wording
  --parallel N        cases asked at once (default 4)`;

const { values: args } = parseArgs({
  options: {
    cli: { type: "string", default: "codex" },
    model: { type: "string" },
    effort: { type: "string", default: "low" },
    runs: { type: "string", default: "3" },
    only: { type: "string" },
    agent: { type: "string", default: "packages/core/agents/concierge.yaml" },
    "depth-text": { type: "string" },
    parallel: { type: "string", default: "4" },
    help: { type: "boolean" },
  },
});

if (args.help || (args.cli !== "codex" && args.cli !== "claude")) {
  console.log(USAGE);
  process.exit(args.help ? 0 : 1);
}

const instructions = instructionsOf(readFileSync(args.agent, "utf8"));
const depthText = args["depth-text"]
  ? readFileSync(args["depth-text"], "utf8").trim()
  : TASK_DEPTH_DESCRIPTION;
const only = args.only ? new Set(args.only.split(",")) : null;
const cases = PICK_CASES.filter((c) => !only || only.has(c.id));
const runs = Number(args.runs);
const dir = mkdtempSync(join(tmpdir(), "task-depth-pick-"));

function run(command: string, argv: string[], input: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, argv, { cwd: dir, stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk) => {
      out += chunk;
    });
    child.stderr.on("data", (chunk) => {
      err += chunk;
    });
    child.on("error", reject);
    // A CLI that exits before reading its prompt fails this pick, not the run.
    child.stdin.on("error", reject);
    child.on("close", (code) =>
      code === 0
        ? resolve(out)
        : reject(new Error(`${command} exited ${code}: ${err.slice(-500)}`)),
    );
    child.stdin.end(input);
  });
}

let asked = 0;
async function ask(prompt: string): Promise<Picked | null> {
  if (args.cli === "claude") {
    const answer = await run(
      "claude",
      [
        "-p",
        "--tools",
        "",
        "--effort",
        args.effort,
        ...(args.model ? ["--model", args.model] : []),
      ],
      prompt,
    );
    return pickedOf(answer);
  }
  const last = join(dir, `answer-${++asked}.txt`);
  await run(
    "codex",
    [
      "exec",
      "--skip-git-repo-check",
      "--ephemeral",
      "--sandbox",
      "read-only",
      "-c",
      `model_reasoning_effort=${args.effort}`,
      ...(args.model ? ["-m", args.model] : []),
      "-o",
      last,
      "-",
    ],
    prompt,
  );
  return pickedOf(readFileSync(last, "utf8"));
}

const jobs = cases.flatMap((c) => Array.from({ length: runs }, () => c));
const picks = new Map(cases.map((c) => [c.id, [] as (Picked | null)[]]));
let next = 0;
async function worker() {
  while (next < jobs.length) {
    const c = jobs[next++] as (typeof jobs)[number];
    const picked = await ask(pickPrompt(instructions, depthText, c.request)).catch(
      (error: unknown) => {
        console.error(`${c.id}: ${error instanceof Error ? error.message : String(error)}`);
        return null;
      },
    );
    picks.get(c.id)?.push(picked);
  }
}

async function main() {
  try {
    await Promise.all(Array.from({ length: Number(args.parallel) }, worker));
    console.log(pickReport(cases.map((c) => ({ case: c, picks: picks.get(c.id) ?? [] }))));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
