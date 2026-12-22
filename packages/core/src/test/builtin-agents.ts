import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";

const REPO = join(import.meta.dirname, "../../../..");

/**
 * Every agent file this repo ships, in core and in `rome_apps/*`, as written:
 * no schema has filled in defaults. `id` is `main` for core's main agent and
 * `<app>:<name>` for an app's.
 */
export async function builtinAgentFiles(): Promise<
  Array<{ id: string; config: Record<string, unknown> }>
> {
  const dirs: Array<[owner: string | undefined, dir: string]> = [
    [undefined, join(REPO, "packages/core/agents")],
  ];
  for (const app of await readdir(join(REPO, "rome_apps"))) {
    dirs.push([app, join(REPO, "rome_apps", app, "agents")]);
    dirs.push([app, join(REPO, "rome_apps", app, "src/agents")]);
  }
  const agents = [];
  for (const [owner, dir] of dirs) {
    const files = await readdir(dir).catch(() => []);
    for (const file of files.filter((name) => /\.ya?ml$/.test(name))) {
      const config = parseYaml(await readFile(join(dir, file), "utf-8"));
      agents.push({ id: owner ? `${owner}:${config.name}` : config.name, config });
    }
  }
  return agents;
}
