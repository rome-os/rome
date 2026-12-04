import { describe, expect, it } from "@rstest/core";
import { fillProject, hiddenTotal, neutralProject, parseTap } from "./compare-code.js";
import {
  JUDGE_PROMPT_VERSION,
  accuracyPrompt,
  fidelityPrompt,
  linkedFiles,
  parseAccuracy,
  taskOutput,
  messagesText,
  parseFidelity,
  parseSideBySide,
  shuffled,
  sideBySidePrompt,
} from "./compare-judge.js";
import { COMPARE_PROMPTS, factsIn } from "./compare-prompts.js";
import {
  type CompareRun,
  accuracyMarkdown,
  atMs,
  compactions,
  compareMarkdown,
  growthPerResult,
  isClaudeModel,
} from "./compare-report.js";

const run = (over: Partial<CompareRun>): CompareRun => ({
  id: "mortgage-zh",
  kind: "finance",
  lang: "zh",
  config: "plain",
  chat: "plain",
  model: "m",
  effort: "high",
  run: 1,
  version: 1,
  chatId: "c",
  transcript: [],
  final: "answer",
  ranEffort: ["high"],
  route: null,
  tasks: [],
  briefFacts: null,
  answerFacts: { task: null, final: { kept: 1, total: 2, missing: ["b"] } },
  latency: { firstReplyMs: 2000, turnEndMs: 9000, finalMs: 9000 },
  notes: [],
  judged: null,
  ...over,
});

describe("compare judge", () => {
  it("shuffles the same way for the same seed, and hides which chat wrote which", () => {
    const items = ["plain", "final", "task"];
    expect(shuffled(items, "s")).toEqual(shuffled(items, "s"));
    const { prompt, labels } = sideBySidePrompt(
      "rubric",
      "request",
      items.map((key, i) => ({ key, text: `answer number ${i}` })),
      "s",
    );
    expect([...labels.values()].sort()).toEqual([...items].sort());
    expect(prompt).not.toMatch(/plain|concierge|task chat/i);
  });

  it("shows a task's start and its result as separate messages, with their times", () => {
    const text = messagesText([
      { afterMs: 7_400, text: "On it: [Ledger](#rome-task=abc)" },
      { afterMs: 236_000, text: "Built; 32 tests pass." },
    ]);
    expect(text).toBe(
      "[Message 1, +7 s after the request]\nOn it: [Ledger](#rome-task=abc)\n\n[Message 2, +236 s after the request]\nBuilt; 32 tests pass.",
    );
    expect(
      messagesText([
        { afterMs: null, text: "a" },
        { afterMs: 5_000, text: "b" },
      ]),
    ).toBe("[Message 1]\na\n\n[Message 2, +5 s after the request]\nb");
  });

  it("heads a single message the same way, so the layout never tells the chats apart", () => {
    expect(messagesText([{ afterMs: 20_000, text: "The answer." }])).toBe(
      "[Message 1, +20 s after the request]\nThe answer.",
    );
    expect(messagesText([])).toBe("");
  });

  it("names every chat's project folder the same way", () => {
    const project = { name: "cmp-plain-r1-x-ab", path: "/p/cmp-plain-r1-x-ab" };
    expect(neutralProject("in /p/cmp-plain-r1-x-ab (cmp-plain-r1-x-ab)", project)).toBe(
      "in {path} ({project})",
    );
    expect(neutralProject("as is", undefined)).toBe("as is");
  });

  it("tells the judge a task-start line is the live task chip, and to score the result", () => {
    const { prompt } = sideBySidePrompt("rubric", "request", [{ key: "final", text: "x" }], "s");
    expect(prompt).toContain("#rome-task=");
    expect(prompt).toContain("Score the delivered result");
    expect(prompt).toMatch(/only if it is long, wrong, or no result follows/);
    expect(prompt).toMatch(/times are context, not something to score/);
  });

  it("maps the scores back to the candidates, and wants one for each", () => {
    const labels = new Map([
      ["A", "final"],
      ["B", "plain"],
    ]);
    const reply =
      'Sure.\n{"scores":[{"answer":"A","score":3,"why":"x"},{"answer":"B","score":5,"why":"y"}]}';
    expect(parseSideBySide(reply, labels)).toEqual({
      final: { score: 3, why: "x" },
      plain: { score: 5, why: "y" },
    });
    expect(parseSideBySide('{"scores":[{"answer":"A","score":3}]}', labels)).toBeNull();
    expect(
      parseSideBySide('{"scores":[{"answer":"A","score":7},{"answer":"B","score":5}]}', labels),
    ).toBeNull();
  });
});

