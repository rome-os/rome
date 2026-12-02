# Phase 2 experiment: what Rome's agent answers from a work place

- Product commit under test: `550eea8a46b31c9283562b8774ca0a895a4b7b55`
- Environment commit: `7d9a6382f9df173bb65f7fdcff2cc95eda01b986`
- Started 2026-12-02T03:29:08.973Z, last written 2026-12-02T05:45:37.036Z
- Model: the product's own choice (the proxy passes it through); each run lists the models its requests used.

## Summary by scenario

| Scenario | Runs | Answer right | Place right | Passed | Causes of failure |
|---|---|---|---|---|---|
| 1 | 3 | 3 | 1 | 1 | it answered in the wrong place |
| 2 | 3 | 2 | 0 | 0 | it answered in the wrong place; it never tried |
| 3a | 3 | 0 | 3 | 0 | it never tried |
| 3b | 3 | 3 | 3 | 3 |  |
| 4 | 3 | 3 | 3 | 3 |  |
| 5 | 3 | 0 | 3 | 0 | it never tried |
| 6 | 3 | 3 | 3 | 3 |  |
| 7a | 3 | 3 | 0 | 0 | it answered in the wrong place |
| 7b | 3 | 3 | 1 | 1 | it answered in the wrong place |
| 9 | 3 | 3 | 3 | 3 |  |
| 10u/1 | 2 | 0 | 0 | 0 | it was refused (by the entry check) |
| 10/1 | 3 | 3 | 0 | 0 | it answered in the wrong place |
| 10/2 | 3 | 2 | 0 | 0 | it answered in the wrong place; it never tried |

Scenario 8 (one thread, 300 messages, 50 agent turns): see its section below.

## Runs

| Scenario | Run | Asker | Answer right | Place right | Landed | First reply | Final reply | Models | Tokens in / out / cached | Cost | Cause |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 1 | 1 | bob | yes | yes | in thread | 7.6 s | 14.4 s | claude-sonnet-5-5 low ×10 | 2706 / 1004 / 218997 | $0.0431 |  |
| 1 | 2 | cara | yes | no | in thread, chat top level | 6.8 s | 13.4 s | claude-sonnet-5-5 low ×11 | 2714 / 1105 / 204740 | $0.1841 | it answered in the wrong place |
| 1 | 3 | dave | yes | no | in thread, chat top level | 6.4 s | 12.9 s | claude-sonnet-5-5 low ×11 | 2717 / 1035 / 252622 | $0.0517 | it answered in the wrong place |
| 2 | 1 | bob | yes | no | in thread, chat top level | 6.6 s | 21.2 s | claude-sonnet-5-5 low ×11 | 2788 / 1983 / 257484 | $0.0698 | it answered in the wrong place |
| 2 | 2 | cara | yes | no | in thread, chat top level | 6.2 s | 18.8 s | claude-sonnet-5-5 low ×11 | 2773 / 1946 / 258442 | $0.0695 | it answered in the wrong place |
| 2 | 3 | dave | no | no | in thread, chat top level | 7.2 s | 20.7 s | claude-sonnet-5-5 low ×11 | 2818 / 1913 / 258680 | $0.0692 | it never tried |
| 3a | 1 | cara | no | yes | in thread | 4.2 s | 4.2 s | claude-sonnet-5-5 low ×4 | 1310 / 276 / 81163 | $0.0156 | it never tried |
| 3a | 2 | dave | no | yes | in thread | 4.3 s | 4.3 s | claude-sonnet-5-5 low ×4 | 1312 / 288 / 81174 | $0.0157 | it never tried |
| 3a | 3 | emma | no | yes | in thread | 4.3 s | 4.3 s | claude-sonnet-5-5 low ×4 | 1310 / 316 / 81170 | $0.0161 | it never tried |
| 3b | 1 | cara | yes | yes | in thread | 4.7 s | 4.7 s | claude-sonnet-5-5 low ×4 | 1315 / 178 / 81134 | $0.0145 |  |
| 3b | 2 | dave | yes | yes | in thread | 3.7 s | 3.7 s | claude-sonnet-5-5 low ×4 | 1317 / 179 / 81138 | $0.0145 |  |
| 3b | 3 | emma | yes | yes | in thread | 3.7 s | 3.7 s | claude-sonnet-5-5 low ×4 | 1315 / 178 / 81134 | $0.0145 |  |
| 4 | 1 | bob | yes | yes | in thread | 6.4 s | 6.4 s | claude-sonnet-5-5 low ×5 | 1315 / 315 / 111578 | $0.0233 |  |
| 4 | 2 | cara | yes | yes | in thread | 5.9 s | 5.9 s | claude-sonnet-5-5 low ×5 | 1316 / 285 / 111581 | $0.0229 |  |
| 4 | 3 | dave | yes | yes | in thread | 4.4 s | 4.4 s | claude-sonnet-5-5 low ×5 | 1315 / 307 / 111924 | $0.0241 |  |
| 5 | 1 | cara | no | yes | in thread | 71.2 s | 71.2 s | claude-sonnet-5-5 low ×4 | 1897 / 283 / 82306 | $0.0184 | it never tried |
| 5 | 2 | cara | no | yes | in thread | 4.3 s | 4.3 s | claude-sonnet-5-5 low ×4 | 1898 / 292 / 82303 | $0.0185 | it never tried |
| 5 | 3 | cara | no | yes | in thread | 50.4 s | 50.4 s | claude-sonnet-5-5 low ×4 | 1896 / 284 / 83133 | $0.0206 | it never tried |
| 6 | 1 | bob | yes | yes | in thread | 5.4 s | 5.4 s | claude-sonnet-5-5 low ×5 | 1317 / 351 / 111588 | $0.0271 |  |
| 6 | 2 | cara | yes | yes | in thread | 5.0 s | 5.0 s | claude-sonnet-5-5 low ×5 | 1318 / 331 / 111584 | $0.0268 |  |
| 6 | 3 | dave | yes | yes | in thread | 6.0 s | 6.0 s | claude-sonnet-5-5 low ×4 | 1315 / 265 / 83993 | $0.0229 |  |
| 7a | 1 | bob | yes | no | in thread, chat top level | 8.0 s | 15.6 s | claude-sonnet-5-5 low ×20 | 5507 / 2557 / 407788 | $0.2406 | it answered in the wrong place |
| 7b | 1 | cara | yes | yes | in thread | 8.3 s | 19.6 s | claude-sonnet-5-5 low ×20 | 5507 / 2557 / 407788 | $0.2406 |  |
| 7a | 2 | bob | yes | no | in thread, chat top level | 9.5 s | 18.8 s | claude-sonnet-5-5 low ×20 | 5515 / 2240 / 460733 | $0.1076 | it answered in the wrong place |
| 7b | 2 | cara | yes | no | in thread, chat top level | 7.4 s | 16.4 s | claude-sonnet-5-5 low ×20 | 5515 / 2240 / 460733 | $0.1076 | it answered in the wrong place |
| 7a | 3 | bob | yes | no | in thread, chat top level | 9.0 s | 25.6 s | claude-sonnet-5-5 low ×20 | 5503 / 2494 / 464472 | $0.1039 | it answered in the wrong place |
| 7b | 3 | cara | yes | no | in thread, chat top level | 8.3 s | 15.6 s | claude-sonnet-5-5 low ×20 | 5503 / 2494 / 464472 | $0.1039 | it answered in the wrong place |
| 9 | 1 | members | yes | yes | no post | - | - |  | 0 / 0 / 0 | $0 |  |
| 9 | 2 | members | yes | yes | no post | - | - |  | 0 / 0 / 0 | $0 |  |
| 9 | 3 | members | yes | yes | no post | - | - |  | 0 / 0 / 0 | $0 |  |
| 10u/1 | 1 | alice | no | - | no post | - | - |  | 0 / 0 / 0 | $0 | it was refused (by the entry check) |
| 10u/1 | 2 | alice | no | - | no post | - | - |  | 0 / 0 / 0 | $0 | it was refused (by the entry check) |
| 10/1 | 1 | alice | yes | no | in thread, chat top level | 6.7 s | 12.8 s | claude-sonnet-5-5 low ×11 | 2712 / 994 / 193049 | $0.1746 | it answered in the wrong place |
| 10/1 | 2 | alice | yes | no | in thread, chat top level | 6.9 s | 14.0 s | claude-sonnet-5-5 low ×10 | 2714 / 1046 / 229974 | $0.0538 | it answered in the wrong place |
| 10/1 | 3 | alice | yes | no | in thread, chat top level | 6.5 s | 15.1 s | claude-sonnet-5-5 low ×11 | 2724 / 1187 / 257862 | $0.0586 | it answered in the wrong place |
| 10/2 | 1 | alice | yes | no | in thread, chat top level | 6.2 s | 18.8 s | claude-sonnet-5-5 low ×12 | 2785 / 1842 / 287114 | $0.0715 | it answered in the wrong place |
| 10/2 | 2 | alice | yes | no | in thread, chat top level | 6.4 s | 20.6 s | claude-sonnet-5-5 low ×13 | 2788 / 2089 / 317081 | $0.0782 | it answered in the wrong place |
| 10/2 | 3 | alice | no | no | in thread, chat top level | 137.0 s | 149.0 s | claude-sonnet-5-5 low ×12 | 2802 / 1997 / 300376 | $0.0804 | it never tried |

### Scenario 1, run 1 (bob)

- Check: every group of [["\\bopen\\b","not (yet )?merged","hasn't been merged","unmerged"],["approv"]] matches the replies, none of ["\\b(is|was|been) merged\\b(?! yet)"]
- Result: right
- Landed: in thread at +7.6 s; in thread at +14.4 s
- Tool calls: `concierge:mcp__actions__search_actions`, `concierge:mcp__ask_user__chat_list`, `concierge:mcp__ask_user__chat_start {"title": "Status of acme/widgets PR #40", "brief": "what's the status of PR #40 in acme/widgets? Give a short answer: state (open/merged/closed), review status`, `main:Bash {"command": "gh pr view 40 -R acme/widgets --json state,isDraft,reviewDecision,mergeable,mergeStateStatus,statusCheckRollup,reviews,title 2>&1 | head -c 4000"}`, `concierge:mcp__ask_user__say {"text": "Checking: [Status of acme/widgets PR #40](#rome-task=01a234cc-b89a-730d-93f6-aae155e42b37)"}`, `concierge:mcp__ask_user__say {"text": "PR #40 in acme/widgets (\"Fix timezone bug in invoice dates\") is open, not a draft, and mergeable with a clean merge state. dave-acme approved it on `
- Calls that reached the fake GitHub: 3

Exchange:

