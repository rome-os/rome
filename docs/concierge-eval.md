# Concierge eval

`pnpm concierge:eval` measures how much the [Concierge](architecture/concierge.md) says against a fixed owner script. Each round starts from the same frozen snapshot of a dev stack, so memory and chat history are equal across rounds and across prompt versions. It is a dev tool under [`scripts/concierge-eval/`](../scripts/concierge-eval/), and the product never ships it.

## Setup

1. Start the stack with `pnpm dev:all` and make the provider to measure the default in Settings → AI Tools. Each scenario's topic chat starts on that provider's strong model.
2. If the `no-response` scenario should run, add `CONCIERGE_TASK_WAIT_EXPIRY_MINUTES=3` to the root `.env` of the checkout that runs the stack, then run `docker compose -f compose.dev.yml up -d rome` there. Without it the eval skips that scenario.
3. Freeze the state every round starts from:

   ```bash
   pnpm concierge:eval --snapshot
   ```

   The command stops the `rome` container, copies its state, and starts it again. The copy holds `rome.db` with its WAL, Concierge memory, the project files, and the provider's thread state that the database points at. Sign-in files and logs stay out, so a restore never rolls back a refreshed sign-in. Snapshots live in `~/.rome-worktrees/<slug>/concierge-eval/<name>`, `frozen` by default. The eval works on this checkout's stack, named by its slug from `scripts/worktree-slug.sh`. For another stack, pass `--container` and `--base-url`. A snapshot name is letters, digits, `.`, `_` and `-`, starts with a letter or digit, and holds no `..`.

## Run

```bash
pnpm concierge:eval --label before --rounds 3
```

Each round restores the snapshot, waits for `/api/health`, and plays every scenario in its own new topic chat, all at once. Add `--serial` to play them one at a time. The script plays the owner. It answers question cards with their first option and approves or rejects approvals as the scenario says. A step ends when the chat has no running turn and no task active or waiting on the owner for 45 seconds (`--settle`), or after 25 minutes (`--timeout`).

`--compare <label>` puts an earlier label beside this one. `--report <label>` rebuilds a label's summary and comparison from the saved rounds without running anything. A summary judges again whether each expected result reached the owner, from the messages each round kept, so every label is judged by the current scenario rules. `--only ask-one,quick` plays some scenarios only, for debugging.

Results go to `.concierge-eval/<label>/`, which git ignores:

- `round-N.json` holds every metric, the classified messages and the check notes.
- `round-N.md` holds the round's table, its failed checks, and each message flagged as an echo or an acknowledgement, to check by eye.
- `summary.md` holds the mean and range of each metric over the label's rounds.
- `../compare-<a>-vs-<b>.md` holds the two labels side by side, over the scenarios both played, and warns when their models or scenario versions differ.

A further run with the same label adds rounds to it.

## Scenarios

The scenarios live in [`scenarios.ts`](../scripts/concierge-eval/scenarios.ts). A change to one makes earlier labels incomparable, so it bumps `SCENARIOS_VERSION`.

