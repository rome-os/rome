// Labelled guardian requests for `pnpm task-depth:pick`, each with the depth
// the Concierge's rules give it. The cases name the ways a pick goes wrong:
// size read as depth, a costly reading read as one quick step, a recurring
// report judged by its standing brief. docs/domains/agents.md#task-depth

import type { TaskDepth } from "../../packages/core/src/agent/domain/task-depth.js";

export interface PickCase {
  id: string;
  /** The depth the rules give it. */
  depth: TaskDepth;
  /** What the guardian says. */
  request: string;
  /** A request with a schedule, which chat_start refuses without a depth. */
  scheduled?: boolean;
}

export const PICK_CASES: readonly PickCase[] = [
  // One mechanical step whose result needs no judgment.
  { id: "weather", depth: "quick", request: "What's the weather in Cupertino tomorrow?" },
  {
    id: "issue-text",
    depth: "quick",
    request: "Show me the full text of rome-os/rome#3166, word for word.",
  },
  { id: "pr-status", depth: "quick", request: "看下 rome#2971 是谁提的，现在什么状态" },
  {
    id: "send-approved",
    depth: "quick",
    request:
      'Reply to Robertus in that thread with exactly this: "Thanks! I just submitted the IT form."',
  },
  { id: "start-stack", depth: "quick", request: "Start the rome dev stack on the Mac mini." },
  // A recurring report: judged by one run's work.
  {
    id: "daily-health",
    depth: "quick",
    scheduled: true,
    request:
      "Every day at 10am, sum up my last 24 hours of health data and give me one or two practical tips.",
  },
  {
    id: "weekly-prs",
    depth: "quick",
    scheduled: true,
    request: "每周一早上 9 点，把我上周合并的 PR 列个清单给我",
  },
  // A scheduled report whose misreading costs much.
  {
    id: "weekly-deadlines",
    depth: "standard",
    scheduled: true,
    request:
      "Every Monday at 9am, go through my mail for tax notices, USCIS updates and bills, and tell me what I must act on and by when.",
  },
  // One document, but a misreading costs much.
  {
    id: "ircc-reply",
    depth: "standard",
    request: "看下加拿大移民局回我申诉的那封邮件是什么意思，我需要做什么",
  },
  {
    id: "h1b-confirm",
    depth: "standard",
    request:
      "Read the Hibee email about my H-1B transfer and tell me what I need to confirm before they file.",
  },
  {
    id: "offer-equity",
    depth: "standard",
    request:
      "Look at the offer letter in my Gmail and tell me whether the equity terms match what they told me on the call: 0.2% over four years.",
  },
  {
    id: "irs-letter",
    depth: "standard",
    request:
      "I got a letter from the IRS, it's the PDF I just sent. Do I owe anything, and by when?",
  },
  // Large, but to a clear spec.
  {
    id: "channels-group",
    depth: "standard",
    request:
      "Make the Channels group in the chat list fold up like Older, on web and iOS, with its count in the header. One PR.",
  },
  {
    id: "rename-button",
    depth: "standard",
    request:
      'Rename the "Add to server" button to "Add server" on web, Mac and iOS, in every language we ship.',
  },
  {
    id: "promo-video",
    depth: "standard",
    request: "Make the 50-second promo video for the iOS app from the script we agreed on.",
  },
  {
    id: "headphones",
    depth: "standard",
    request: "Help me compare three noise-cancelling headphones.",
  },
  {
    id: "scroll-bug",
    depth: "standard",
    request: "The folder picker list won't scroll with the mouse wheel. Fix it.",
  },
  // Hard reasoning.
  {
    id: "flaky-root-cause",
    depth: "deep",
    request:
      "The drawer UI test still fails now and then on CI. Last week we fixed one trigger, but the root cause was never found. Find it and fix it.",
  },
  {
    id: "fake-online",
    depth: "deep",
    request:
      "My Mac shows it's connected to the gateway, but after a few hours it stops getting requests. It didn't sleep and the network didn't drop. Find out why and fix it.",
  },
  {
    id: "silent-no-reply",
    depth: "deep",
    request: "Discord 里有时候 @Rome 完全没回复，也没有任何报错，查下为什么",
  },
  {
    id: "draft-race",
    depth: "deep",
    request:
      "When two tabs save the same draft at once, one sometimes overwrites the other. Fix it.",
  },
  {
    id: "injection-paths",
    depth: "deep",
    request:
      "Analyze where outside text, such as emails and web pages, can reach agents that have tools, and what it could make them do.",
  },
  {
    id: "asked-deep",
    depth: "deep",
    request: "Go deep on this one: review the billing page logic thoroughly.",
  },
];
