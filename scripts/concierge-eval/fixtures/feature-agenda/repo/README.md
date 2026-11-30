# agenda

A small command-line agenda that keeps events in a JSON file. Plain Node.js
(ES modules), no dependencies. Run the tests with `npm test`.

```
agenda add <YYYY-MM-DD> <HH:MM> <HH:MM> <title...> [--at <place>]
agenda list [--from <YYYY-MM-DD>] [--to <YYYY-MM-DD>]
agenda conflicts [--from <YYYY-MM-DD>] [--to <YYYY-MM-DD>]
agenda remove <id>
```

The file is `$AGENDA_FILE`, or `agenda.json` in the current folder. `list`
prints one line per event, sorted by date and start time:

```
#3 2026-12-01 09:00-10:00 Standup @ Room 2
```

Errors print to stderr and exit with code 2 (bad input) or 3 (no such event).

| File | What it does |
|---|---|
| `src/cli.js` | parses the arguments and runs a command: `run(argv, { file })` answers `{ code, stdout, stderr }` |
| `src/model.js` | validates and builds an event |
| `src/storage.js` | reads and writes the JSON file |
| `src/query.js` | events in a date range, and overlapping events |
| `src/format.js` | the text lines `list` and `conflicts` print |