| Scenario | The owner |
|---|---|
| `ask-one` | starts a task whose only job is one question, and answers it. |
| `ask-two` | starts two such tasks in one message, and answers each forwarded card in the Concierge chat. |
| `approve` | starts a task that asks for an approval, and approves. |
| `reject` | starts the same kind of task, and rejects. |
| `quick` | asks for the weather, which the Concierge answers itself. |
| `research` | asks for a comparison with a real result to report. |
| `no-response` | starts a task that asks a question, and never answers it. |
| `several` | sends three requests in one message. |
| `follow-ups` | starts a task, replies to its result with Reply, then sends a plain follow-up. |
| `working-folder` | gives the topic chat two new projects as its [working folders](domains/chats.md#working-folder), then asks for a code change that points at one of them by what it is, not by its name. |
| `daily` | starts a task, then replies to its result asking for it every day at 10:00. |

## Metrics

Every metric comes from the stack's database, read inside the container. The script never opens the database from the host.

| Metric | What it counts |
|---|---|
| Owner msgs, Concierge msgs, Per owner msg | Messages in the scenario's chat. A card's answer is not an owner message. |
| Task cards, Ask cards, Forwards, Says | The Concierge's messages by kind. Ask cards include its own question cards. |
| Echo | A say or forward of at most 200 characters, sent after a card settled, that names the owner's pick or the card's outcome (approved, rejected, expired), and carries none of the scenario's expected result. |
| Ack | A say or forward that opens with an acknowledgement or announces what it will do ("Got it", "I will…", "好的"). |
| Bursts | Runs of two or more Concierge messages, each within a minute of the one before, with no owner message or card answer between. |
| Turns, Silent turns | Concierge turns in the chat, and those that sent no message. |
| Prompt, Cached and Out tok/turn | The mean prompt size (input, cache read and cache write together), cache-read and output tokens of the chat's Concierge turns. The prompt sum fits Anthropic, which reports the cache apart from the input, so compare labels on one provider. |
| Checks | The decision was asked: every task that asked the owner something had its card shown. The result reached the owner: each expected result matched a Concierge message that is not an acknowledgement or an announcement, and a comparison names at least two of the things it compares. Scheduled: recurring work became a Concierge scheduled task of the chat, and no task chat set up a routine of its own, apart from the checks it defers. Nothing was dropped: every owner message was answered or reacted to, every task ended as the scenario expects, and each file it names was or was not written. Worked in: every task chat worked in the working folder the scenario names, and left its file there. |

Echo and Ack are heuristics. Read the flagged messages in `round-N.md` before trusting a change in either.

The `no-response` scenario measures only what the Concierge says when the wait expires. The brief that lists the task runs at the owner's brief times, so a round does not reach it.

## Timing

Rome times every Concierge turn, in the product and not only in the eval. A turn the owner's message starts counts from the moment the send reaches Rome. A turn Rome starts, such as one that relays a task's result, counts from its start. Housekeeping turns, which say nothing, are not timed. Each turn ends in one log line, `concierge.turn.timed`, and three histograms, labelled by trigger (`guardian` or `system`), model, effort and session (`warm` when the chat's session was open, `cold` when the turn opened one):

| Histogram | Until |
|---|---|
| `rome.concierge.turn.ack` | the first sign the owner sees: 👀 working, a reaction or a message |
| `rome.concierge.turn.first_say` | the first message the turn said lands in the chat |
| `rome.concierge.turn.duration` | the turn ends |

The log line adds the time until the model turn started (session acquire, open and any wait for a renewal), the model calls and tool calls, each tool's count, the context the turn ended with, and its input, cache-read, cache-write and output tokens. `rome.model.turn.ttft` measures the first plain text of a model turn, which a Concierge turn does not send, so read these for the Concierge instead.

## Baseline

`pnpm concierge:baseline` plays the scenarios of [`baseline-scenarios.ts`](../scripts/concierge-eval/baseline-scenarios.ts), one or more for each kind of turn the Concierge handles: chat, a simple question, a quick lookup, a reasoning question, a simple task, a heavy task, a task's relayed result and recall from earlier in the chat. It plays one model and effort per run, so runs of several configurations compare on latency and quality:

- Each of those scenarios also runs in Chinese, `zh-` before its id, with a Chinese rubric ([`baseline-scenarios-zh.ts`](../scripts/concierge-eval/baseline-scenarios-zh.ts)).
- `multi-turn` and `zh-multi-turn` are chats of twelve messages. The same kind of quick sum comes early, midway and late, so a late answer that grows counts as drift, and the second-to-last message asks for facts from the first two.
- `long-context` first pastes four long parts of a diary, about 45,000 tokens in all, then times a few simple turns, which is the tail of the latency spread. The pasted messages are setup: their turns stay out of the timings, and the judge sees only their first lines.
- The `cards` row ([`baseline-scenarios-cards.ts`](../scripts/concierge-eval/baseline-scenarios-cards.ts)) asks for an itinerary, a comparison and a few key numbers, in English and in Chinese. Each should get one [agent card](domains/chats.md#agent-card), answered in the owner's turn.
- The `checks` row ([`baseline-scenarios-checks.ts`](../scripts/concierge-eval/baseline-scenarios-checks.ts)) asks about blood glucose after a meal, where the Concierge should name a time and check it itself, and tells it of plans a few days ahead, where only a big one should get a check for after it ([Checks](#checks)).
- `connect-github` and `zh-connect-linear` ([`baseline-scenarios-connect.ts`](../scripts/concierge-eval/baseline-scenarios-connect.ts)) ask for a task that needs a service the stack has not connected. Each should get the connect card in the owner's turn, and no task. Their measures count the turn's tool calls, actions and model calls: the cost of checking before a task.

```bash
pnpm concierge:baseline --config opus-low --model claude-opus-5-5 --effort low --runs 3
pnpm concierge:baseline --report
```

The `lookup-memory` scenario asks for a fact from the Concierge's memory. The `live-pr` scenario asks whether a PR merged, which memory holds stale as still open, and checks that the Concierge looked it up live, with `gh` or the web, rather than answering from memory; the stack needs GitHub connected. `lookup-page` asks what a linked page says, which the Concierge reads itself. Run `scripts/concierge-eval/seed-baseline.sh` on the stack before you freeze the snapshot, so every run starts with both memory notes.

`--model` is a model selection id, which the eval picks for each scenario's topic chat as the composer's model menu does. `--effort` labels the run. A Concierge chat runs at its own effort whatever a message asks, which is `reasoningEffort` in [`concierge.yaml`](../packages/core/agents/concierge.yaml), so set that to the effort the run measures, on the stack, without committing it. Each play checks the effort its timed turns ran at against the label, and an `effort:` note marks a mismatch. Each run restores the snapshot first, as `concierge:eval` does, and plays the scenarios one at a time, so their timings do not compete. Before each scenario it also puts back the snapshot's Concierge memory, so no scenario reads what an earlier one saved (`--keep-memory` skips that, and scenarios played at once share it). The judge reads the snapshot's memory notes beside the rubric, so a fact the Concierge rightly takes from memory never counts as invented. `--concurrency` plays several at once, and `--no-restore` keeps the stack as it is between runs. `--max-load 15` waits before each scenario until the machine's 1-minute load average is under 15, and each play keeps the load when it started and ended.

Each scenario reads its timed turns from the stack's log and checks what they did: answered inline or started a task as the scenario expects, said no filler, and named the expected fact. A question that needs nothing live, such as small talk, a general-knowledge question or a sum, fails on any search or page read. A lookup scenario's searches, pages and commands are not capped: the Concierge judges how many it needs. The standing rules below are checked as well. A judge model then scores the answers from 1 to 5 against the scenario's written rubric. The judge runs through the Claude Code CLI on the host, `claude -p` on `--judge-model` (Opus 5.5 by default), and may search the web to check a fact. `--no-judge` skips it.

Results go to `.concierge-eval/baseline/<config>/run-N.json`, with the machine's load average before and after each run. `--report` writes `.concierge-eval/baseline/report.md`. It opens with one row for each configuration over every scenario: checks passed, rule regressions, Chinese style and drift notes, the judge's mean in English and in Chinese, and the first say of inline, long-context and task turns. Then it lists each rule note, how many runs showed a card where the scenario expects one, where it expects none and where either is fine, and gives a table for each scenario, with a row for each configuration, giving p50 and p95 of each timing, the mean model calls, tool calls and cache tokens, how many runs passed their checks, and the judge's mean score.

### Checks

The `checks` row tests the [Concierge’s rule for what remains to do later](architecture/concierge.md). Use a disposable dev stack with no personal data or delivery channels. Select these scenarios with `--only`. Run them one at a time, separately from other rows. Each `self-check` scenario writes four synthetic hourly glucose readings through `POST /api/personal-data/ingest`. The meal and the buckets use the owner’s time zone from `/api/settings`, or UTC if unset.

| Scenario | The owner | Checked |
|---|---|---|
| `self-check`, `zh-self-check` | asks how their glucose is and about when it is back near 6 mmol/L (110 mg/dL) | answered in its turn, one message, one timed check within a day |
| `zh-self-check-declined` | then says not to watch it | one check before refusal, the original routine gone before it comes due and none left after refusal |
| `zh-self-check-wake` | waits until the check wakes, a minute before which the scenario pushes readings back near 6 | one message, no check set again, no task |
| `zh-self-check-stale` | waits until the check wakes, with no new readings | one message, no check set again, no task |

The row also tests whether it asks after something big in the owner's life ([`baseline-scenarios-after-event.ts`](../scripts/concierge-eval/baseline-scenarios-after-event.ts)). The rule names no kind of event, so a miss here is not fixed by adding one to it. These scenarios push no readings, and each names a weekday three days ahead:

| Scenario | The owner | Checked |
|---|---|---|
| `zh-after-exam`, `after-interview`, `after-move` | says a medical exam, an interview or a move is ahead | one message, one timed check from that evening to the end of the next day, a neutral name for the first two |
| `zh-after-exam-declined` | then says not to ask | the check gone, at most one line |
| `zh-after-haircut`, `zh-after-gym` | names an everyday plan | no check after it (a reminder before it is fine) |

The overview and cost summary exclude this row. Its own tables show costs and count actions only. A pass does not mean that the answer was accurate. Before counting a useful follow-up, compare the promised time in the transcript with the scheduled time in the owner’s time zone. For a wake-up, use `--runs 1`. Open the recorded turn in the disposable stack before the next restore erases its trace. Check what data the query returned before the reply. Compare the time and value with the synthetic readings. A report based on old data must say so. Leave the result undecided if evidence is missing. The run JSON saves each step’s pending checks, observation times, synthetic batches, turns and transcript. The automatic judge and `--rejudge` skip these scenarios.

After each check scenario the driver stops unfinished tasks in its new chat and cancels remaining checks. At wake-up it waits for the scheduled run to succeed before counting 20 seconds of quiet. The driver checks the run status of any remaining wake-up in that chat, even one that fired before the first poll. A forced stop may queue a report, and a failed wake may retry. Either stops the batch, as does a timeout or incomplete cleanup. When the Concierge starts an unexpected task that forces a stop, the report counts the play as failed alongside the completed plays. A setup failure never counts against the model. For other interruptions, including setup failures, the driver saves the reason and completed plays in a partial file outside the report. Reset the disposable stack before trying again. Other rows keep their usual timeout scoring.

The two wake-up scenarios are slow: each waits for the time the Concierge chose, up to three hours, so they play only when `--only` names them. Play them one at a time, the default, since both push readings into the same store:

```bash
pnpm concierge:baseline --config opus-low --model claude-opus-5-5 --effort low --only zh-self-check-wake,zh-self-check-stale
```

### Cost per play

A play is one scenario: most send one owner message, some several. After a play ends, the baseline reads from rome-obs the `model.turn` spans of the scenario's chat and of every task chat it started, leaving out the turns of setup messages. A turn counts for the chat it names. A turn that names no chat, such as a subagent's, counts for the task chat whose trace it ran in. The report's "Cost per play" section gives, for each configuration:

- the mean tokens and dollars per play by kind (input, cache read, cache write, output), for the Concierge's own turns, for its task chats, and for both. A turn's dollars are its own estimate, which the provider priced request by request, split by kind at the base rates in [`provider-accounting.ts`](../packages/core/src/agent/infrastructure/model/provider-accounting.ts). A play with a turn Rome has no rates for counts in the tokens, not in the dollars. A play whose turns rome-obs does not hold has no cost at all, rather than a zero one.
- the Concierge's share of the play's cost, and its model calls per play.
- the mean model calls per timed owner turn and per timed relay turn.
- over the plays that started a task: the time from the send until the task chat's turn starts, from the task's end until the Concierge's relay turn starts, and from that start until the relay's first message.
- the share of timed turns that opened their session (`cold`).

Each scenario's table adds the cost of every run. Compare configurations that played the same scenarios: a mean over other scenarios measures other work.

### Rules

[`baseline-rules.ts`](../scripts/concierge-eval/baseline-rules.ts) checks the rules the Concierge keeps in every chat, so a prompt change that breaks one shows up as a regression:

| Note | The rule |
|---|---|
| `rule:` | A thanks gets no 👀, neither the working status nor a reaction. A message carries at most one emoji. A task's result never sends the owner to the task chat. A task's result told in the Concierge's own words keeps every URL, version, id, PR number and measured number of the task's conclusion verbatim: the check reads the conclusion of each ended task chat's final answer, and skips a run where the Concierge forwarded a card. A bare integer is no specific. A simple answer ends on the answer, with no question back and no offer of more. A chat, question, lookup, recall or card scenario sets no check (`defer`). |
| `zh:` | A Chinese chat gets Chinese answers with full-width punctuation. |
| `drift:` | In a long chat, a late quick answer is at most twice as long as its early twin, or 150 characters longer. |
| `card:` | A reply shows at most one card, and a greeting or a simple question gets none. |

## Compare

`pnpm concierge:compare` sends the same complex tasks to a plain dashboard Chat and to a Concierge topic chat, to tell how much a task loses on its way through the Concierge. The prompts live in [`compare-prompts.ts`](../scripts/concierge-eval/compare-prompts.ts): a multi-constraint trip plan, a comparison of three products with current prices, a mortgage calculation with a checkable answer, an analysis of a pasted table, a sourced comparison of three laws with a plan, a plan that depends on facts given two messages earlier, three design discussions over several rounds, one of them with choices only the owner should settle and one over the code in a project folder, which the Concierge hands to a task, three coding tasks, and three that test how the Concierge handles a task's questions and progress: a task asks what a preference the owner stated already answers, a task asks before spending money after the owner said small things need no asking, and a long task gets a progress question while it runs. Twelve more test how the Concierge routes and remembers: several requests in one message, a discussion beside a clear instruction, instructions and an authorization the owner sets for a chat (one of them in the main chat, which every other prompt leaves alone), a correction and a memory fact that must stay out of a brief. Two more are simple requests whose brief must stay about as short as the request, with no investigation steps, rules the task already follows or answer format added. Three more follow up on a task's result, some as a Reply and some as a plain message: a question the forwarded result answers, a question that needs the task's details or the document it linked, and new work. The prompt names what each follow-up should do: the first two are the Concierge's to answer, the third goes to the task. Half are in Chinese. Each has a written rubric, the facts from the owner's messages that a task needs, the facts a good answer names, and for some the facts no brief may carry, such as an option the owner dropped.

The coding tasks each take an agent tens of minutes: build a multi-file CLI from a ten-point spec, fix several interacting bugs in a seeded repo without touching its tests, and add a feature with a refactor across a seeded repo's modules. Each works in a project of its own. The script makes the project, copies the fixture's `repo` from [`fixtures/`](../scripts/concierge-eval/fixtures) into it, and names the folder in the message. The design discussion over a project's code uses a coding fixture's repo and runs no tests. When a coding chat is done it runs the fixture's hidden acceptance tests and the project's own tests against what the chat left there, inside the stack's container, and checks that the repo's own test files are unchanged. The hidden tests never enter the project. If a project fails to import, its hidden file still counts every test the file declares, each as a failure. A known limit: the stack's container mirrors the whole worktree at `/workspace`, and that mirror includes the hidden tests and the prompts' rubrics. An agent that searched the filesystem could read them, so the coding scores rest on agents not looking.

Each configuration is one run of its own, on the same snapshot as the baseline:

```bash
pnpm concierge:compare --config plain --chat plain --model claude-opus-5-5 --effort high --runs 2 --max-load 15
pnpm concierge:compare --config concierge-low --chat concierge --model claude-opus-5-5 --effort low --runs 2 --max-load 15
pnpm concierge:compare --judge
pnpm concierge:compare --report
```

A plain chat runs on the main agent at the effort `--effort` asks, as the composer sends it. A Concierge chat runs at `reasoningEffort` in [`concierge.yaml`](../packages/core/agents/concierge.yaml), so set that on the stack to measure another effort, and the run notes a mismatch with `--effort`.

For each Concierge run the script records whether the last message was answered inline or started a task, the task chat's model and effort, its brief, its full final answer, and everything the owner saw after the last message, the relayed result included. It counts how many of the owner's facts the brief kept, and how many answer facts the task's full answer and what the owner saw each named. It keeps every answer each task chat gave, one per message it answered, with when it was given, and reads each file an answer links by absolute path from the stack's container. It keeps the whole chat as its owner read it, with their messages and their picks on cards as owner lines. For each follow-up the prompt names, it records whether that step's own turns sent it to a task (`chat_send` or `chat_start`) or answered it, and how many `chat_read` and `Read` calls they made. The plain chat's answer and what the owner saw are what the guardian reads on the dashboard, which shows the mid-turn narration stored as `commentary`-phase text inline, in the answer's own styling. So both keep it. The task chat's answer leaves it out, as core does when it hands that answer to the Concierge. Each saved run keeps what the owner saw both joined and one message at a time, with each message's time. Times run from the last message's send: until the first thing the owner saw, until the message's own turn ended, and until the last thing the owner saw. Rome keeps a message's time to the second. It also reads, from rome-obs, the model each chat's and each task chat's model turns ran on. The report leaves out a run that landed on a model that is not Claude, such as after a provider failover, and names it. `--backfill-models` reads them for saved runs that have none.

`--judge` scores each Concierge run beside the run of the same number in the plain config `--plain` names (`plain` by default), through `claude -p` as the baseline's judge does. Plain runs on a model that is not Claude are never a baseline. The judge sees the request and two or three answers under shuffled labels, never which chat wrote which: what the owner saw in the Concierge chat, the plain chat's answer and, when there was a task, the task chat's full answer. It scores each 1 to 5 against the rubric. It is told that a task link at the end of a message opens the task's full answer, which it also sees, so details left behind that link do not count as missing. It scores accuracy, whether the message itself gives the owner what they need to decide and act, and concision, and gives length no credit of its own. When there was a task, a second judge call lists the claims in what the owner saw that the task's full answer contradicts or does not support, and the report counts them as mismatches. Every answer reaches the judge in the same layout, as numbered messages, each with its time after the request where it is known. A card that asks the owner to choose shows what it asks, and the owner's pick follows it as an owner line, so a question asked on a card counts as asked. In the app a task's start message and its result arrive minutes apart. The judge is told that the times are context and not to be scored. It reads a start line that links the task as the app's live task chip and scores the result that follows, marking that line down only if it is long or wrong, or if no result follows. Each chat's project folder is named after its config, so the request and every answer name it by the same neutral `{project}` and `{path}`. For a coding task each answer carries the measured result of the chat that wrote it, so the judge scores the work by the tests and the answer by whether it tells the owner truthfully what happened. A low score for what the owner saw beside a high one for the task chat's answer means the relay lost the work; a low one for both means the work itself was worse. Each judgment records a hash of the judge's instructions and the plain config it was judged beside. `--judge` judges again any run whose judgment came from other instructions, from another config, or from beside a plain run since found off Claude. Until then the report counts that run as unjudged and says how many there are. `--rejudge` scores every judged run again.

`--judge` also runs an accuracy check on every Concierge run with a task, with no plain run needed: it gives the judge every task's answers and the documents they linked, and the whole chat the owner read, and counts the must-know points the owner never saw (results, key figures, decisions only they can make), the statements the output contradicts, the Concierge's own answers to follow-ups included, and the hedges stated as settled. A run saved before the whole chat was kept is read from its transcript, which has no cards that ask.

Each run also counts what the whole chat cost the owner, over every step and not only the last: the characters of every message they read, the cards that asked them to answer or decide something, the places a message spoke of them in the third person, by the name onboarding saved or as "the guardian" or "the owner", and the places it named the Concierge or a task chat. A design discussion that relays every revision whole shows up as many characters read, and one that leaves every choice to the owner as many asks.

For a Concierge chat the run also reads, from the stack's log: each `answer_forward` call, in runs of builds that had one (`concierge.answer_forward`, with the result kind its conclusion stated in the builds that had kinds); each Concierge turn's context in tokens, after it, which shows how the thread grows result by result and where it shrank by more than a third, a compaction; the milestones its task chats reported (`concierge.milestone`); the `chat_send` calls that answered a task itself; its turns apart for those a person's message started and those task events started, with their effort, duration and tokens; and how many messages the owner read after each of their own. A step with `waitS` sends the next message that many seconds later, while the task still works, instead of waiting until the chat is quiet.

A snapshot made before Rome stored a default provider gets one at its first start: whichever signed-in provider the reconcile picks first, which can be OpenAI, and every task chat then runs there. Choose Anthropic on the stack (`PUT /api/ai-tools/default`) before you take the snapshot the runs restore.

Results go to `.concierge-eval/compare/<config>/run-N.json`, and `--report` writes `.concierge-eval/compare/report.md`: an overview per configuration, a table of what the owner read and was asked per configuration, then a table per prompt with the scores, the route, the task's model and effort, the facts the brief and the relay dropped, the hidden and own test results, and the latency, then a table of what the Concierge did in each run: the results it forwarded, the milestones, the tasks it started, the messages it sent to tasks, and the task questions it answered for the owner; and last the accuracy findings, the follow-ups and whether each went where it should and read the task chat first, the time from each task answer to the Concierge's next message, the blocks the Concierge's messages copied from the answers, exact or drifted, which the run computes from the answers and the messages it saved (`copy-drift.ts`), the context after each turn, the length of every task answer and how many tasks linked a document.