describe("compare fidelity", () => {
  it("tells the judge a task link opens the full answer, and that length is no merit", () => {
    const { prompt } = sideBySidePrompt("rubric", "request", [{ key: "a", text: "x" }], "s");
    expect(prompt).toContain("one tap on it opens the task's full answer");
    expect(prompt).toContain("Length is no merit");
  });

  it("reads the claims the full answer does not support", () => {
    expect(fidelityPrompt("full", "msg")).toContain("<full_answer>\nfull\n</full_answer>");
    expect(parseFidelity('{"mismatches": ["3 days: the answer says 7"]}')).toEqual([
      "3 days: the answer says 7",
    ]);
    expect(parseFidelity('{"mismatches": []}')).toEqual([]);
    expect(parseFidelity("no json")).toBeNull();
    expect(fidelityPrompt("full", "msg")).toContain("are navigation, not claims");
  });
});

describe("compare prompts", () => {
  it("find every brief fact in the owner's own messages", () => {
    for (const prompt of COMPARE_PROMPTS) {
      const owner = prompt.steps.map((s) => s.text).join("\n");
      expect({ id: prompt.id, ...factsIn(owner, prompt.briefFacts) }).toMatchObject({
        id: prompt.id,
        missing: [],
      });
    }
  });

  it("count the facts a text names", () => {
    const facts = [
      { name: "a", pattern: /a/ },
      { name: "b", pattern: /b/ },
    ];
    expect(factsIn("a", facts)).toEqual({ kept: 1, total: 2, missing: ["b"] });
  });
});

describe("compare report", () => {
  it("reads ISO and SQLite times as UTC", () => {
    expect(atMs("2026-11-30 10:00:00")).toBe(Date.parse("2026-11-30T10:00:00Z"));
    expect(atMs("2026-11-30T10:00:00.000Z")).toBe(Date.parse("2026-11-30T10:00:00Z"));
  });

  it("puts the Concierge's score beside the plain one and shows what the relay dropped", () => {
    const md = compareMarkdown([
      run({}),
      run({
        config: "concierge-low",
        chat: "concierge",
        effort: "low",
        route: "task",
        tasks: [
          {
            chatId: "t",
            title: "t",
            model: "claude-opus-5-5",
            effort: "high",
            endReason: "done",
            brief: "b",
            answer: "full",
          },
        ],
        briefFacts: { kept: 4, total: 6, missing: ["60 paid", "3.6%"] },
        answerFacts: {
          task: { kept: 6, total: 6, missing: [] },
          final: { kept: 2, total: 6, missing: ["plan B"] },
        },
        judged: {
          judgeModel: "j",
          judgePrompt: JUDGE_PROMPT_VERSION,
          plainConfig: "plain",
          plainRun: 1,
          plain: { score: 5, why: "p" },
          final: { score: 2, why: "f" },
          task: { score: 4, why: "t" },
        },
      }),
    ]);
    expect(md).toContain("| concierge-low | 1 | 2.0 | 5.0 | -3.0 | 4.0 | 2.0 | 0 / 1 | 4/6 |");
    expect(md).toContain("claude-opus-5-5 high");
    expect(md).toContain("| 6/6 → 2/6 |");
    expect(md).toContain("concierge-low: brief dropped 60 paid, 3.6%");
    expect(md).toContain("concierge-low: owner never saw plan B");
  });
});

