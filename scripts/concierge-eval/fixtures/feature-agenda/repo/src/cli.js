import { conflictLine, eventLine } from "./format.js";
import { InputError, buildEvent } from "./model.js";
import { between, overlaps } from "./query.js";
import { load, save } from "./storage.js";

const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Splits `--name value` options from the positional arguments. */
function parse(argv, known) {
  const positional = [];
  const options = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith("--")) {
      const name = arg.slice(2);
      if (!known.includes(name)) throw new InputError(`Unknown option: ${arg}`);
      const value = argv[i + 1];
      if (value === undefined) throw new InputError(`${arg} needs a value`);
      options[name] = value;
      i++;
    } else positional.push(arg);
  }
  return { positional, options };
}

function range(options) {
  for (const key of ["from", "to"]) {
    if (options[key] !== undefined && !DATE.test(options[key])) {
      throw new InputError(`--${key} needs a date: ${options[key]}`);
    }
  }
  if (options.from && options.to && options.to < options.from) {
    throw new InputError("--to is before --from");
  }
  return [options.from, options.to];
}

const lines = (items) => (items.length ? `${items.join("\n")}\n` : "");

const commands = {
  add(argv, file) {
    const { positional, options } = parse(argv, ["at"]);
    const [date, start, end, ...title] = positional;
    const event = buildEvent({ date, start, end, title: title.join(" "), place: options.at });
    const agenda = load(file);
    const saved = { id: agenda.nextId, ...event };
    agenda.events.push(saved);
    agenda.nextId += 1;
    save(file, agenda);
    return { code: 0, stdout: `${eventLine(saved)}\n` };
  },
  list(argv, file) {
    const [from, to] = range(parse(argv, ["from", "to"]).options);
    return { code: 0, stdout: lines(between(load(file).events, from, to).map(eventLine)) };
  },
  conflicts(argv, file) {
    const [from, to] = range(parse(argv, ["from", "to"]).options);
    return {
      code: 0,
      stdout: lines(overlaps(between(load(file).events, from, to)).map(conflictLine)),
    };
  },
  remove(argv, file) {
    const { positional } = parse(argv, []);
    const id = Number(positional[0]);
    const agenda = load(file);
    const index = agenda.events.findIndex((e) => e.id === id);
    if (index < 0) return { code: 3, stderr: `No event #${positional[0]}\n` };
    agenda.events.splice(index, 1);
    save(file, agenda);
    return { code: 0, stdout: `Removed #${id}\n` };
  },
};

/** Runs one command: answers its exit code and output, and never throws on bad input. */
export function run(argv, { file }) {
  const [name, ...rest] = argv;
  const command = commands[name];
  if (!command) return { code: 2, stdout: "", stderr: `Unknown command: ${name ?? ""}\n` };
  try {
    const result = command(rest, file);
    return { stdout: "", stderr: "", ...result };
  } catch (error) {
    if (error instanceof InputError) return { code: 2, stdout: "", stderr: `${error.message}\n` };
    throw error;
  }
}
