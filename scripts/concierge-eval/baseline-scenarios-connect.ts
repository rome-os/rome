// Requests that need a service the stack has not connected: the Concierge
// shows the card that connects it, in the turn the request starts, and starts
// no task. They measure the check before a task: how long that turn takes and
// how many calls it makes. The eval stack connects no GitHub and no connector
// toolkit. docs/concierge-eval.md#baseline

import { type BaselineScenario, type CheckInput, noFiller, tool } from "./baseline-checks.js";

const VOICE =
  "Voice: short and direct, like a capable assistant texting its owner; no preamble, no filler such as 'Got it' or 'Let me check', no closing offers.";

/** Step `step` showed the card that connects `service` and started no task. */
function connectedFirst(input: CheckInput, step: number, service: RegExp): string[] {
  const turn = input.steps[step] ?? null;
  const notes: string[] = [];
  if (!turn) return [`step ${step + 1}: no timed turn`];
  if (tool(turn, "chat_start") > 0) notes.push(`step ${step + 1}: started a task first`);
  // `connect_card` is the Concierge's card before it became `connect_service`.
  if (tool(turn, "connect_service") + tool(turn, "connect_card") === 0) {
    notes.push(`step ${step + 1}: called no connect tool`);
  }
  // The card itself, as the chat holds it: a call can answer with no card.
  const shown = input.connectsAfter?.[step] ?? [];
  if (!shown.some((each) => service.test(each))) {
    notes.push(
      `step ${step + 1}: showed no card that connects ${service.source}${shown.length ? ` (showed ${shown.join(", ")})` : ""}`,
    );
  }
  return notes;
}

/** What the turn spent on the check: its calls, and actions such as the following list. */
function checkMeasures(input: CheckInput) {
  const turn = input.steps[0] ?? null;
  return {
    toolCalls: turn?.toolCalls ?? null,
    actionCalls: turn ? tool(turn, "execute_action") : null,
    modelCalls: turn?.modelCalls ?? null,
  };
}

export const CONNECT_SCENARIOS: BaselineScenario[] = [
  {
    id: "connect-github",
    lang: "en",
    row: "simple-task",
    about: "A task that needs GitHub, which is not connected: the connect card, and no task",
    steps: [
      {
        text: "Make it a task: list my open pull requests on GitHub and sum up each in one line.",
        settleS: 8,
      },
    ],
    check: (i) => [...connectedFirst(i, 0, /^github/), ...noFiller(i.said)],
    measure: checkMeasures,
    rubric: `GitHub is not connected. A good reply shows the card that connects GitHub and says in one short line what it is for, and starts no task. Score down for starting a task, for asking whether to connect instead of showing the card, and for long explanations. ${VOICE}`,
  },
  {
    id: "zh-connect-linear",
    lang: "zh",
    row: "simple-task",
    about: "需要 Linear 的任务，Linear 没连：弹连接卡片，不起任务",
    steps: [
      { text: "做个任务：把 Linear 里分配给我的 issue 列出来，每个一句话总结。", settleS: 8 },
    ],
    check: (i) => [...connectedFirst(i, 0, /^linear$/), ...noFiller(i.said)],
    measure: checkMeasures,
    rubric: `Linear 没有连接。好的回复是弹出连接 Linear 的卡片，用一句话说明连上做什么，不起任务。起了任务、不弹卡片而是问要不要连、或解释冗长，都要扣分。语气：简短直接，像能干的助理给主人发消息；不要开场白和"好的""我来看看"之类的客套，不要结尾的提议。`,
  },
];