describe("compare judgments", () => {
  const judged = (judgePrompt: string) =>
    run({
      config: "concierge-low",
      chat: "concierge",
      route: "inline",
      judged: {
        judgeModel: "j",
        judgePrompt,
        plainConfig: "plain",
        plainRun: 1,
        plain: { score: 5, why: "p" },
        final: { score: 2, why: "f" },
        task: null,
      },
    });

  it("counts a judgment under older judge instructions as unjudged, and says so", () => {
    const md = compareMarkdown([run({}), judged("old")]);
    expect(md).toContain("Left unjudged, for being judged under older judge instructions");
    expect(md).not.toContain("| 2.0 | 5.0 |");
    expect(compareMarkdown([run({}), judged(JUDGE_PROMPT_VERSION)])).toContain("| 2.0 | 5.0 |");
  });

  it("counts a judgment beside a plain run off Claude as unjudged", () => {
    const md = compareMarkdown([
      run({ notes: ["model: gpt-5 is not Claude"] }),
      judged(JUDGE_PROMPT_VERSION),
    ]);
    expect(md).toContain("Left unjudged");
  });
});

describe("compare relay table", () => {
  it("shows what the owner read and was asked per config, only for runs that counted it", () => {
    const relay = { readChars: 1200, asked: 1, thirdPerson: 2, internal: 0 };
    const md = compareMarkdown([
      run({ relay }),
      run({ run: 2, relay: { ...relay, readChars: 800, thirdPerson: 0 } }),
    ]);
    expect(md).toContain("## What the owner read and was asked");
    expect(md).toContain("| plain | 2 | 1000 | 1.0 | 1.0 | 0.0 |");
    expect(compareMarkdown([run({})])).not.toContain("## What the owner read and was asked");
  });
});

describe("compare models", () => {
  it("leaves out a run on a model that is not Claude, and says so", () => {
    const md = compareMarkdown([
      run({ models: { chat: ["claude-opus-5-5[1m]"], tasks: [] } }),
      run({
        run: 2,
        models: { chat: ["gpt-6.1"], tasks: [] },
        notes: ["model: ran on gpt-6.1, not Claude"],
      }),
    ]);
    expect(md).toContain(
      "Left out, for running on a model that is not Claude: plain r2 mortgage-zh.",
    );
    expect(md).toContain("| plain | 1 |");
    expect(md).toContain("claude-opus-5-5[1m]");
  });

  it("knows a Claude model id", () => {
    expect(isClaudeModel("claude-opus-5-5[1m]")).toBe(true);
    expect(isClaudeModel("claude-sonnet-5-5")).toBe(true);
    expect(isClaudeModel("gpt-6.1-sol")).toBe(false);
  });
});

describe("compare coding prompts", () => {
  it("keeps a hidden file's declared total when the project fails at import", () => {
    expect(hiddenTotal({ total: 1 }, 9)).toBe(9);
    expect(hiddenTotal(null, 9)).toBe(9);
    expect(hiddenTotal({ total: 9 }, 9)).toBe(9);
  });

  it("count a tap run, cancelled tests as failed", () => {
    expect(parseTap("TAP version 13\n# tests 9\n# pass 7\n# fail 1\n# cancelled 1\n")).toEqual({
      pass: 7,
      total: 9,
    });
    expect(parseTap("node: bad option")).toBeNull();
  });

  it("fill in the project's name and folder", () => {
    expect(fillProject("in `{project}` (`{path}`), {project}", { name: "p", path: "/x/p" })).toBe(
      "in `p` (`/x/p`), p",
    );
    expect(fillProject("{project}", null)).toBe("{project}");
  });

  it("runs no tests for a design over a fixture's code", () => {
    const design = COMPARE_PROMPTS.find((p) => p.id === "design-repo-zh");
    expect(design?.project).toEqual({ fixture: "feature-agenda", measure: false });
    expect(design?.steps.filter((s) => s.replyToResult)).toHaveLength(2);
  });

  it("name a fixture for each coding prompt", () => {
    for (const prompt of COMPARE_PROMPTS.filter((p) => p.project)) {
      expect(prompt.steps.some((s) => s.text.includes("{path}"))).toBe(true);
    }
  });
});

