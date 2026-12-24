# docs/

Durable design documentation for Rome. For the rules used when writing docs, see [AGENTS.md](AGENTS.md).

## What lives where

- [`VISION.md`](../VISION.md) (repo root) — why Rome exists, posture constraints, scope.
- [`PRODUCT.md`](../PRODUCT.md) (repo root) — who Rome is for, and the principles that decide a product question.
- [`domains/`](domains/README.md) — the shared language for chats, accounts, agents and connections, one file per context, with the context map. [authoring/domains.md](authoring/domains.md) defines the family.
- [`concepts/`](concepts/index.md) — entity definitions outside those contexts. The single source of truth for what each remaining term means.
- [`architecture/`](architecture/index.md) — the components on each surface and the invariants binding them.
- `design/` — the design of each component, one file per component: its purpose, its concepts, what must hold, what other code can rely on, what it uses, and its design decisions. [design/template.md](design/template.md) is the template for one file. Where a doc in `design/` and an older doc about the same component disagree, the doc in `design/` holds.
- [`product/`](product/writing-guide.md) — what Rome is to its user, written as concepts that stand alone and the requirements between them, one folder per area of the product. It says what a user can see and do, and names no component.
- [`threats/`](threats/writing-guide.md) — one threat model per thing an attacker sees as one: the attackers, what we rely on without checking, and each threat with the response we chose. A defense lives in the doc that owns it and names its threat as its reason.
- `adrs/` — records of standing decisions, one file per decision keyed by filename. [authoring/adrs.md](authoring/adrs.md) defines the family.
- [`authoring/`](authoring/authoring.md) — the rulebook for each content type (docs, PRs, issues, ADRs, design tokens, code comments, AGENTS.md files) plus the cross-cutting prose rules.
- [`ui/`](ui/AGENTS.md) — the design token docs, one directory per kind of token. [authoring/ui-tokens.md](authoring/ui-tokens.md) holds the rules they share.

Other top-level files in `docs/` are operational references paired with the surface they document — [`design-system.md`](design-system.md), [`ui-kit.md`](ui-kit.md), [`dashboard-mock-mode.md`](dashboard-mock-mode.md), [`concierge-eval.md`](concierge-eval.md), [`releases.md`](releases.md), [`self-hosting.md`](self-hosting.md), [`personal-data.md`](personal-data.md), [`vault.md`](vault.md), [`observability/`](observability/). Rome Cloud deployment operations live in the private [`amantru/rome-cloud`](https://github.com/amantru/rome-cloud) repository.

## Why docs

In AI-coding workflows the bottleneck is the cost of communication, not the cost of producing code. The context code derives from — why Rome exists, what the system promises, what each term means — has to live in the repo, where AI reads it. Docs capture that context durably.

Docs state what is true *now*. The docs in `design/` are the one exception: a line there may be ahead of the code, and it then ends with "Not yet true". ADRs record *why* each standing decision was made and what it rejected. Keeping the *why* separate keeps the load-bearing context free of stale designs.
