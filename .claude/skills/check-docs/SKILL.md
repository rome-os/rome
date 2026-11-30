---
name: check-docs
description: Find where the docs of Rome's design are missing, break the rules for them, or state one fact in two places, and report each place. Use when the user asks whether the docs are up to standard, which docs are missing or what to write next, asks to check a change to `docs/design/`, such as the doc of one component, or schedules such a check. Reads only docs, never compares code with them, and changes no file.
---

# Check the docs of the design

Goal end-state: the person has every place where the docs of the design fall short of [docs/authoring/design.md](../../../docs/authoring/design.md), each with its file, its words and the rule it breaks, in the order to fix them.

**The script decides what code can decide.** Run `pnpm lint:docs` and report its lines as they are. Judge nothing it already decides. A `[mech]` rule that a doc breaks and the script let through is a gap in the script, and is reported as one.

**Judge every line of the design against the `[llm]` rules.** The design is the files under `docs/design/`. A finding quotes the words and names the rule by its opening sentence. Words that read badly and break no rule are not a finding. The `[human]` rules are not judged.

**Read other docs for one thing only: a fact that the design also states.** Search the other component docs and the rest of `docs/` for the words under Concepts of each doc. Name both places. An older doc that covers several components is not a finding, because it stays as it is.

**When the rules do not decide a case, report it as unclear.** The person then decides how the rule should read.

**Whether the code keeps what a doc says is another check.** A line that looks false against the code is not a finding here.

## Report

**Open with one line: the number of gaps from the script, the number of findings per rule, and what was not read.**

**Then one line per finding: the file and line, the words, the rule.** A missing piece comes before a weak line, because a weak line may change when the piece is written.

**Propose a new wording only when the person asks.** A person decides every line of the design.