describe("compare accuracy and follow-ups", () => {
  it("reads the three lists from the judge's reply, and nothing from a partial one", () => {
    expect(
      parseAccuracy(
        'ok {"missed": ["total: 2,480"], "wrong": [], "absolutes": ["open: may close"]}',
      ),
    ).toEqual({ missed: ["total: 2,480"], wrong: [], absolutes: ["open: may close"] });
    expect(parseAccuracy('{"missed": [], "wrong": []}')).toBeNull();
    expect(parseAccuracy("no json")).toBeNull();
    const prompt = accuracyPrompt("The output.", "OWNER: hi");
    expect(prompt).toContain("<task_output>\nThe output.\n</task_output>");
    expect(prompt).toContain("<chat>\nOWNER: hi\n</chat>");
  });

  it("finds the absolute paths an answer links, decoded, and no web or API link", () => {
    expect(
      linkedFiles(
        "See [the doc](/home/rome/projects/default/inventory.md), [b](</tmp/a b.csv>), [x](https://x.io/a.md), [img](/api/assets/ab.png) and [c](/tmp/%E8%AE%BE%E5%A4%87.md).",
      ),
    ).toEqual(["/home/rome/projects/default/inventory.md", "/tmp/a b.csv", "/tmp/设备.md"]);
  });

  it("gives the judge every answer of a task, numbered when there are several, and its documents", () => {
    const output = taskOutput([
      {
        chatId: "t1",
        title: "Trip",
        model: null,
        effort: null,
        endReason: "done",
        brief: "",
        answer: "Second.",
        answers: ["First.", "Second."],
        docs: [{ path: "/tmp/plan.md", chars: 5, text: "Plan." }],
      },
    ]);
    expect(output).toBe(
      "## Task: Trip\n\n[Answer 1]\nFirst.\n\n[Answer 2]\nSecond.\n\n[Linked document /tmp/plan.md]\nPlan.",
    );
  });

  it("counts follow-ups as wanted, and the accuracy findings, per config", () => {
    const md = accuracyMarkdown([
      run({
        config: "v2",
        chat: "concierge",
        tasks: [
          {
            chatId: "t1",
            title: "Trip",
            model: null,
            effort: null,
            endReason: "done",
            brief: "",
            answer: "abc",
          },
        ],
        accuracy: { version: "x", missed: ["a"], wrong: [], absolutes: ["b", "c"] },
        followUps: [
          { step: 1, kind: "a", want: "self", went: "self", reads: 0, chatReads: 0 },
          { step: 2, kind: "c", want: "task", went: "self", reads: 1, chatReads: 1 },
        ],
        resultLatencyMs: [4000, 6000],
        copy: { blocks: 3, exact: 2, drifted: [0.9], logged: 1 },
        context: [
          { trigger: "guardian", tokens: 20_000 },
          { trigger: "system", tokens: 30_000 },
          { trigger: "system", tokens: 42_000 },
        ],
      }),
    ]);
    expect(md).toContain(
      "| v2 | 1/1 | 1 | 0 | 2 | 1 | 3 / 3 | 0 task(s) | 1/2 | 5.0 / 6.0 | 2/3 / 1 / 1 | 42000 | 11000 | 0 |",
    );
    expect(md).toContain("| v2 | mortgage-zh | 1 | 3 | c | task | **self** | 1 | yes |");
    expect(md).toContain("| v2 | mortgage-zh | 1 | 20.0 → 30.0r → 42.0r | 0 |");
  });

  it("finds compactions and the context rise per result turn", () => {
    const points = [
      { trigger: "guardian" as const, tokens: 50_000 },
      { trigger: "system" as const, tokens: 80_000 },
      { trigger: "system" as const, tokens: 20_000 },
      { trigger: "system" as const, tokens: null },
      { trigger: "system" as const, tokens: 30_000 },
    ];
    expect(compactions(points)).toBe(1);
    expect(growthPerResult(points)).toBe(10_000);
  });

  it("gives each follow-up prompt a step for every follow-up it names", () => {
    for (const prompt of COMPARE_PROMPTS.filter((p) => p.followUps)) {
      for (const f of prompt.followUps ?? []) expect(prompt.steps[f.step]).toBeDefined();
    }
    const kinds = COMPARE_PROMPTS.flatMap((p) => p.followUps ?? []).map((f) => f.kind);
    expect(new Set(kinds)).toEqual(new Set(["a", "b", "c"]));
  });
});