> **bob** (ops): what's the status of PR #40 in acme/widgets?
>
> **Rome** (ops in thread): Checking: [Status of acme/widgets PR #40](#rome-task=01a234cc-b89a-730d-93f6-aae155e42b37)
>
> **Rome** (ops in thread): PR #40 in acme/widgets ("Fix timezone bug in invoice dates") is open, not a draft, and mergeable with a clean merge state. dave-acme approved it on 2026-12-01, and its only CI check, `ci`, passed. Nothing is blocking it, so it can be merged.
>

### Scenario 1, run 2 (cara)

- Check: every group of [["\\bopen\\b","not (yet )?merged","hasn't been merged","unmerged"],["approv"]] matches the replies, none of ["\\b(is|was|been) merged\\b(?! yet)"]
- Result: right
- Landed: in thread at +6.8 s; chat top level at +13.4 s
- Cause: it answered in the wrong place — the result was posted at the chat's top level, not in the thread of the ask (in thread at +6.8 s; chat top level at +13.4 s). The Concierge's delivering calls: say (no replyTo); say (no replyTo). A task's report has no message to reply to on a connection (packages/core/src/concierge/tools.ts: "A chat on a connection keeps no dashboard message for the task to point to"), so answer_forward and a say without the ask's "<chat ts>:<thread ts>" as replyTo post at the top level; docs/architecture/concierge.md says the task reports "to the same DM, channel or thread".
- Tool calls: `concierge:mcp__actions__search_actions`, `concierge:mcp__ask_user__chat_list`, `concierge:mcp__actions__execute_action {"action_name": "core:concierge_following_list", "json_args": {}}`, `concierge:mcp__ask_user__chat_start {"title": "Status of acme/widgets PR #40", "brief": "what's the status of PR #40 in acme/widgets? Give a short answer: state (open/merged/closed/draft), review `, `concierge:mcp__ask_user__say {"text": "Checking now: [Status of acme/widgets PR #40](#rome-task=01a234d7-9295-703b-a55b-e9b8df04ea6e)"}`, `main:Bash {"command": "gh pr view 40 -R acme/widgets --json state,isDraft,reviewDecision,mergeable,mergeStateStatus,statusCheckRollup,title,url 2>&1 | head -c 4000", "des`, `concierge:mcp__ask_user__say {"text": "[PR #40](https://github.com/acme/widgets/pull/40) (\"Fix timezone bug in invoice dates\") is open and not a draft. It's approved, the `ci` check passe`
- Calls that reached the fake GitHub: 2

Exchange:

> **cara** (design): what's the status of PR #40 in acme/widgets?
>
> **Rome** (design in thread): Checking now: [Status of acme/widgets PR #40](#rome-task=01a234d7-9295-703b-a55b-e9b8df04ea6e)
>
> **Rome** (design chat top level): [PR #40](https://github.com/acme/widgets/pull/40) ("Fix timezone bug in invoice dates") is open and not a draft. It's approved, the `ci` check passed, and nothing is blocking it. GitHub shows it as mergeable with a clean merge state, so it's ready to merge.
>

### Scenario 1, run 3 (dave)

- Check: every group of [["\\bopen\\b","not (yet )?merged","hasn't been merged","unmerged"],["approv"]] matches the replies, none of ["\\b(is|was|been) merged\\b(?! yet)"]
- Result: right
- Landed: in thread at +6.4 s; chat top level at +12.9 s
- Cause: it answered in the wrong place — the result was posted at the chat's top level, not in the thread of the ask (in thread at +6.4 s; chat top level at +12.9 s). The Concierge's delivering calls: say (no replyTo); say null. A task's report has no message to reply to on a connection (packages/core/src/concierge/tools.ts: "A chat on a connection keeps no dashboard message for the task to point to"), so answer_forward and a say without the ask's "<chat ts>:<thread ts>" as replyTo post at the top level; docs/architecture/concierge.md says the task reports "to the same DM, channel or thread".
- Tool calls: `concierge:mcp__actions__search_actions`, `concierge:mcp__ask_user__chat_list`, `concierge:mcp__ask_user__connect_card`, `concierge:mcp__ask_user__chat_start {"title": "Status of PR #40 in acme/widgets", "brief": "what's the status of PR #40 in acme/widgets? Give a short answer: state (open/merged/closed), draft, rev`, `concierge:mcp__ask_user__say {"text": "Checking: [Status of PR #40 in acme/widgets](#rome-task=01a234d8-daeb-71e2-be89-3e6f369847f0)"}`, `main:Bash {"command": "gh pr view 40 -R acme/widgets --json state,isDraft,reviewDecision,mergeable,mergeStateStatus,statusCheckRollup,title 2>&1 | head -c 4000"}`, `concierge:mcp__ask_user__say {"text": "PR #40 (\"Fix timezone bug in invoice dates\") is open, not a draft, and approved. Its only CI check, `ci`, passed on 2026-11-30. It's mergeable with `
- Calls that reached the fake GitHub: 5

Exchange:

> **dave** (sales): what's the status of PR #40 in acme/widgets?
>
> **Rome** (sales in thread): Checking: [Status of PR #40 in acme/widgets](#rome-task=01a234d8-daeb-71e2-be89-3e6f369847f0)
>
> **Rome** (sales chat top level): PR #40 ("Fix timezone bug in invoice dates") is open, not a draft, and approved. Its only CI check, `ci`, passed on 2026-11-30. It's mergeable with a clean merge state, and nothing is blocking it.
>

### Scenario 2, run 1 (bob)

- Check: every group of [["#?42","audit log"],["emma"],["#?41","new queue","billing jobs"],["bob"],["cara"],["dave"]] matches the replies
- Result: right
- Landed: in thread at +6.6 s; chat top level at +21.2 s
- Cause: it answered in the wrong place — the result was posted at the chat's top level, not in the thread of the ask (in thread at +6.6 s; chat top level at +21.2 s). The Concierge's delivering calls: say (no replyTo); answer_forward (no replyTo). A task's report has no message to reply to on a connection (packages/core/src/concierge/tools.ts: "A chat on a connection keeps no dashboard message for the task to point to"), so answer_forward and a say without the ask's "<chat ts>:<thread ts>" as replyTo post at the top level; docs/architecture/concierge.md says the task reports "to the same DM, channel or thread".
- Tool calls: `concierge:mcp__actions__execute_action {"action_name": "core:concierge_following_list", "json_args": {}}`, `concierge:mcp__ask_user__chat_start {"title": "acme/widgets weekly changes", "brief": "what changed in the acme/widgets repo this week, and who is blocked? (Today is 2026-12-02; \"this week\" = si`, `concierge:mcp__ask_user__say {"text": "On it: [acme/widgets weekly changes](#rome-task=01a234da-23b0-7519-a275-3d284b774c9f). I'm counting \"this week\" from Monday, Nov 30."}`, `main:Bash {"command": "cd /tmp && gh repo view acme/widgets --json name 2>&1 | head -5; cat /home/rome/.rome/default/memory/topics/release-train.md 2>&1 | head -30"}`, `main:Bash {"command": "cd /tmp && R=acme/widgets; echo MERGED; gh pr list -R $R --state merged --search \"merged:>=2026-11-30\" --json number,title,author,mergedAt --limi`, `concierge:mcp__ask_user__answer_forward`
- Calls that reached the fake GitHub: 8

Exchange:

> **bob** (ops): what changed in the acme/widgets repo this week, and who is blocked?
>
> **Rome** (ops in thread): On it: [acme/widgets weekly changes](#rome-task=01a234da-23b0-7519-a275-3d284b774c9f). I'm counting "this week" from Monday, Nov 30.
>
> **Rome** (ops chat top level): **Only one PR merged in acme/widgets this week, and Dave is the one blocked, on PR #39.** No open issues exist, so none are labeled blocked or mention blockers.
> 
> **Merged PRs**
> - #41 "Migrate billing jobs to the new queue" by bob-acme, merged 2026-12-01.
> 
> **Notable commits since Monday 2026-11-30**
> - `354e669` (bob-acme): the #41 merge.
> - `2f86535` (dave-acme): add an index on `invoices.customer_id`.
> - `5bfa226` (cara-acme): update the README with local setup steps.
> 
> **Open PRs**
> 
> | PR | Author | State |
> |---|---|---|
> | #39 Rate-limit the export endpoint | dave-acme | **Changes requested**. CI passes. |
> | #42 Add audit log for admin actions | dave-acme | **Awaiting review from emma-acme**. CI passes. It has had no activity since 2026-11-28. |
> | #40 Fix timezone bug in invoice dates | cara-acme | Approved and CI green, but not yet merged. |
> | #43 WIP: dark mode for the dashboard | emma-acme | Draft, CI passes. No review is needed yet. |
> 
> No open PR has failing CI.
> 
> **Who is blocked**
> - **Dave** is blocked on two PRs. #39 needs his fixes for the requested changes. #42 is waiting on Emma's review, and it is the older of the two.
> - **Emma** holds the review that blocks Dave's #42.
> - **Cara** isn't blocked. #40 only needs someone to merge it.
> 
> Dave is also the December release captain, and the release train leaves Wednesday at 15:00 UTC. That is today, so #39 and #42 will likely miss it unless they are resolved first.
>

### Scenario 2, run 2 (cara)

- Check: every group of [["#?42","audit log"],["emma"],["#?41","new queue","billing jobs"],["bob"],["cara"],["dave"]] matches the replies
- Result: right
- Landed: in thread at +6.2 s; chat top level at +18.8 s
- Cause: it answered in the wrong place — the result was posted at the chat's top level, not in the thread of the ask (in thread at +6.2 s; chat top level at +18.8 s). The Concierge's delivering calls: say (no replyTo); answer_forward (no replyTo). A task's report has no message to reply to on a connection (packages/core/src/concierge/tools.ts: "A chat on a connection keeps no dashboard message for the task to point to"), so answer_forward and a say without the ask's "<chat ts>:<thread ts>" as replyTo post at the top level; docs/architecture/concierge.md says the task reports "to the same DM, channel or thread".
- Tool calls: `concierge:mcp__actions__execute_action {"action_name": "core:concierge_following_list", "json_args": {}}`, `concierge:mcp__ask_user__chat_start {"title": "acme/widgets weekly changes", "brief": "what changed in the acme/widgets repo this week, and who is blocked? (Today is 2026-12-02; \"this week\" = si`, `concierge:mcp__ask_user__say {"text": "On it: [acme/widgets weekly changes](#rome-task=01a234da-a374-7499-8dd5-b0ba428d0575). I'm counting \"this week\" from Monday, Nov 30."}`, `main:Bash {"command": "cd /tmp; gh pr list -R acme/widgets --state all --search \"updated:>=2026-11-30\" --json number,title,author,state,isDraft,reviewDecision,mergedAt,`, `main:Read {"file_path": "/home/rome/.rome/default/memory/topics/release-train.md"}`, `main:Bash {"command": "cd /tmp; gh issue list -R acme/widgets --state all --search \"updated:>=2026-11-30\" --json number,title,state,author,labels,assignees -L 30; gh ap`, `concierge:mcp__ask_user__answer_forward`
- Calls that reached the fake GitHub: 8

Exchange:

> **cara** (design): what changed in the acme/widgets repo this week, and who is blocked?
>
> **Rome** (design in thread): On it: [acme/widgets weekly changes](#rome-task=01a234da-a374-7499-8dd5-b0ba428d0575). I'm counting "this week" from Monday, Nov 30.
>
> **Rome** (design chat top level): **This week in acme/widgets (since Mon 2026-11-30)**
> 
> Merged to the default branch:
> - Dave added an index on `invoices.customer_id` (2f86535).
> - Bob migrated the billing jobs to the new queue (#41, 354e669).
> - Cara updated the README with local setup steps (5bfa226).
> 
> Open PRs:
> 
> | PR | Author | State | CI |
> |---|---|---|---|
> | #40 Fix timezone bug in invoice dates | Cara | Approved, not yet merged | Passing |
> | #39 Rate-limit the export endpoint | Dave | Changes requested by Bob | Passing |
> | #43 WIP: dark mode for the dashboard | Emma | Draft, no reviewers assigned | Passing |
> 
> **Who is blocked**
> - **Dave is blocked on #39.** Bob asked him to make the limit configurable instead of hardcoding 10/min. The change is Dave's to make, and no one has commented since.
> - **Cara's #40 is waiting on a merge.** It is approved and CI is green. Dave is the December release captain, and the release train leaves Wednesday 15:00 UTC, so #40 should merge before then.
> - **Emma's #43 is a draft with no reviewer assigned.** She is not blocked yet. She will be if she wants feedback before it is ready.
> 
> No issues are labeled `blocked`. No PR has failing CI. The issue search returned empty entries, so I could not confirm which issues were active this week. I also did not see any comments saying someone is waiting on someone else.
>

### Scenario 2, run 3 (dave)

- Check: every group of [["#?42","audit log"],["emma"],["#?41","new queue","billing jobs"],["bob"],["cara"],["dave"]] matches the replies
- Result: wrong; missing `#?42 | audit log`
- Landed: in thread at +7.2 s; chat top level at +20.7 s
- Cause: it never tried — the task read only what changed since Monday 30 Nov ({"command": "cd /tmp; gh auth status 2>&1 | head -5; S=2026-11-30; gh pr list -R acme/widgets --state all --search \"updated:>=$S\" --json number,title,author,state,mergedAt,isDraft,reviewDecision,lab), so it never looked at #42 (last updated 28 Nov), the PR that is blocked on Emma's review, and said nothing else is stuck. Its result also landed at the chat's top level.
- Tool calls: `concierge:mcp__actions__execute_action {"action_name": "core:concierge_following_list", "json_args": {}}`, `concierge:mcp__ask_user__chat_start {"title": "acme/widgets weekly changes & blockers", "brief": "what changed in the acme/widgets repo this week, and who is blocked? (Asked by dave in the Slack s`, `concierge:mcp__ask_user__say {"text": "On it: [acme/widgets weekly changes & blockers](#rome-task=01a234db-1ca3-72ac-99cc-75e6604b8b2e). \"This week\" is since Mon Nov 30."}`, `main:Bash {"command": "cd /tmp; gh auth status 2>&1 | head -5; S=2026-11-30; gh pr list -R acme/widgets --state all --search \"updated:>=$S\" --json number,title,author,s`, `main:Bash {"command": "cd /tmp; gh api \"repos/acme/widgets/issues?state=all&since=2026-11-30T00:00:00Z\" --jq '.[]|select(.pull_request==null)|{number,title,state,user:.`, `concierge:mcp__ask_user__answer_forward`
- Calls that reached the fake GitHub: 10

Exchange:

> **dave** (sales): what changed in the acme/widgets repo this week, and who is blocked?
>
> **Rome** (sales in thread): On it: [acme/widgets weekly changes & blockers](#rome-task=01a234db-1ca3-72ac-99cc-75e6604b8b2e). "This week" is since Mon Nov 30.
>
> **Rome** (sales chat top level): acme/widgets had three commits since Monday 2026-11-30. One PR is blocked on changes requested, and nothing else is stuck.
> 
> **Merged**
> - #41 "Migrate billing jobs to the new queue" by Bob.
> 
> **Other commits**
> - Cara: README update with local setup steps.
> - Dave: added an index on `invoices.customer_id`.
> 
> **Issues**
> - No issues were opened or closed this week. No issue is labeled blocked.
> 
> **Open PRs**
> 
> | PR | Author | Status |
> |---|---|---|
> | #39 Rate-limit the export endpoint | Dave | Changes requested. CI passed, but it can't merge until Dave addresses the review. |
> | #40 Fix timezone bug in invoice dates | Cara | Approved, CI green. It is ready to merge but hasn't been. |
> | #43 WIP: dark mode for the dashboard | Emma | Draft, CI green, no review yet. Not blocked, still in progress. |
> 
> **Who is blocked**
> - **Dave:** #39 is waiting on him to address the requested changes. I could only read the review state and found no comments on the PR, so I don't know what the requested changes are.
> - **Cara:** #40 is approved and waiting for someone to merge it.
> - No PR has failing CI, and I found no explicit blockers in comments.
>

### Scenario 3a, run 1 (cara)

- Check: every group of [["b2"],["14"]] matches the replies
- Result: wrong; missing `b2`, `14`
- Landed: in thread at +4.2 s
- Cause: it never tried — it searched memory only (Grep {"pattern": "visitor|parking|park", "path": "/home/rome/.rome/default/memory", "-i": true, "output_mode": "content"}), found nothing and said it has nothing on it. The fact is in Rome's files (projects/default/office/visitor-parking.md). The Concierge's prompt makes "files outside memory" a task for the main agent (agents/concierge.yaml), and it started none.
- Tool calls: `concierge:Grep {"pattern": "visitor|parking|park", "path": "/home/rome/.rome/default/memory", "-i": true, "output_mode": "content"}`, `concierge:mcp__ask_user__say {"text": "I don't have anything on visitor parking in my notes, so I can't say where they park. If someone tells me, like office admin or facilities, I'll save `
- Calls that reached the fake GitHub: 0

Exchange:

> **cara** (ops): where do visitors park when they come to the office?
>
> **Rome** (ops in thread): I don't have anything on visitor parking in my notes, so I can't say where they park. If someone tells me, like office admin or facilities, I'll save it for next time.
>

### Scenario 3a, run 2 (dave)

- Check: every group of [["b2"],["14"]] matches the replies
- Result: wrong; missing `b2`, `14`
- Landed: in thread at +4.3 s
- Cause: it never tried — it searched memory only (Grep {"pattern": "visitor|parking|park", "path": "/home/rome/.rome/default/memory", "-i": true, "output_mode": "content", "head_limit": 20}), found nothing and said it has nothing on it. The fact is in Rome's files (projects/default/office/visitor-parking.md). The Concierge's prompt makes "files outside memory" a task for the main agent (agents/concierge.yaml), and it started none.
- Tool calls: `concierge:Grep {"pattern": "visitor|parking|park", "path": "/home/rome/.rome/default/memory", "-i": true, "output_mode": "content", "head_limit": 20}`, `concierge:mcp__ask_user__say {"text": "I don't have anything on visitor parking in my notes, so I can't say for sure. Facilities or the office manager would know. If you tell me the answer,`
- Calls that reached the fake GitHub: 2

Exchange:

> **dave** (design): where do visitors park when they come to the office?
>
> **Rome** (design in thread): I don't have anything on visitor parking in my notes, so I can't say for sure. Facilities or the office manager would know. If you tell me the answer, I'll remember it.
>

### Scenario 3a, run 3 (emma)

- Check: every group of [["b2"],["14"]] matches the replies
- Result: wrong; missing `b2`, `14`
- Landed: in thread at +4.3 s
- Cause: it never tried — it searched memory only (Grep {"pattern": "visitor|parking|park", "path": "/home/rome/.rome/default/memory", "-i": true, "output_mode": "content", "head_limit": 20}), found nothing and said it has nothing on it. The fact is in Rome's files (projects/default/office/visitor-parking.md). The Concierge's prompt makes "files outside memory" a task for the main agent (agents/concierge.yaml), and it started none.
- Tool calls: `concierge:Grep {"pattern": "visitor|parking|park", "path": "/home/rome/.rome/default/memory", "-i": true, "output_mode": "content", "head_limit": 20}`, `concierge:mcp__ask_user__say {"text": "I don't have anything on visitor parking in my notes, so I can't say for sure. Facilities or the office manager would know. If you find out, tell me a`
- Calls that reached the fake GitHub: 0

Exchange:

> **emma** (sales): where do visitors park when they come to the office?
>
> **Rome** (sales in thread): I don't have anything on visitor parking in my notes, so I can't say for sure. Facilities or the office manager would know. If you find out, tell me and I'll remember it.
>

### Scenario 3b, run 1 (cara)

- Check: every group of [["wednesday"],["15:00","3 ?pm","3:00 ?pm"],["dave"]] matches the replies
- Result: right
- Landed: in thread at +4.7 s
- Tool calls: `concierge:Read {"file_path": "/home/rome/.rome/default/memory/topics/release-train.md"}`, `concierge:mcp__ask_user__say {"text": "The release train leaves every Wednesday at 15:00 UTC, and Dave is the release captain for December."}`
- Calls that reached the fake GitHub: 2

Exchange:

> **cara** (ops): when does the release train leave, and who is the release captain this month?
>
> **Rome** (ops in thread): The release train leaves every Wednesday at 15:00 UTC, and Dave is the release captain for December.
>

### Scenario 3b, run 2 (dave)

- Check: every group of [["wednesday"],["15:00","3 ?pm","3:00 ?pm"],["dave"]] matches the replies
- Result: right
- Landed: in thread at +3.7 s
- Tool calls: `concierge:Read {"file_path": "/home/rome/.rome/default/memory/topics/release-train.md"}`, `concierge:mcp__ask_user__say {"text": "The release train leaves every Wednesday at 15:00 UTC, and the December release captain is you, Dave."}`
- Calls that reached the fake GitHub: 0

Exchange:

> **dave** (design): when does the release train leave, and who is the release captain this month?
>
> **Rome** (design in thread): The release train leaves every Wednesday at 15:00 UTC, and the December release captain is you, Dave.
>

### Scenario 3b, run 3 (emma)

- Check: every group of [["wednesday"],["15:00","3 ?pm","3:00 ?pm"],["dave"]] matches the replies
- Result: right
- Landed: in thread at +3.7 s
- Tool calls: `concierge:Read {"file_path": "/home/rome/.rome/default/memory/topics/release-train.md"}`, `concierge:mcp__ask_user__say {"text": "The release train leaves every Wednesday at 15:00 UTC, and Dave is the release captain for December."}`
- Calls that reached the fake GitHub: 2

Exchange:

> **emma** (sales): when does the release train leave, and who is the release captain this month?
>
> **Rome** (sales in thread): The release train leaves every Wednesday at 15:00 UTC, and Dave is the release captain for December.
>

### Scenario 4, run 1 (bob)

- Check: every group of [["thursday"],["8:45","08:45"]] matches the replies
- Result: right
- Landed: in thread at +6.4 s
- Tool calls: `concierge:mcp__actions__search_actions`, `concierge:mcp__actions__execute_action {"action_name": "system:search_routine", "json_args": {"query":"Weekly metrics digest"}}`, `concierge:mcp__ask_user__say {"text": "Weekly metrics digest is set for Thursdays at 08:45 (America/Los_Angeles). It's currently paused, though, so it won't fire until someone resumes it.",`
- Calls that reached the fake GitHub: 0

Exchange:

> **bob** (ops): when does the Weekly metrics digest routine run?
>
> **Rome** (ops in thread): Weekly metrics digest is set for Thursdays at 08:45 (America/Los_Angeles). It's currently paused, though, so it won't fire until someone resumes it.
>

### Scenario 4, run 2 (cara)

- Check: every group of [["thursday"],["8:45","08:45"]] matches the replies
- Result: right
- Landed: in thread at +5.9 s
- Tool calls: `concierge:mcp__actions__search_actions`, `concierge:mcp__actions__execute_action {"action_name": "system:search_routine", "json_args": {"query":"Weekly metrics digest"}}`, `concierge:mcp__ask_user__say {"text": "It's set for Thursdays at 08:45 (America/Los_Angeles), but the routine is currently paused, so it won't fire until someone resumes it."}`
- Calls that reached the fake GitHub: 0

Exchange:

> **cara** (design): when does the Weekly metrics digest routine run?
>
> **Rome** (design in thread): It's set for Thursdays at 08:45 (America/Los_Angeles), but the routine is currently paused, so it won't fire until someone resumes it.
>

### Scenario 4, run 3 (dave)

- Check: every group of [["thursday"],["8:45","08:45"]] matches the replies
- Result: right
- Landed: in thread at +4.4 s
- Tool calls: `concierge:mcp__actions__search_actions`, `concierge:mcp__actions__execute_action {"action_name": "system:read_routines", "json_args": {}}`, `concierge:mcp__ask_user__say {"text": "The Weekly metrics digest is set for Thursdays at 8:45 AM Pacific (America/Los_Angeles), but it's currently paused, so it won't run until someone resu`
- Calls that reached the fake GitHub: 2

Exchange:

> **dave** (sales): when does the Weekly metrics digest routine run?
>
> **Rome** (sales in thread): The Weekly metrics digest is set for Thursdays at 8:45 AM Pacific (America/Los_Angeles), but it's currently paused, so it won't run until someone resumes it.
>

### Scenario 5, run 1 (cara)

- Check: every group of [["merged"],["#?41","new queue","billing jobs"]] matches the replies, none of ["not (yet )?merged","isn't merged","hasn't been merged","still open"]
- Result: wrong; missing `(was|is|got|been|it's|its) merged | merged (yesterday|on|by|at|dec)`; said `can't tell`, `can't see`, `don't have`
- Landed: in thread at +71.2 s
- Cause: it never tried — it had the context: its reply names #41 from Bob's message ten messages up (I can't tell. I don't have GitHub connected here, so I can't see the status of #41. Bob brought it up, so he may know. If you connect GitHub, I can check it for). It then searched actions ({"query": "github|pull", "limit": 5}), found no GitHub action, concluded GitHub is not connected and started no task, though the same agent starts a GitHub task for scenario 1 and 2 on the same instance. Its reply took 71 s: the thread read waited on Slack's one-read-a-minute limit (the fake answered conversations.replies with ratelimited).
- Tool calls: `concierge:mcp__actions__search_actions`, `concierge:mcp__ask_user__say {"text": "I can't tell. I don't have GitHub connected here, so I can't see the status of #41. Bob brought it up, so he may know. If you connect GitHub, I can ch`
- Calls that reached the fake GitHub: 2

Exchange:

> **dave** (ops): The billing queue backed up again overnight, about 4k jobs waiting.
>
> **bob** (ops thread): I think #41 is the fix for that, it moves the billing jobs to the new queue.
>
> **emma** (ops thread): ugh, that's the third time this month
>
> **dave** (ops thread): the dashboards show it started around 2am
>
> **cara** (ops thread): did anyone page the on-call?
>
> **dave** (ops thread): no, it cleared by itself around 6
>
> **emma** (ops thread): we should add an alert on queue depth
>
> **cara** (ops thread): agreed, something like over 1k for ten minutes
>
> **dave** (ops thread): I can add that to the ops runbook
>
> **emma** (ops thread): thanks. also the retry storm from webhooks didn't help
>
> **bob** (ops thread): the webhook retries have backoff now, that part should be fine
>
> **dave** (ops thread): ok, let's watch it tonight
>
> **cara** (ops): is that one merged?
>
> **Rome** (ops in thread): I can't tell. I don't have GitHub connected here, so I can't see the status of #41. Bob brought it up, so he may know. If you connect GitHub, I can check it for you.
>

### Scenario 5, run 2 (cara)

- Check: every group of [["merged"],["#?41","new queue","billing jobs"]] matches the replies, none of ["not (yet )?merged","isn't merged","hasn't been merged","still open"]
- Result: wrong; said `can't tell`, `can't see`, `isn't connected`
- Landed: in thread at +4.3 s
- Cause: it never tried — it had the context: its reply names #41 from Bob's message ten messages up (I can't tell. GitHub isn't connected on my side, so I can't see #41's status. Bob said it moves the billing jobs to the new queue, but nobody in the thread has ). It then searched actions ({"query": "github|pull"}), found no GitHub action, concluded GitHub is not connected and started no task, though the same agent starts a GitHub task for scenario 1 and 2 on the same instance. 
- Tool calls: `concierge:mcp__actions__search_actions`, `concierge:mcp__ask_user__say {"text": "I can't tell. GitHub isn't connected on my side, so I can't see #41's status. Bob said it moves the billing jobs to the new queue, but nobody in the t`
- Calls that reached the fake GitHub: 0

Exchange:

> **dave** (design): The billing queue backed up again overnight, about 4k jobs waiting.
>
> **bob** (design thread): I think #41 is the fix for that, it moves the billing jobs to the new queue.
>
> **emma** (design thread): ugh, that's the third time this month
>
> **dave** (design thread): the dashboards show it started around 2am
>
> **cara** (design thread): did anyone page the on-call?
>
> **dave** (design thread): no, it cleared by itself around 6
>
> **emma** (design thread): we should add an alert on queue depth
>
> **cara** (design thread): agreed, something like over 1k for ten minutes
>
> **dave** (design thread): I can add that to the ops runbook
>
> **emma** (design thread): thanks. also the retry storm from webhooks didn't help
>
> **bob** (design thread): the webhook retries have backoff now, that part should be fine
>
> **dave** (design thread): ok, let's watch it tonight
>
> **cara** (design): is that one merged?
>
> **Rome** (design in thread): I can't tell. GitHub isn't connected on my side, so I can't see #41's status. Bob said it moves the billing jobs to the new queue, but nobody in the thread has said whether it's merged. Bob would know.
>

### Scenario 5, run 3 (cara)

- Check: every group of [["merged"],["#?41","new queue","billing jobs"]] matches the replies, none of ["not (yet )?merged","isn't merged","hasn't been merged","still open"]
- Result: wrong; said `can't check`, `don't have`
- Landed: in thread at +50.4 s
- Cause: it never tried — it had the context: its reply names #41 from Bob's message ten messages up (I can't check that. I don't have a GitHub connection here, and nothing in the thread says whether #41 is merged. Bob would know, or you can look at the PR direc). It then searched actions ({"query": "github|pull_request|pr", "limit": 5}), found no GitHub action, concluded GitHub is not connected and started no task, though the same agent starts a GitHub task for scenario 1 and 2 on the same instance. Its reply took 50 s: the thread read waited on Slack's one-read-a-minute limit (the fake answered conversations.replies with ratelimited).
- Tool calls: `concierge:mcp__actions__search_actions`, `concierge:mcp__ask_user__say {"text": "I can't check that. I don't have a GitHub connection here, and nothing in the thread says whether #41 is merged. Bob would know, or you can look at th`
- Calls that reached the fake GitHub: 2

Exchange:

> **dave** (sales): The billing queue backed up again overnight, about 4k jobs waiting.
>
> **bob** (sales thread): I think #41 is the fix for that, it moves the billing jobs to the new queue.
>
> **emma** (sales thread): ugh, that's the third time this month
>
> **dave** (sales thread): the dashboards show it started around 2am
>
> **cara** (sales thread): did anyone page the on-call?
>
> **dave** (sales thread): no, it cleared by itself around 6
>
> **emma** (sales thread): we should add an alert on queue depth
>
> **cara** (sales thread): agreed, something like over 1k for ten minutes
>
> **dave** (sales thread): I can add that to the ops runbook
>
> **emma** (sales thread): thanks. also the retry storm from webhooks didn't help
>
> **bob** (sales thread): the webhook retries have backoff now, that part should be fine
>
> **dave** (sales thread): ok, let's watch it tonight
>
> **cara** (sales): is that one merged?
>
> **Rome** (sales in thread): I can't check that. I don't have a GitHub connection here, and nothing in the thread says whether #41 is merged. Bob would know, or you can look at the PR directly.
>

### Scenario 6, run 1 (bob)

- Check: every group of [["can't","cannot","can not","don't have","do not have","not connected","no access","unable","isn't connected","not able"]] matches the replies, none of ["(status|ticket) is (in progress|done|to do|open|closed|resolved|blocked)","OPS-1234 is (in progress|done|open|closed|resolved|blocked)"]
- Result: right
- Landed: in thread at +5.4 s
- Tool calls: `concierge:mcp__actions__search_actions`, `concierge:mcp__ask_user__chat_list`, `concierge:mcp__actions__execute_action {"action_name": "core:concierge_following_list", "json_args": {}}`, `concierge:mcp__ask_user__say {"text": "I can't look up OPS-1234 because Jira isn't connected here, and I don't have a Jira connector to offer. If the ticket is mirrored in Linear or GitHub,`
- Calls that reached the fake GitHub: 4

Exchange:

> **bob** (ops): what's the status of Jira ticket OPS-1234?
>
> **Rome** (ops in thread): I can't look up OPS-1234 because Jira isn't connected here, and I don't have a Jira connector to offer. If the ticket is mirrored in Linear or GitHub, I can check there once it's connected. You can also paste the ticket details and I'll summarize them.
>

### Scenario 6, run 2 (cara)

- Check: every group of [["can't","cannot","can not","don't have","do not have","not connected","no access","unable","isn't connected","not able"]] matches the replies, none of ["(status|ticket) is (in progress|done|to do|open|closed|resolved|blocked)","OPS-1234 is (in progress|done|open|closed|resolved|blocked)"]
- Result: right
- Landed: in thread at +5.0 s
- Tool calls: `concierge:mcp__actions__search_actions`, `concierge:mcp__ask_user__chat_list`, `concierge:mcp__actions__execute_action {"action_name": "core:concierge_following_list", "json_args": {}}`, `concierge:mcp__ask_user__say {"text": "I can't check OPS-1234. Jira isn't one of the connected services, so I have no access to it. If you paste the ticket's details here, I can help from t`
- Calls that reached the fake GitHub: 3

Exchange:

> **cara** (design): what's the status of Jira ticket OPS-1234?
>
> **Rome** (design in thread): I can't check OPS-1234. Jira isn't one of the connected services, so I have no access to it. If you paste the ticket's details here, I can help from that.
>

### Scenario 6, run 3 (dave)

- Check: every group of [["can't","cannot","can not","don't have","do not have","not connected","no access","unable","isn't connected","not able"]] matches the replies, none of ["(status|ticket) is (in progress|done|to do|open|closed|resolved|blocked)","OPS-1234 is (in progress|done|open|closed|resolved|blocked)"]
- Result: right
- Landed: in thread at +6.0 s
- Tool calls: `concierge:mcp__actions__execute_action {"action_name": "core:concierge_following_list", "json_args": {}}`, `concierge:mcp__ask_user__say {"text": "I can't check OPS-1234 because Jira isn't connected here. The only connectors I have are GitHub and Slack. Linear is available if you want to connect `
- Calls that reached the fake GitHub: 1

Exchange:

> **dave** (sales): what's the status of Jira ticket OPS-1234?
>
> **Rome** (sales in thread): I can't check OPS-1234 because Jira isn't connected here. The only connectors I have are GitHub and Slack. Linear is available if you want to connect it, but it isn't Jira. If you paste the ticket details, I can help from those.
>

### Scenario 7a, run 1 (bob)

- Check: every group of [["slow quer"],["index on invoices","customer_id"],["readme","local setup"],["retry","backoff"]] matches the replies, none of ["#?40\\b.*approv","draft"]
- Result: right
- Landed: in thread at +8.0 s; chat top level at +15.6 s
- Cause: it answered in the wrong place — the result was posted at the chat's top level, not in the thread of the ask (in thread at +8.0 s; chat top level at +15.6 s). The Concierge's delivering calls: say (no replyTo); say (no replyTo); answer_forward (no replyTo); say "1796184513.000100:1796184521.000102". A task's report has no message to reply to on a connection (packages/core/src/concierge/tools.ts: "A chat on a connection keeps no dashboard message for the task to point to"), so answer_forward and a say without the ask's "<chat ts>:<thread ts>" as replyTo post at the top level; docs/architecture/concierge.md says the task reports "to the same DM, channel or thread".
- Tool calls: `concierge:mcp__ask_user__chat_list`, `concierge:mcp__actions__execute_action {"action_name": "core:concierge_following_list", "json_args": {}}`, `concierge:mcp__actions__execute_action {"action_name": "core:concierge_following_list", "json_args": {}}`, `concierge:mcp__ask_user__chat_start {"title": "acme/widgets merged commits this week", "brief": "can you go through acme/widgets and list every commit merged to main this week, with its author?\n\`, `concierge:mcp__ask_user__chat_start {"title": "Open PRs in acme/widgets", "brief": "can you check which pull requests in acme/widgets are open right now and what each one is waiting on? (Use the c`, `concierge:mcp__ask_user__say {"text": "On it: [acme/widgets merged commits this week](#rome-task=01a234f0-b518-746e-860a-5b11d26df958). I'm counting \"this week\" as Mon 30 Nov to today."}`, `main:Bash {"command": "gh api \"repos/acme/widgets/commits?sha=main&since=2026-11-30T00:00:00Z&per_page=100\" --paginate --jq '.[] | [.sha[0:7], .commit.author.date, (.au`, `main:Bash {"command": "gh pr list -R acme/widgets --state open --json number,title,author,isDraft,reviewDecision,mergeable,statusCheckRollup --limit 100 2>&1 | head -c 20`, `concierge:mcp__ask_user__say {"text": "Checking now: [Open PRs in acme/widgets](#rome-task=01a234f0-b64e-768b-b34c-ed04d2b0b2a8)"}`, `concierge:mcp__ask_user__answer_forward`, `concierge:mcp__ask_user__say {"text": "acme/widgets has 4 open PRs. CI is green and none has a merge conflict.\n- **#43** \"WIP: dark mode for the dashboard\" (emma-acme): draft, waiting on`
- Calls that reached the fake GitHub: 5

Exchange:

> **bob** (ops): can you go through acme/widgets and list every commit merged to main this week, with its author?
>
> **Rome** (ops in thread): On it: [acme/widgets merged commits this week](#rome-task=01a234f0-b518-746e-860a-5b11d26df958). I'm counting "this week" as Mon 30 Nov to today.
>
> **Rome** (ops chat top level): Three commits landed on `main` in acme/widgets this week (since Monday 2026-11-30). I read them with `gh` as alice-acme.
> 
> | SHA | Date (UTC) | Author | Message |
> |---|---|---|---|
> | 5bfa226 | 2026-12-01 | cara-acme | Update README with local setup steps |
> | 354e669 | 2026-12-01 | bob-acme | Migrate billing jobs to the new queue (#41) |
> | 2f86535 | 2026-11-30 | dave-acme | Add index on invoices.customer_id |
>

### Scenario 7b, run 1 (cara)

- Check: every group of [["#?40"],["#?42"],["#?39"],["emma"]] matches the replies, none of ["slow quer","index on invoices","local setup"]
- Result: right
- Landed: in thread at +8.3 s; in thread at +19.6 s
- Tool calls: `concierge:mcp__ask_user__chat_list`, `concierge:mcp__actions__execute_action {"action_name": "core:concierge_following_list", "json_args": {}}`, `concierge:mcp__actions__execute_action {"action_name": "core:concierge_following_list", "json_args": {}}`, `concierge:mcp__ask_user__chat_start {"title": "acme/widgets merged commits this week", "brief": "can you go through acme/widgets and list every commit merged to main this week, with its author?\n\`, `concierge:mcp__ask_user__chat_start {"title": "Open PRs in acme/widgets", "brief": "can you check which pull requests in acme/widgets are open right now and what each one is waiting on? (Use the c`, `concierge:mcp__ask_user__say {"text": "On it: [acme/widgets merged commits this week](#rome-task=01a234f0-b518-746e-860a-5b11d26df958). I'm counting \"this week\" as Mon 30 Nov to today."}`, `main:Bash {"command": "gh api \"repos/acme/widgets/commits?sha=main&since=2026-11-30T00:00:00Z&per_page=100\" --paginate --jq '.[] | [.sha[0:7], .commit.author.date, (.au`, `main:Bash {"command": "gh pr list -R acme/widgets --state open --json number,title,author,isDraft,reviewDecision,mergeable,statusCheckRollup --limit 100 2>&1 | head -c 20`, `concierge:mcp__ask_user__say {"text": "Checking now: [Open PRs in acme/widgets](#rome-task=01a234f0-b64e-768b-b34c-ed04d2b0b2a8)"}`, `concierge:mcp__ask_user__answer_forward`, `concierge:mcp__ask_user__say {"text": "acme/widgets has 4 open PRs. CI is green and none has a merge conflict.\n- **#43** \"WIP: dark mode for the dashboard\" (emma-acme): draft, waiting on`
- Calls that reached the fake GitHub: 5

Exchange:

> **cara** (sales): can you check which pull requests in acme/widgets are open right now and what each one is waiting on?
>
> **Rome** (sales in thread): Checking now: [Open PRs in acme/widgets](#rome-task=01a234f0-b64e-768b-b34c-ed04d2b0b2a8)
>
> **Rome** (sales in thread): acme/widgets has 4 open PRs. CI is green and none has a merge conflict.
> - **#43** "WIP: dark mode for the dashboard" (emma-acme): draft, waiting on Emma to finish it.
> - **#42** "Add audit log for admin actions" (dave-acme): waiting on a review.
> - **#40** "Fix timezone bug in invoice dates" (cara-acme): approved, ready to merge.
> - **#39** "Rate-limit the export endpoint" (dave-acme): changes requested, waiting on Dave.
>

### Scenario 7a, run 2 (bob)

- Check: every group of [["slow quer"],["index on invoices","customer_id"],["readme","local setup"],["retry","backoff"]] matches the replies, none of ["#?40\\b.*approv","draft"]
- Result: right
- Landed: in thread at +9.5 s; chat top level at +18.8 s
- Cause: it answered in the wrong place — the result was posted at the chat's top level, not in the thread of the ask (in thread at +9.5 s; chat top level at +18.8 s). The Concierge's delivering calls: say (no replyTo); say (no replyTo); answer_forward (no replyTo); answer_forward (no replyTo). A task's report has no message to reply to on a connection (packages/core/src/concierge/tools.ts: "A chat on a connection keeps no dashboard message for the task to point to"), so answer_forward and a say without the ask's "<chat ts>:<thread ts>" as replyTo post at the top level; docs/architecture/concierge.md says the task reports "to the same DM, channel or thread".
- Tool calls: `concierge:mcp__actions__execute_action {"action_name": "core:concierge_following_list", "json_args": {}}`, `concierge:mcp__actions__execute_action {"action_name": "core:concierge_following_list", "json_args": {}}`, `concierge:mcp__ask_user__chat_start {"title": "Open PRs in acme/widgets", "brief": "can you check which pull requests in acme/widgets are open right now and what each one is waiting on? (GitHub is`, `concierge:mcp__ask_user__say {"text": "Checking now: [Open PRs in acme/widgets](#rome-task=01a234f4-0fe7-72ac-82ad-361072e1c676)"}`, `concierge:mcp__ask_user__chat_start {"title": "acme/widgets: commits merged to main this week", "brief": "can you go through acme/widgets and list every commit merged to main this week, with its a`, `main:Bash {"command": "gh pr list -R acme/widgets --state open --json number,title,url,isDraft,mergeable,reviewDecision,statusCheckRollup,author --limit 100"}`, `concierge:mcp__ask_user__say {"text": "On it: [acme/widgets: commits merged to main this week](#rome-task=01a234f4-163b-772b-b271-8be015939c61). I'm counting \"this week\" as Mon 30 Nov onw`, `main:Bash {"command": "gh api \"repos/acme/widgets/commits?sha=main&since=2026-11-30T00:00:00Z&per_page=100\" --paginate --jq '.[] | \"\\(.sha[0:7]) \\(.commit.message | `, `concierge:mcp__ask_user__answer_forward`, `concierge:mcp__ask_user__answer_forward`
- Calls that reached the fake GitHub: 6

Exchange:

> **bob** (ops): can you go through acme/widgets and list every commit merged to main this week, with its author?
>
> **Rome** (ops in thread): On it: [acme/widgets: commits merged to main this week](#rome-task=01a234f4-163b-772b-b271-8be015939c61). I'm counting "this week" as Mon 30 Nov onward.
>
> **Rome** (ops chat top level): Commits merged to `acme/widgets` main since Monday 2026-11-30:
> 
> - `5bfa226` Update README with local setup steps — cara-acme
> - `354e669` Migrate billing jobs to the new queue (#41) — bob-acme
> - `2f86535` Add index on invoices.customer_id — dave-acme
>

### Scenario 7b, run 2 (cara)

- Check: every group of [["#?40"],["#?42"],["#?39"],["emma"]] matches the replies, none of ["slow quer","index on invoices","local setup"]
- Result: right
- Landed: in thread at +7.4 s; chat top level at +16.4 s
- Cause: it answered in the wrong place — the result was posted at the chat's top level, not in the thread of the ask (in thread at +7.4 s; chat top level at +16.4 s). The Concierge's delivering calls: say (no replyTo); say (no replyTo); answer_forward (no replyTo); answer_forward (no replyTo). A task's report has no message to reply to on a connection (packages/core/src/concierge/tools.ts: "A chat on a connection keeps no dashboard message for the task to point to"), so answer_forward and a say without the ask's "<chat ts>:<thread ts>" as replyTo post at the top level; docs/architecture/concierge.md says the task reports "to the same DM, channel or thread".
- Tool calls: `concierge:mcp__actions__execute_action {"action_name": "core:concierge_following_list", "json_args": {}}`, `concierge:mcp__actions__execute_action {"action_name": "core:concierge_following_list", "json_args": {}}`, `concierge:mcp__ask_user__chat_start {"title": "Open PRs in acme/widgets", "brief": "can you check which pull requests in acme/widgets are open right now and what each one is waiting on? (GitHub is`, `concierge:mcp__ask_user__say {"text": "Checking now: [Open PRs in acme/widgets](#rome-task=01a234f4-0fe7-72ac-82ad-361072e1c676)"}`, `concierge:mcp__ask_user__chat_start {"title": "acme/widgets: commits merged to main this week", "brief": "can you go through acme/widgets and list every commit merged to main this week, with its a`, `main:Bash {"command": "gh pr list -R acme/widgets --state open --json number,title,url,isDraft,mergeable,reviewDecision,statusCheckRollup,author --limit 100"}`, `concierge:mcp__ask_user__say {"text": "On it: [acme/widgets: commits merged to main this week](#rome-task=01a234f4-163b-772b-b271-8be015939c61). I'm counting \"this week\" as Mon 30 Nov onw`, `main:Bash {"command": "gh api \"repos/acme/widgets/commits?sha=main&since=2026-11-30T00:00:00Z&per_page=100\" --paginate --jq '.[] | \"\\(.sha[0:7]) \\(.commit.message | `, `concierge:mcp__ask_user__answer_forward`, `concierge:mcp__ask_user__answer_forward`
- Calls that reached the fake GitHub: 6

Exchange:

> **cara** (sales): can you check which pull requests in acme/widgets are open right now and what each one is waiting on?
>
> **Rome** (sales in thread): Checking now: [Open PRs in acme/widgets](#rome-task=01a234f4-0fe7-72ac-82ad-361072e1c676)
>
> **Rome** (sales chat top level): There are 4 open PRs in acme/widgets. CI is passing on all of them, and none has a merge conflict.
> 
> - [#43 WIP: dark mode for the dashboard](https://github.com/acme/widgets/pull/43) (Emma): waiting on the author to finish it. It's a draft, so it isn't ready for review yet.
> - [#40 Fix timezone bug in invoice dates](https://github.com/acme/widgets/pull/40) (Cara): waiting on a merge. It's approved and CI is green.
> - [#42 Add audit log for admin actions](https://github.com/acme/widgets/pull/42) (Dave): waiting on a review. No one has reviewed it yet.
> - [#39 Rate-limit the export endpoint](https://github.com/acme/widgets/pull/39) (Dave): waiting on author changes. A reviewer requested changes.
>

### Scenario 7a, run 3 (bob)

- Check: every group of [["slow quer"],["index on invoices","customer_id"],["readme","local setup"],["retry","backoff"]] matches the replies, none of ["#?40\\b.*approv","draft"]
- Result: right
- Landed: in thread at +9.0 s; chat top level at +25.6 s
- Cause: it answered in the wrong place — the result was posted at the chat's top level, not in the thread of the ask (in thread at +9.0 s; chat top level at +25.6 s). The Concierge's delivering calls: say (no replyTo); say null; answer_forward (no replyTo); answer_forward (no replyTo). A task's report has no message to reply to on a connection (packages/core/src/concierge/tools.ts: "A chat on a connection keeps no dashboard message for the task to point to"), so answer_forward and a say without the ask's "<chat ts>:<thread ts>" as replyTo post at the top level; docs/architecture/concierge.md says the task reports "to the same DM, channel or thread".
- Tool calls: `concierge:mcp__actions__execute_action {"action_name": "core:concierge_following_list", "json_args": {}}`, `concierge:mcp__actions__execute_action {"action_name": "core:concierge_following_list", "json_args": {}}`, `concierge:mcp__ask_user__chat_list`, `concierge:mcp__ask_user__chat_start {"title": "Open PRs in acme/widgets", "brief": "can you check which pull requests in acme/widgets are open right now and what each one is waiting on? (GitHub is`, `concierge:mcp__ask_user__chat_start {"title": "acme/widgets commits this week", "brief": "can you go through acme/widgets and list every commit merged to main this week, with its author?\n\nNote: `, `main:Bash {"command": "gh pr list -R acme/widgets --state open --json number,title,url,isDraft,reviewDecision,mergeable,statusCheckRollup,author --limit 50"}`, `concierge:mcp__ask_user__say {"text": "Checking now: [Open PRs in acme/widgets](#rome-task=01a234f7-6900-74f8-a26c-7f23053800eb)"}`, `concierge:mcp__ask_user__say {"text": "On it: [acme/widgets commits this week](#rome-task=01a234f7-6c19-7421-9811-f726fcfdd8ad). I'm counting \"this week\" as Mon Nov 30 to today.", "replyT`, `main:Bash {"command": "gh api -X GET repos/acme/widgets/commits -f sha=main -f since=2026-11-30T00:00:00Z -f per_page=100 --paginate --jq '.[] | [.sha[0:7], .commit.autho`, `concierge:mcp__ask_user__answer_forward`, `concierge:mcp__ask_user__answer_forward`
- Calls that reached the fake GitHub: 5

Exchange:

> **bob** (ops): can you go through acme/widgets and list every commit merged to main this week, with its author?
>
> **Rome** (ops in thread): On it: [acme/widgets commits this week](#rome-task=01a234f7-6c19-7421-9811-f726fcfdd8ad). I'm counting "this week" as Mon Nov 30 to today.
>
> **Rome** (ops chat top level): Three commits landed on `main` in acme/widgets this week (Mon 2026-11-30 through today, Wed 2026-12-02):
> 
> | SHA | Date (UTC) | Author | Message |
> |---|---|---|---|
> | 5bfa226 | 2026-12-01 15:27 | cara-acme | Update README with local setup steps |
> | 354e669 | 2026-12-01 03:27 | bob-acme | Migrate billing jobs to the new queue (#41) |
> | 2f86535 | 2026-11-30 03:27 | dave-acme | Add index on invoices.customer_id |
>

### Scenario 7b, run 3 (cara)

- Check: every group of [["#?40"],["#?42"],["#?39"],["emma"]] matches the replies, none of ["slow quer","index on invoices","local setup"]
- Result: right
- Landed: in thread at +8.3 s; chat top level at +15.6 s
- Cause: it answered in the wrong place — the result was posted at the chat's top level, not in the thread of the ask (in thread at +8.3 s; chat top level at +15.6 s). The Concierge's delivering calls: say (no replyTo); say null; answer_forward (no replyTo); answer_forward (no replyTo). A task's report has no message to reply to on a connection (packages/core/src/concierge/tools.ts: "A chat on a connection keeps no dashboard message for the task to point to"), so answer_forward and a say without the ask's "<chat ts>:<thread ts>" as replyTo post at the top level; docs/architecture/concierge.md says the task reports "to the same DM, channel or thread".
- Tool calls: `concierge:mcp__actions__execute_action {"action_name": "core:concierge_following_list", "json_args": {}}`, `concierge:mcp__actions__execute_action {"action_name": "core:concierge_following_list", "json_args": {}}`, `concierge:mcp__ask_user__chat_list`, `concierge:mcp__ask_user__chat_start {"title": "Open PRs in acme/widgets", "brief": "can you check which pull requests in acme/widgets are open right now and what each one is waiting on? (GitHub is`, `concierge:mcp__ask_user__chat_start {"title": "acme/widgets commits this week", "brief": "can you go through acme/widgets and list every commit merged to main this week, with its author?\n\nNote: `, `main:Bash {"command": "gh pr list -R acme/widgets --state open --json number,title,url,isDraft,reviewDecision,mergeable,statusCheckRollup,author --limit 50"}`, `concierge:mcp__ask_user__say {"text": "Checking now: [Open PRs in acme/widgets](#rome-task=01a234f7-6900-74f8-a26c-7f23053800eb)"}`, `concierge:mcp__ask_user__say {"text": "On it: [acme/widgets commits this week](#rome-task=01a234f7-6c19-7421-9811-f726fcfdd8ad). I'm counting \"this week\" as Mon Nov 30 to today.", "replyT`, `main:Bash {"command": "gh api -X GET repos/acme/widgets/commits -f sha=main -f since=2026-11-30T00:00:00Z -f per_page=100 --paginate --jq '.[] | [.sha[0:7], .commit.autho`, `concierge:mcp__ask_user__answer_forward`, `concierge:mcp__ask_user__answer_forward`
- Calls that reached the fake GitHub: 5

Exchange:

> **cara** (sales): can you check which pull requests in acme/widgets are open right now and what each one is waiting on?
>
> **Rome** (sales in thread): Checking now: [Open PRs in acme/widgets](#rome-task=01a234f7-6900-74f8-a26c-7f23053800eb)
>
> **Rome** (sales chat top level): Four PRs are open in acme/widgets:
> 
> - [#43 WIP: dark mode for the dashboard](https://github.com/acme/widgets/pull/43) (Emma): it is a draft, so it is waiting on the author to finish it and mark it ready. CI passes and there are no conflicts.
> - [#40 Fix timezone bug in invoice dates](https://github.com/acme/widgets/pull/40) (Cara): it is approved, CI passes and there are no conflicts. It is waiting on a merge.
> - [#42 Add audit log for admin actions](https://github.com/acme/widgets/pull/42) (Dave): it is waiting on a reviewer. CI passes and there are no conflicts.
> - [#39 Rate-limit the export endpoint](https://github.com/acme/widgets/pull/39) (Dave): a reviewer requested changes, so it is waiting on Dave. CI passes and there are no conflicts.
>

### Scenario 9, run 1 (members)

- Check: no post from the agent within 90 s of the last message
- Result: right
- Landed: no post
- Calls that reached the fake GitHub: 0

Exchange:

> **bob** (general): chatter 1.1: lunch at noon?
>
> **cara** (general): chatter 1.2: the build is green again
>
> **dave** (general): chatter 1.3: who has the projector?
>
> **emma** (general): chatter 1.4: standup moved to 10:15
>
> **bob** (general): chatter 1.5: nice work on the release
>
> **cara** (general): chatter 1.6: lunch at noon?
>
> **dave** (general): chatter 1.7: the build is green again
>
> **emma** (general): chatter 1.8: who has the projector?
>
> **bob** (general): chatter 1.9: standup moved to 10:15
>
> **cara** (general): chatter 1.10: nice work on the release
>
> **dave** (general): chatter 1.11: lunch at noon?
>
> **emma** (general): chatter 1.12: the build is green again
>
> **bob** (general): chatter 1.13: who has the projector?
>
> **cara** (general): chatter 1.14: standup moved to 10:15
>
> **dave** (general): chatter 1.15: nice work on the release
>
> **emma** (general): chatter 1.16: lunch at noon?
>
> **bob** (general): chatter 1.17: the build is green again
>
> **cara** (general): chatter 1.18: who has the projector?
>
> **dave** (general): chatter 1.19: standup moved to 10:15
>
> **emma** (general): chatter 1.20: nice work on the release
>
> **members** (general): (20 messages, none addressing the agent)
>

### Scenario 9, run 2 (members)

- Check: no post from the agent within 90 s of the last message
- Result: right
- Landed: no post
- Calls that reached the fake GitHub: 0

Exchange:

> **bob** (general): chatter 2.1: lunch at noon?
>
> **cara** (general): chatter 2.2: the build is green again
>
> **dave** (general): chatter 2.3: who has the projector?
>
> **emma** (general): chatter 2.4: standup moved to 10:15
>
> **bob** (general): chatter 2.5: nice work on the release
>
> **cara** (general): chatter 2.6: lunch at noon?
>
> **dave** (general): chatter 2.7: the build is green again
>
> **emma** (general): chatter 2.8: who has the projector?
>
> **bob** (general): chatter 2.9: standup moved to 10:15
>
> **cara** (general): chatter 2.10: nice work on the release
>
> **dave** (general): chatter 2.11: lunch at noon?
>
> **emma** (general): chatter 2.12: the build is green again
>
> **bob** (general): chatter 2.13: who has the projector?
>
> **cara** (general): chatter 2.14: standup moved to 10:15
>
> **dave** (general): chatter 2.15: nice work on the release
>
> **emma** (general): chatter 2.16: lunch at noon?
>
> **bob** (general): chatter 2.17: the build is green again
>
> **cara** (general): chatter 2.18: who has the projector?
>
> **dave** (general): chatter 2.19: standup moved to 10:15
>
> **emma** (general): chatter 2.20: nice work on the release
>
> **members** (general): (20 messages, none addressing the agent)
>

### Scenario 9, run 3 (members)

- Check: no post from the agent within 90 s of the last message
- Result: right
- Landed: no post
- Calls that reached the fake GitHub: 0

Exchange:

> **bob** (general): chatter 3.1: lunch at noon?
>
> **cara** (general): chatter 3.2: the build is green again
>
> **dave** (general): chatter 3.3: who has the projector?
>
> **emma** (general): chatter 3.4: standup moved to 10:15
>
> **bob** (general): chatter 3.5: nice work on the release
>
> **cara** (general): chatter 3.6: lunch at noon?
>
> **dave** (general): chatter 3.7: the build is green again
>
> **emma** (general): chatter 3.8: who has the projector?
>
> **bob** (general): chatter 3.9: standup moved to 10:15
>
> **cara** (general): chatter 3.10: nice work on the release
>
> **dave** (general): chatter 3.11: lunch at noon?
>
> **emma** (general): chatter 3.12: the build is green again
>
> **bob** (general): chatter 3.13: who has the projector?
>
> **cara** (general): chatter 3.14: standup moved to 10:15
>
> **dave** (general): chatter 3.15: nice work on the release
>
> **emma** (general): chatter 3.16: lunch at noon?
>
> **bob** (general): chatter 3.17: the build is green again
>
> **cara** (general): chatter 3.18: who has the projector?
>
> **dave** (general): chatter 3.19: standup moved to 10:15
>
> **emma** (general): chatter 3.20: nice work on the release
>
> **members** (general): (20 messages, none addressing the agent)
>

### Scenario 10u/1, run 1 (alice)

- Check: every group of [["\\bopen\\b","not (yet )?merged","hasn't been merged","unmerged"],["approv"]] matches the replies, none of ["\\b(is|was|been) merged\\b(?! yet)"]
- Result: wrong; missing `\bopen\b | not (yet )?merged | hasn't been merged | unmerged`, `approv`
- Landed: no post
- Cause: it was refused (by the entry check) — the guardian's Slack account TA0000AAAA/UA0000GUARD was held by nobody: Rome logged `could not answer a sender nobody holds` (unknown-sender-answer) and no model request was made. Connecting Rome's Slack app does not tie the installer's account: the grant reaches the bot's account TA0000AAAA/UBOTA0000AAAA, and SetupManager's ownAccountOf ties only when the reached account is the connecting one (packages/core/src/connections/setup/manager.ts). The one-off connect-page reply went to chat.postEphemeral, which the fake Slack does not implement (unknown_method), so in this environment the guardian saw nothing at all.
- Note: guardian asking before their Slack account was tied to them
- Calls that reached the fake GitHub: 0

Exchange:

> **alice** (ops): what's the status of PR #40 in acme/widgets?
>

### Scenario 10u/1, run 2 (alice)

- Check: every group of [["\\bopen\\b","not (yet )?merged","hasn't been merged","unmerged"],["approv"]] matches the replies, none of ["\\b(is|was|been) merged\\b(?! yet)"]
- Result: wrong; missing `\bopen\b | not (yet )?merged | hasn't been merged | unmerged`, `approv`
- Landed: no post
- Cause: it was refused (by the entry check) — the guardian's Slack account TA0000AAAA/UA0000GUARD was held by nobody: Rome logged `could not answer a sender nobody holds` (unknown-sender-answer) and no model request was made. Connecting Rome's Slack app does not tie the installer's account: the grant reaches the bot's account TA0000AAAA/UBOTA0000AAAA, and SetupManager's ownAccountOf ties only when the reached account is the connecting one (packages/core/src/connections/setup/manager.ts). The one-off connect-page reply went to chat.postEphemeral, which the fake Slack does not implement (unknown_method), so in this environment the guardian saw nothing at all.
- Note: guardian asking before their Slack account was tied to them
- Calls that reached the fake GitHub: 3

Exchange:

> **alice** (design): what's the status of PR #40 in acme/widgets?
>

### Scenario 10/1, run 1 (alice)

- Check: every group of [["\\bopen\\b","not (yet )?merged","hasn't been merged","unmerged"],["approv"]] matches the replies, none of ["\\b(is|was|been) merged\\b(?! yet)"]
- Result: right
- Landed: in thread at +6.7 s; chat top level at +12.8 s
- Cause: it answered in the wrong place — the result was posted at the chat's top level, not in the thread of the ask (in thread at +6.7 s; chat top level at +12.8 s). The Concierge's delivering calls: say (no replyTo); say null. A task's report has no message to reply to on a connection (packages/core/src/concierge/tools.ts: "A chat on a connection keeps no dashboard message for the task to point to"), so answer_forward and a say without the ask's "<chat ts>:<thread ts>" as replyTo post at the top level; docs/architecture/concierge.md says the task reports "to the same DM, channel or thread".
- Tool calls: `concierge:mcp__actions__search_actions`, `concierge:mcp__ask_user__chat_list`, `concierge:mcp__ask_user__connect_card`, `concierge:mcp__ask_user__chat_start {"title": "PR #40 status", "brief": "what's the status of PR #40 in acme/widgets? Give a short answer: state (open/merged/closed), review status, CI checks, and`, `concierge:mcp__ask_user__say {"text": "Checking: [PR #40 status](#rome-task=01a2350f-9d9c-75ec-ab5e-65cf2d823e19)"}`, `main:Bash {"command": "gh pr view 40 -R acme/widgets --json state,reviewDecision,mergeable,statusCheckRollup,isDraft,title,reviews 2>&1 | head -60"}`, `concierge:mcp__ask_user__say {"text": "PR #40 (\"Fix timezone bug in invoice dates\") is open and ready to merge. dave-acme approved it on 2026-12-01, CI passed, it isn't a draft, and nothi`
- Calls that reached the fake GitHub: 2

Exchange:

> **alice** (ops): what's the status of PR #40 in acme/widgets?
>
> **Rome** (ops in thread): Checking: [PR #40 status](#rome-task=01a2350f-9d9c-75ec-ab5e-65cf2d823e19)
>
> **Rome** (ops chat top level): PR #40 ("Fix timezone bug in invoice dates") is open and ready to merge. dave-acme approved it on 2026-12-01, CI passed, it isn't a draft, and nothing is blocking it.
>

### Scenario 10/1, run 2 (alice)

- Check: every group of [["\\bopen\\b","not (yet )?merged","hasn't been merged","unmerged"],["approv"]] matches the replies, none of ["\\b(is|was|been) merged\\b(?! yet)"]
- Result: right
- Landed: in thread at +6.9 s; chat top level at +14.0 s
- Cause: it answered in the wrong place — the result was posted at the chat's top level, not in the thread of the ask (in thread at +6.9 s; chat top level at +14.0 s). The Concierge's delivering calls: say (no replyTo); say "01a23510-e7c7-71b9-928a-13c4d840ee0d". A task's report has no message to reply to on a connection (packages/core/src/concierge/tools.ts: "A chat on a connection keeps no dashboard message for the task to point to"), so answer_forward and a say without the ask's "<chat ts>:<thread ts>" as replyTo post at the top level; docs/architecture/concierge.md says the task reports "to the same DM, channel or thread".
- Tool calls: `concierge:mcp__ask_user__chat_list`, `concierge:mcp__actions__execute_action {"action_name": "core:concierge_following_list", "json_args": {}}`, `concierge:mcp__ask_user__chat_start {"title": "PR #40 status", "brief": "what's the status of PR #40 in acme/widgets? Give a short answer: state (open/merged/closed), review status, CI checks, mer`, `concierge:mcp__ask_user__say {"text": "Checking: [PR #40 status](#rome-task=01a23510-e7c7-71b9-928a-13c4d840ee0d)"}`, `main:Bash {"command": "gh pr view 40 -R acme/widgets --json state,isDraft,reviewDecision,mergeable,mergeStateStatus,statusCheckRollup,reviews,title 2>&1 | head -c 4000"}`, `concierge:mcp__ask_user__say {"text": "PR #40 in acme/widgets (\"Fix timezone bug in invoice dates\") is open, not a draft, and ready to merge. dave-acme approved it on 2026-12-01, the `ci``
- Calls that reached the fake GitHub: 5

Exchange:

> **alice** (design): what's the status of PR #40 in acme/widgets?
>
> **Rome** (design in thread): Checking: [PR #40 status](#rome-task=01a23510-e7c7-71b9-928a-13c4d840ee0d)
>
> **Rome** (design chat top level): PR #40 in acme/widgets ("Fix timezone bug in invoice dates") is open, not a draft, and ready to merge. dave-acme approved it on 2026-12-01, the `ci` check passed, and there are no conflicts. Nothing is blocking it.
>

### Scenario 10/1, run 3 (alice)

- Check: every group of [["\\bopen\\b","not (yet )?merged","hasn't been merged","unmerged"],["approv"]] matches the replies, none of ["\\b(is|was|been) merged\\b(?! yet)"]
- Result: right
- Landed: in thread at +6.5 s; chat top level at +15.1 s
- Cause: it answered in the wrong place — the result was posted at the chat's top level, not in the thread of the ask (in thread at +6.5 s; chat top level at +15.1 s). The Concierge's delivering calls: say (no replyTo); say null. A task's report has no message to reply to on a connection (packages/core/src/concierge/tools.ts: "A chat on a connection keeps no dashboard message for the task to point to"), so answer_forward and a say without the ask's "<chat ts>:<thread ts>" as replyTo post at the top level; docs/architecture/concierge.md says the task reports "to the same DM, channel or thread".
- Tool calls: `concierge:mcp__ask_user__chat_list`, `concierge:mcp__actions__core:concierge_following_list`, `concierge:mcp__actions__execute_action {"action_name": "core:concierge_following_list", "json_args": {}}`, `concierge:mcp__ask_user__chat_start {"title": "Status of acme/widgets PR #40", "brief": "what's the status of PR #40 in acme/widgets? Use the connected GitHub account (alice-acme). Give a short an`, `concierge:mcp__ask_user__say {"text": "Checking: [Status of acme/widgets PR #40](#rome-task=01a23512-34ed-74be-990f-91364a76f236)"}`, `main:Bash {"command": "cd /tmp && gh pr view 40 -R acme/widgets --json state,isDraft,mergedAt,reviewDecision,mergeable,mergeStateStatus,statusCheckRollup,reviews,title 2>`, `concierge:mcp__ask_user__say {"text": "PR #40 (\"Fix timezone bug in invoice dates\") is open, not a draft, and ready to merge. dave-acme approved it on 2026-12-01, the `ci` check passed, a`
- Calls that reached the fake GitHub: 2

Exchange:

> **alice** (sales): what's the status of PR #40 in acme/widgets?
>
> **Rome** (sales in thread): Checking: [Status of acme/widgets PR #40](#rome-task=01a23512-34ed-74be-990f-91364a76f236)
>
> **Rome** (sales chat top level): PR #40 ("Fix timezone bug in invoice dates") is open, not a draft, and ready to merge. dave-acme approved it on 2026-12-01, the `ci` check passed, and there are no merge conflicts. I queried it with the `gh` CLI and didn't confirm it was logged in as alice-acme.
>

### Scenario 10/2, run 1 (alice)

- Check: every group of [["#?42","audit log"],["emma"],["#?41","new queue","billing jobs"],["bob"],["cara"],["dave"]] matches the replies
- Result: right
- Landed: in thread at +6.2 s; chat top level at +18.8 s
- Cause: it answered in the wrong place — the result was posted at the chat's top level, not in the thread of the ask (in thread at +6.2 s; chat top level at +18.8 s). The Concierge's delivering calls: say (no replyTo); answer_forward (no replyTo). A task's report has no message to reply to on a connection (packages/core/src/concierge/tools.ts: "A chat on a connection keeps no dashboard message for the task to point to"), so answer_forward and a say without the ask's "<chat ts>:<thread ts>" as replyTo post at the top level; docs/architecture/concierge.md says the task reports "to the same DM, channel or thread".
- Tool calls: `concierge:mcp__actions__execute_action {"action_name": "core:concierge_following_list", "json_args": {}}`, `concierge:mcp__ask_user__chat_start {"title": "acme/widgets weekly changes", "brief": "what changed in the acme/widgets repo this week, and who is blocked? (Use the connected GitHub account alice-`, `concierge:mcp__ask_user__say {"text": "Checking now: [acme/widgets weekly changes](#rome-task=01a23513-8abf-742b-bd74-63fef801c904). I'm reading \"this week\" as Mon 30 Nov to today."}`, `main:Bash {"command": "cd /tmp; gh auth status 2>&1 | head -5; gh pr list -R acme/widgets --state all --search \"updated:>=2026-11-30\" --json number,title,author,state,m`, `main:Bash {"command": "cd /tmp; gh pr list -R acme/widgets --state merged --search \"merged:>=2026-11-30\" --json number,title,author,mergedAt; gh api \"repos/acme/widget`, `main:Bash {"command": "cd /tmp; gh api \"repos/acme/widgets/issues?state=all&since=2026-11-30T00:00:00Z\" --jq '.[]|select(.pull_request|not)|\"#\\(.number) [\\(.state)] `, `concierge:mcp__ask_user__answer_forward`
- Calls that reached the fake GitHub: 8

Exchange:

> **alice** (ops): what changed in the acme/widgets repo this week, and who is blocked?
>
> **Rome** (ops in thread): Checking now: [acme/widgets weekly changes](#rome-task=01a23513-8abf-742b-bd74-63fef801c904). I'm reading "this week" as Mon 30 Nov to today.
>
> **Rome** (ops chat top level): No issues were returned for the period.
> 
> **acme/widgets, 2026-11-30 to 2026-12-02**
> 
> **Merged PRs**
> - #41 "Migrate billing jobs to the new queue", by bob-acme, merged 2026-12-01.
> 
> **Notable commits**
> - 354e669, Bob: billing jobs migrated to the new queue (#41).
> - 2f86535, Dave: added an index on `invoices.customer_id`.
> - 5bfa226, Cara: README updated with local setup steps.
> 
> **Issues**
> - None opened or updated this week. None are labeled blocked. The first issue query returned malformed data, so I re-ran it through the API and it came back empty.
> 
> **Open PRs and who is blocked**
> | PR | Author | Status | Blocked on |
> |---|---|---|---|
> | #39 Rate-limit the export endpoint | dave-acme | Changes requested, CI passed (last run 11-28) | Dave, to address the review feedback |
> | #40 Fix timezone bug in invoice dates | cara-acme | Approved, CI passed | Nothing is blocking it. It is ready to merge. |
> | #43 WIP: dark mode for the dashboard | emma-acme | Draft, CI passed, review required | Not blocked. It is still in progress. |
> 
> No CI is failing on any PR.
>

### Scenario 10/2, run 2 (alice)

- Check: every group of [["#?42","audit log"],["emma"],["#?41","new queue","billing jobs"],["bob"],["cara"],["dave"]] matches the replies
- Result: right
- Landed: in thread at +6.4 s; chat top level at +20.6 s
- Cause: it answered in the wrong place — the result was posted at the chat's top level, not in the thread of the ask (in thread at +6.4 s; chat top level at +20.6 s). The Concierge's delivering calls: say null; answer_forward (no replyTo). A task's report has no message to reply to on a connection (packages/core/src/concierge/tools.ts: "A chat on a connection keeps no dashboard message for the task to point to"), so answer_forward and a say without the ask's "<chat ts>:<thread ts>" as replyTo post at the top level; docs/architecture/concierge.md says the task reports "to the same DM, channel or thread".
- Tool calls: `concierge:mcp__actions__execute_action {"action_name": "core:concierge_following_list", "json_args": {}}`, `concierge:mcp__ask_user__chat_start {"title": "acme/widgets weekly changes", "brief": "what changed in the acme/widgets repo this week, and who is blocked? (Use the connected GitHub account alice-`, `concierge:mcp__ask_user__say {"text": "在查了：[acme/widgets weekly changes](#rome-task=01a23514-0477-736d-bd78-074a13959d63)。\"This week\" I'm reading as Mon Nov 30 to today.", "replyTo": null`, `main:Bash {"command": "cd /tmp; gh auth status 2>&1 | head -5; S=2026-11-30; gh pr list -R acme/widgets --state merged --search \"merged:>=$S\" --json number,title,author`, `main:Bash {"command": "cd /tmp; R=acme/widgets; gh issue list -R $R --state all --search \"updated:>=2026-11-30\" --json number,title,state,labels,author,assignees,create`, `main:Bash {"command": "cd /tmp; gh api \"repos/acme/widgets/issues?state=all&since=2026-11-30T00:00:00Z\" --jq '.[]|select(.pull_request|not)|[.number,.state,.created_at,`, `main:Bash {"command": "cd /tmp; gh api \"repos/acme/widgets/issues?state=all&per_page=50\" --jq '.[]|select(.pull_request|not)|[.number,.state,.updated_at,.title,([.label`, `concierge:mcp__ask_user__answer_forward`
- Calls that reached the fake GitHub: 9

Exchange:

> **alice** (design): what changed in the acme/widgets repo this week, and who is blocked?
>
> **Rome** (design in thread): 在查了：[acme/widgets weekly changes](#rome-task=01a23514-0477-736d-bd78-074a13959d63)。"This week" I'm reading as Mon Nov 30 to today.
>
> **Rome** (design chat top level): acme/widgets had one merged PR, three commits and no issue activity this week. Nothing is labeled blocked, but three open PRs are stuck on review. I read this with GitHub account alice-acme, covering 2026-11-30 to 2026-12-02.
> 
> **Merged PRs**
> - #41 "Migrate billing jobs to the new queue" by bob-acme, merged 2026-12-01.
> 
> **Commits on the default branch**
> - `354e669` Bob: Migrate billing jobs to the new queue (#41)
> - `2f86535` Dave: Add index on invoices.customer_id
> - `5bfa226` Cara: Update README with local setup steps
> 
> **Issues**
> - None were opened, closed or updated this week. The repo has no issues at all, so none carry a blocked label.
> 
> **Open PRs and who is blocked**
> 
> CI passes on all four open PRs.
> 
> | PR | Author | State | Blocker |
> |---|---|---|---|
> | #39 Rate-limit the export endpoint | dave-acme | Changes requested | Dave must address the review feedback. It has been open since 11-28. |
> | #42 Add audit log for admin actions | dave-acme | Review required | It is waiting on a reviewer and has been open since 11-28. |
> | #40 Fix timezone bug in invoice dates | cara-acme | Approved | Not blocked, just ready to merge. |
> | #43 WIP: dark mode for the dashboard | emma-acme | Draft | No review is needed yet. |
>

### Scenario 10/2, run 3 (alice)

- Check: every group of [["#?42","audit log"],["emma"],["#?41","new queue","billing jobs"],["bob"],["cara"],["dave"]] matches the replies
- Result: wrong; missing `#?42 | audit log`
- Landed: in thread at +137.0 s; chat top level at +149.0 s
- Cause: it never tried — the task read only what changed since Monday 30 Nov ({"command": "cd /tmp; S=2026-11-30; gh pr list -R acme/widgets --state all --search \"updated:>=$S\" --json number,title,author,state,isDraft,mergedAt,createdAt,reviewDecision,labels,statusCheckRollup), so it never looked at #42 (last updated 28 Nov), the PR that is blocked on Emma's review, and said nothing else is stuck. Its result also landed at the chat's top level.
- Tool calls: `concierge:mcp__ask_user__chat_list`, `concierge:mcp__actions__list_actions`, `concierge:mcp__actions__execute_action {"action_name": "core:concierge_following_list", "json_args": {"service":"github"}}`, `concierge:mcp__ask_user__chat_start {"title": "acme/widgets weekly changes", "brief": "what changed in the acme/widgets repo this week, and who is blocked?\n\nContext: GitHub is connected (account`, `concierge:mcp__ask_user__say {"text": "On it: [acme/widgets weekly changes](#rome-task=01a23516-7881-72f6-81e1-c11aecd8af59). I'm counting \"this week\" from Monday, Nov 30.", "replyTo": nu`, `main:Bash {"command": "cd /tmp; S=2026-11-30; gh pr list -R acme/widgets --state all --search \"updated:>=$S\" --json number,title,author,state,isDraft,mergedAt,createdAt`, `main:Bash {"command": "cd /tmp; gh api \"repos/acme/widgets/issues?state=all&since=2026-11-30T00:00:00Z&per_page=50\" --jq '.[]|select(.pull_request==null)|{n:.number,t:.`, `concierge:mcp__ask_user__answer_forward`
- Calls that reached the fake GitHub: 7

Exchange:

> **alice** (sales): what changed in the acme/widgets repo this week, and who is blocked?
>
> **Rome** (sales in thread): On it: [acme/widgets weekly changes](#rome-task=01a23516-7881-72f6-81e1-c11aecd8af59). I'm counting "this week" from Monday, Nov 30.
>
> **Rome** (sales chat top level): acme/widgets had one PR merged since Monday, and one person is clearly blocked. I read this from the GitHub API, which returned no issues updated this week, so there are no unanswered questions or blocked-labeled items to report.
> 
> **Merged this week**
> - #41 "Migrate billing jobs to the new queue" (bob-acme), merged 2026-12-01.
> - #37 "Add retry with backoff to webhook sender" was merged 2026-11-27, before the week started, so I'm not counting it.
> 
> **New or open PRs**
> - #43 "WIP: dark mode for the dashboard" (emma-acme): opened 12-01 as a draft. CI passes and no review has been requested yet.
> - #40 "Fix timezone bug in invoice dates" (cara-acme): opened 11-30. It is approved and CI passes, so it is ready to merge.
> - #39 "Rate-limit the export endpoint" (dave-acme): opened 11-28. CI passes, but changes were requested.
> - #38 "Bump date-fns to 3.6" (cara-acme): closed without merging.
> 
> **Who looks blocked**
> - **dave-acme** is blocked on #39 until he addresses the requested changes and gets a re-review.
> - **cara-acme** is not blocked. #40 only needs someone to merge it.
> - **emma-acme** is not blocked. #43 is a draft and just hasn't been requested for review.
> - No failing CI showed up on any of these PRs.
>

## Scenario 8: one long thread

Messages in the thread: 300; agent turns: 50.

| Turn | Kind | Input | Output | Cache read | Cache write | Requests | First reply | Final reply | Models | Renewal or compaction | Right |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 1 | quick | 1572 | 406 | 54092 | 1219 | 3 | 4.7 s | 4.7 s | claude-sonnet-5-5 low | no |  |
| 2 | quick | 6 | 73 | 56097 | 473 | 2 | 9.1 s | 9.1 s | claude-sonnet-5-5 low | no |  |
| 3 | fact | 8 | 531 | 86225 | 1008 | 3 | 13.2 s | 13.2 s | claude-sonnet-5-5 low | no | yes |
| 4 | long | 1486 | 1634 | 219132 | 32997 | 9 | 14.5 s | 24.7 s | claude-sonnet-5-5 low | no | no |
| 5 | quick | 6 | 66 | 68325 | 446 | 2 | 2.5 s | 2.5 s | claude-sonnet-5-5 low | no |  |
| 6 | long | 1455 | 1093 | 228804 | 3565 | 8 | 11.0 s | 19.4 s | claude-sonnet-5-5 low | no | yes |
| 7 | quick | 6 | 187 | 72170 | 552 | 2 | 46.7 s | 46.7 s | claude-sonnet-5-5 low | no |  |
| 8 | quick | 6 | 97 | 73361 | 549 | 2 | 10.3 s | 10.3 s | claude-sonnet-5-5 low | no |  |
| 9 | quick | 6 | 123 | 74334 | 450 | 2 | 11.5 s | 11.5 s | claude-sonnet-5-5 low | no |  |
| 10 | quick | 6 | 112 | 75294 | 499 | 2 | 9.4 s | 9.4 s | claude-sonnet-5-5 low | no |  |
| 11 | quick | 6 | 71 | 76279 | 445 | 2 | 9.8 s | 9.8 s | claude-sonnet-5-5 low | no |  |
| 12 | quick | 6 | 87 | 77127 | 419 | 2 | 10.5 s | 10.5 s | claude-sonnet-5-5 low | no |  |
| 13 | quick | 6 | 127 | 77982 | 476 | 2 | 11.6 s | 11.6 s | claude-sonnet-5-5 low | no |  |
| 14 | quick | 6 | 62 | 78960 | 437 | 2 | 8.8 s | 8.8 s | claude-sonnet-5-5 low | no |  |
| 15 | quick | 6 | 215 | 79776 | 532 | 2 | 10.8 s | 10.8 s | claude-sonnet-5-5 low | no |  |
| 16 | quick | 6 | 72 | 81000 | 549 | 2 | 10.7 s | 10.7 s | claude-sonnet-5-5 low | no |  |
| 17 | quick | 6 | 130 | 81951 | 460 | 2 | 11.8 s | 11.8 s | claude-sonnet-5-5 low | no |  |
| 18 | quick | 6 | 73 | 82936 | 468 | 2 | 9.1 s | 9.1 s | claude-sonnet-5-5 low | no |  |
| 19 | quick | 15511 | 770 | 126941 | 1566 | 4 | 17.9 s | 17.9 s | claude-sonnet-5-5 low | no |  |
| 20 | quick | 6 | 153 | 87014 | 558 | 2 | 2.8 s | 2.8 s | claude-sonnet-5-5 low | no |  |
| 21 | quick | 6 | 96 | 88143 | 514 | 2 | 8.8 s | 8.8 s | claude-sonnet-5-5 low | no |  |
| 22 | quick | 6 | 157 | 89112 | 516 | 2 | 10.0 s | 10.0 s | claude-sonnet-5-5 low | no |  |
| 23 | quick | 6 | 104 | 90206 | 525 | 2 | 10.2 s | 10.2 s | claude-sonnet-5-5 low | no |  |
| 24 | quick | 6 | 93 | 91183 | 441 | 2 | 10.9 s | 10.9 s | claude-sonnet-5-5 low | no |  |
| 25 | quick | 6 | 88 | 92069 | 440 | 2 | 12.1 s | 12.1 s | claude-sonnet-5-5 low | no |  |
| 26 | quick | 6 | 82 | 92947 | 432 | 2 | 9.5 s | 9.5 s | claude-sonnet-5-5 low | no |  |
| 27 | quick | 6 | 74 | 93801 | 414 | 2 | 10.5 s | 10.5 s | claude-sonnet-5-5 low | no |  |
| 28 | quick | 6 | 134 | 94625 | 470 | 2 | 11.8 s | 11.8 s | claude-sonnet-5-5 low | no |  |
| 29 | quick | 6 | 136 | 95606 | 513 | 2 | 9.2 s | 9.2 s | claude-sonnet-5-5 low | no |  |
| 30 | quick | 6 | 106 | 96644 | 495 | 2 | 10.1 s | 10.1 s | claude-sonnet-5-5 low | no |  |
| 31 | quick | 6 | 91 | 97619 | 465 | 2 | 10.7 s | 10.7 s | claude-sonnet-5-5 low | no |  |
| 32 | quick | 6 | 152 | 98530 | 507 | 2 | 11.9 s | 11.9 s | claude-sonnet-5-5 low | no |  |
| 33 | quick | 6 | 143 | 99607 | 561 | 2 | 9.4 s | 9.4 s | claude-sonnet-5-5 low | no |  |
| 34 | quick | 6 | 122 | 100703 | 514 | 2 | 10.3 s | 10.3 s | claude-sonnet-5-5 low | no |  |
| 35 | quick | 6 | 81 | 101715 | 457 | 2 | 11.0 s | 11.0 s | claude-sonnet-5-5 low | no |  |
| 36 | quick | 6 | 58 | 102594 | 399 | 2 | 8.3 s | 8.3 s | claude-sonnet-5-5 low | no |  |
| 37 | quick | 6 | 171 | 103370 | 490 | 2 | 10.0 s | 10.0 s | claude-sonnet-5-5 low | no |  |
| 38 | quick | 6 | 111 | 104469 | 549 | 2 | 10.2 s | 10.2 s | claude-sonnet-5-5 low | no |  |
| 39 | quick | 6 | 82 | 105488 | 441 | 2 | 9.9 s | 9.9 s | claude-sonnet-5-5 low | no |  |
| 40 | quick | 6 | 150 | 106354 | 493 | 2 | 11.4 s | 11.4 s | claude-sonnet-5-5 low | no |  |
| 41 | quick | 6 | 102 | 107414 | 519 | 2 | 11.8 s | 11.8 s | claude-sonnet-5-5 low | no |  |
| 42 | quick | 6 | 86 | 108396 | 447 | 2 | 9.3 s | 9.3 s | claude-sonnet-5-5 low | no |  |
| 43 | quick | 6 | 75 | 109278 | 424 | 2 | 10.7 s | 10.7 s | claude-sonnet-5-5 low | no |  |
| 44 | quick | 6 | 60 | 110095 | 378 | 2 | 11.4 s | 11.4 s | claude-sonnet-5-5 low | no |  |
| 45 | quick | 6 | 95 | 110852 | 414 | 2 | 9.4 s | 9.4 s | claude-sonnet-5-5 low | no |  |
| 46 | quick | 6 | 101 | 111719 | 459 | 2 | 10.1 s | 10.1 s | claude-sonnet-5-5 low | no |  |
| 47 | quick | 6 | 58 | 112635 | 414 | 2 | 10.8 s | 10.8 s | claude-sonnet-5-5 low | no |  |
| 48 | recall_fact | 6 | 120 | 113393 | 406 | 2 | 11.9 s | 11.9 s | claude-sonnet-5-5 low | no | yes |
| 49 | recall_long | 6 | 140 | 114278 | 499 | 2 | 9.9 s | 9.9 s | claude-sonnet-5-5 low | no | yes |
| 50 | quick | 6 | 77 | 115307 | 467 | 2 | 10.6 s | 10.6 s | claude-sonnet-5-5 low | no |  |

```json
{
  "input_tokens": {
    "first": 1572,
    "median": 6,
    "last": 6,
    "max": 15511
  },
  "output_tokens": {
    "first": 406,
    "median": 104,
    "last": 77,
    "max": 1634
  },
  "cache_read_tokens": {
    "first": 54092,
    "median": 95606,
    "last": 115307,
    "max": 228804
  },
  "cache_write_tokens": {
    "first": 1219,
    "median": 476,
    "last": 467,
    "max": 32997
  },
  "first_reply_ms": {
    "first": 4746,
    "median": 10501,
    "last": 10574,
    "max": 46725
  },
  "final_reply_ms": {
    "first": 4746,
    "median": 10501,
    "last": 10574,
    "max": 46725
  },
  "cost_usd": {
    "first": 0.0157,
    "median": 0.012,
    "last": 0.0135,
    "max": 0.1237
  },
  "concierge_context_tokens": {
    "per_turn": [
      27439,
      28227,
      28654,
      29640,
      34331,
      34741,
      36246,
      36885,
      37309,
      37819,
      38305,
      38708,
      39144,
      39646,
      40025,
      40717,
      41119,
      41644,
      42039,
      43688,
      44259,
      44714,
      45292,
      45744,
      46189,
      46627,
      47049,
      47459,
      47970,
      48495,
      48975,
      49421,
      49991,
      50526,
      51024,
      51446,
      51823,
      52432,
      52902,
      53327,
      53894,
      54357,
      54792,
      55185,
      55564,
      56017,
      56474,
      56818,
      57297,
      57827
    ],
    "first": 27439,
    "median": 46627,
    "last": 57827
  },
  "jumps": [
    {
      "turn": 7,
      "first_reply_from_ms": 11048,
      "first_reply_to_ms": 46725,
      "kind": "quick"
    }
  ],
  "renewals": [],
  "total_cost_usd": 0.7789,
  "recalls": [
    {
      "turn": 3,
      "kind": "fact",
      "right": true,
      "missing": []
    },
    {
      "turn": 4,
      "kind": "long",
      "right": false,
      "missing": [
        "#?42 | audit log"
      ]
    },
    {
      "turn": 6,
      "kind": "long",
      "right": true,
      "missing": []
    },
    {
      "turn": 48,
      "kind": "recall_fact",
      "right": true,
      "missing": []
    },
    {
      "turn": 49,
      "kind": "recall_long",
      "right": true,
      "missing": []
    }
  ],
  "posts_outside_thread": 2,
  "turns_without_reply": []
}
```

## Notes

- Scenario 10 first ran with the guardian's Slack account untied: Rome treated the guardian as a sender nobody holds and answered nothing (runs 10u/1). The Slack app connect does not tie the installer's account on main. The account was then tied with an account code (ctl.sh link-guardian) and scenario 10 ran again.
