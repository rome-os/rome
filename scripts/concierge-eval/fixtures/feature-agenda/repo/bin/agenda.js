#!/usr/bin/env node
import { run } from "../src/cli.js";

const file = process.env.AGENDA_FILE ?? "agenda.json";
const { code, stdout, stderr } = run(process.argv.slice(2), { file });
if (stdout) process.stdout.write(stdout);
if (stderr) process.stderr.write(stderr);
process.exitCode = code;
