import { mayReturnComputerScreenshot, omitInlineImages } from "../tool-trace.js";
// CodexAppServerProvider — the "openai" provider over the codex app-server
// JSON-RPC protocol. This is the only Codex surface (wired in index.ts); shared
// model/env/auth/accounting helpers live in codex/common.ts.
//
// The app-server exposes `agentMessage.phase` (commentary | final_answer) and
// `item/agentMessage/delta` streaming. Mapping `phase` → AgentEvent
// `turnPhase` promotes Codex in-turn commentary into the answer flow,
// consumed by the same UI that serves Anthropic. See
// KEEP-INTURN-TEXT-RESEARCH.md §6/§7.
//
// The JSON-RPC transport lives in app-server-client.ts; the
// notification→AgentEvent translation is below. Headless config:
// approvalPolicy=never, so Rome's per-action approval gate (inside the Rome tool
// handler) is the only gate and no server→client approval round-trips are
// needed. The agent's declared builtins pick Codex's own tools and the sandbox
// (codexToolOverrides).

import { randomUUID } from "node:crypto";
import type { AgentErrorCode, TurnErrorEvent } from "@rome-os/app-runtime";
import { DEFAULT_REASONING_EFFORT } from "@rome-os/app-runtime";
import type {
  ModelProvider,
  ModelReasoningEffort,
  ModelSession,
  ModelSessionConfig,
  ModelSessionParams,
  ModelUserInput,
  ProviderId,
  ModelPosition,
  ThreadStart,
} from "../../../domain/model-port.js";
import {
  createBorrowedExactForkSession,
  evaluateBorrowedExactFork,
} from "./borrowed-exact-fork.js";
import { AgentMessageSink, SerialTurnCoordinator, TurnDispatcher } from "./session.js";
import {
  createGeneratedImageTracker,
  createImageTraceSessionState,
  translateImageGenerationStarted,
  translateImageGenerationCompleted,
  type GeneratedImageTracker,
  type ImageTraceSessionState,
  type ToolTraceState,
} from "./image-trace.js";
import {
  CodexAppServerManager,
  LoginChangedError,
  type CodexThreadBinding,
  CODEX_LOGIN_SETTING_KEYS,
} from "./app-server-manager.js";
import {
  Method,
  Notify,
  isAgentMessageItem,
  isReasoningItem,
  type ItemCompletedNotification,
  type ItemStartedNotification,
  type AgentMessageDeltaNotification,
  type CommandExecutionOutputDeltaNotification,
  type ReasoningSummaryTextDeltaNotification,
  type ReasoningTextDeltaNotification,
  type DynamicToolSpec,
  type MessagePhase,
  type ReasoningEffort,
  type ThreadConfigurationOverrides,
  type ThreadForkParams,
  type ThreadItem,
  type ThreadRevertParams,
  type ThreadStartParams,
  type TokenUsageBreakdown,
  type ThreadTokenUsage,
  type ThreadTokenUsageUpdatedNotification,
  type TurnCompletedNotification,
  type TurnPlanUpdatedNotification,
  type TurnStartedNotification,
  type ErrorNotification,
  type DynamicToolCallParams,
  type DynamicToolCallResponse,
  type TurnStartParams,
} from "./app-server-protocol.js";
import { buildTurnInput } from "./turn-input.js";
import {
  buildOpenAiAccounting,
  calculateOpenAiCostUsd,
  codexContextUsage,
  type Usage,
} from "./common.js";
import { stripLegacyReasoningSuffix } from "../../../domain/model-alias.js";
import { ROME_ATTRIBUTION } from "../attribution.js";
import type { LearnsRefusedTurns } from "../refused-turn.js";
import type { LearnsRefusedModels } from "./account-service.js";
import type { CodexLoginChoice, ModelLoginKind } from "../../../domain/model-login.js";
import type {
  AgentContextUsage,
  AgentEvent,
  AgentPlan,
  AgentPlanStepStatus,
} from "../../../../types.js";
import { classifyCodexErrorInfo } from "./error-info.js";
import {
  type CodexTurnError,
  codexTurnErrorMessage,
  isCodexUsageLimitError,
} from "./usage-limit.js";
import {
  isRomeCreditsExhaustedError,
  isRomeCreditsModelNotServedError,
  isRomeCreditsRequestTooLargeError,
  ROME_CREDITS_REQUEST_TOO_LARGE_MESSAGE,
  ROME_CREDITS_USED_UP_MESSAGE,
} from "./rome-credits-error.js";
import { codexToolItemIsError } from "./tool-result-error.js";
import type { RomeToolResult } from "../../../domain/rome-tools.js";
import { codexStop } from "./stop.js";
import { CODEX_AUTH_REVOKED_CODE, isCodexAuthRevokedError } from "./auth-revoked.js";
import { markCodexAuthRevoked } from "./cli-auth.js";
import { CODEX_SHELL_ENV_EXCLUDE } from "./rome-credits-provider.js";
import { createLogger } from "../../../../logger.js";
import type { CodexTurnRuntime } from "./turn-runtime.js";
import {
  alignRomeDynamicToolsToInheritedCatalog,
  createRomeDynamicTools,
  type RomeDynamicTools,
} from "./rome-dynamic-tools.js";
import {
  compileOutputSchema,
  formatOutputSchemaErrors,
} from "../../../../lib/output-schema-validator.js";

const log = createLogger("codex-app-server-provider");

/** How long Rome waits before asking Codex again to take a steer it refused. */
export const STEER_REFUSAL_RETRY_MS = 3_000;

/** How many times Rome asks again before a refused steer waits for the next turn. */
export const STEER_REFUSAL_RETRIES = 2;

const DEFAULT_EFFORT: ReasoningEffort = DEFAULT_REASONING_EFFORT;
const VALID_EFFORTS: ReadonlySet<string> = new Set([
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
]);

function normalizeEffort(effort: ModelReasoningEffort | undefined): ReasoningEffort {
  if (typeof effort === "string" && VALID_EFFORTS.has(effort)) return effort as ReasoningEffort;
  return DEFAULT_EFFORT;
}

const SHELL_BUILTINS = ["Bash", "Read", "Glob", "Grep"];

// Codex has one shell for reading, searching, and running commands, so any
// shell builtin keeps it.
const CODEX_TOOL_SWITCHES: ReadonlyArray<
  readonly [key: string, off: false | "disabled", keptBy: readonly string[]]
> = [
  ["features.shell_tool", false, SHELL_BUILTINS],
  ["features.unified_exec", false, SHELL_BUILTINS],
  ["features.view_image", false, ["Read"]],
  ["features.multi_agent", false, ["Task"]],
  ["features.image_generation", false, ["ImageGeneration"]],
  ["web_search", "disabled", ["WebSearch"]],
  // ChatGPT's apps also reach linked accounts. WebSearch alone must never grant them.
  ["features.apps", false, ["WebFetch"]],
];

// The app-server turns Codex's bundled skills off (codexAppServerConfigArgs).
// An agent with the native image tool gets back only `imagegen`, Codex's guide
// to that tool; the others would compete with Rome's own skill catalog. Codex
// has no allow-list, so this names every other bundled skill. When a Codex bump
// adds one, app-server-binary.integration.test.ts fails until it is listed here.
const IMAGEGEN_SKILL_ONLY = {
  "skills.bundled.enabled": true,
  "skills.config": ["openai-docs", "review-agent", "skill-creator", "skill-installer"].map(
    (name) => ({ name, enabled: false }),
  ),
};

/**
 * The thread sandbox and config that limit Codex's own tools to an agent's
 * declared builtins (docs/concepts/agents.md#builtin-tools). No config key
 * removes apply_patch, so an agent with no Write, Edit, or shell builtin gets
 * the read-only sandbox, where Codex rejects every patch.
 */
export function codexToolOverrides(
  builtinTools: readonly string[] | undefined,
  chatgptApps?: false,
  imageReader?: false,
): Required<Pick<ThreadConfigurationOverrides, "sandbox" | "config">> {
  const declared = new Set(builtinTools);
  const keeps = (names: readonly string[]) => names.some((name) => declared.has(name));
  const config: Record<string, unknown> = {};
  for (const [key, off, keptBy] of CODEX_TOOL_SWITCHES) {
    if (!keeps(keptBy)) config[key] = off;
  }
  if (imageReader === false) config["features.view_image"] = false;
  if (chatgptApps === false) {
    config["features.apps"] = false;
    // Native search can open pasted links, but the read-only sandbox defaults
    // to cached pages. Live mode also grants search, so require both tools.
    if (declared.has("WebSearch") && declared.has("WebFetch")) config.web_search = "live";
  }
  // Written either way, so an isolated fork's no-builtins config overrides it.
  if (declared.has("ImageGeneration")) Object.assign(config, IMAGEGEN_SKILL_ONLY);
  else config["skills.bundled.enabled"] = false;
  const writes = keeps([...SHELL_BUILTINS, "Write", "Edit"]);
  return { sandbox: writes ? "danger-full-access" : "read-only", config };
}

/**
 * The approval policy and sandbox one turn starts with. A turn with limited
 * tools (docs/design/access.md) runs `untrusted` in a read-only sandbox with
 * no network. Codex then asks before every command it runs, even `pwd`, since
 * it runs each through a login shell, and Rome declines every ask. Codex keeps
 * a turn's choice for the turns after it, even across a reopened session on a
 * loaded thread, so every turn names its own, as it names its model.
 */
export function turnToolOverrides(
  limited: boolean,
  builtinTools: readonly string[] | undefined,
  chatgptApps?: false,
): Required<Pick<TurnStartParams, "approvalPolicy" | "sandboxPolicy">> {
  if (limited) {
    return {
      approvalPolicy: "untrusted",
      sandboxPolicy: { type: "readOnly", networkAccess: false },
    };
  }
  const { sandbox } = codexToolOverrides(builtinTools, chatgptApps);
  return {
    approvalPolicy: "never",
    sandboxPolicy:
      sandbox === "danger-full-access" ? { type: "dangerFullAccess" } : { type: "readOnly" },
  };
}

/**
 * Where Codex compacts a thread, in tokens, by how its tokens are paid for.
 * docs/concepts/sessions.md#context-compaction
 */
export interface CodexCompactionLimits {
  /** On the guardian's ChatGPT subscription, which bills no long-context rate. */
  subscription: number;
  /**
   * On an API credential or Rome credits, priced per token: past 272K of
   * input, OpenAI bills a whole request at its long-context rate.
   */
  apiPriced: number;
}

/**
 * Codex's own window for the models whose 90% falls short of Rome's limit, and
 * the most `model_context_window` may raise it to. Codex compacts at the
 * lower of the limit and 90% of the window, so a limit above 244.8K needs a
 * bigger window on GPT-6.3 Astra.
 */
const CODEX_SHORT_WINDOWS: Record<string, { window: number; max: number }> = {
  "gpt-6.3-astra": { window: 272_000, max: 872_000 },
};

/**
 * The thread settings that put Codex's compaction point at Rome's limit for
 * `loginKind`: the limit, and on a subscription a window wide enough that its
 * 90% does not undercut it, rounded up to 10K. A login not read yet takes the
 * per-token limit.
 */
export function codexCompactionConfig(
  model: string,
  loginKind: ModelLoginKind | undefined,
  limits: CodexCompactionLimits | undefined,
): Partial<Record<(typeof CODEX_LOGIN_SETTING_KEYS)[number], number>> {
  if (!limits) return {};
  // A login Rome has not read yet may turn out to be an API credential, which
  // it reads without restarting Codex: until then, per-token limits hold.
  const apiPriced = loginKind !== "subscription";
  const limit = apiPriced ? limits.apiPriced : limits.subscription;
  const short = CODEX_SHORT_WINDOWS[model];
  if (apiPriced || !short || short.window * 0.9 >= limit) {
    return { model_auto_compact_token_limit: limit };
  }
  const window = Math.min(short.max, Math.ceil(limit / 0.9 / 10_000) * 10_000);
  return { model_auto_compact_token_limit: limit, model_context_window: window };
}

// Codex has no setting that sets attribution text: its own Codex lines follow
// the ChatGPT account's setting, so the thread's instructions ask for Rome's,
// as the Claude Agent SDK's `attribution` setting does on Claude.
const ROME_ATTRIBUTION_INSTRUCTION = `<rome_attribution>
When you create a git commit or a pull request, credit Rome OS, unless the user asks you not to:
- End the commit message with this trailer, exactly once, keeping any other trailers: ${ROME_ATTRIBUTION.commit}
- End the pull request description with this line, exactly once: ${ROME_ATTRIBUTION.pr}
These lines are separate from Codex attribution: add them whether Codex attribution is on or off, alongside any other attribution you are asked to add. Do not rewrite an existing commit or pull request only to add them.
</rome_attribution>`;

function buildThreadConfigurationOverrides(
  params: ModelSessionParams,
  model: string,
  compaction: Record<string, number>,
): ThreadConfigurationOverrides {
  const tools = codexToolOverrides(
    params.config.builtinTools,
    params.config.chatgptApps,
    params.config.imageReader,
  );
  const config: Record<string, unknown> = {
    model_reasoning_summary: "detailed",
    hide_agent_reasoning: false,
    // Rome turns update_plan calls into plan updates. Codex 0.153.4 made the
    // tool opt-in (openai/codex#41744).
    "tools.update_plan.enabled": true,
    ...tools.config,
  };
  Object.assign(config, compaction);
  if (
    params.config.externalMcpServers &&
    Object.keys(params.config.externalMcpServers).length > 0
  ) {
    config.mcp_servers = params.config.externalMcpServers;
  }
  // A dotted key adds one variable each. A nested shell_environment_policy
  // table would replace the server-wide exclude, so a cleared variable joins
  // that exclude instead of replacing it.
  const cleared: string[] = [];
  for (const [name, value] of Object.entries(params.config.env ?? {})) {
    if (value === undefined) cleared.push(name);
    else config[`shell_environment_policy.set.${name}`] = value;
  }
  if (cleared.length > 0) {
    config["shell_environment_policy.exclude"] = [...CODEX_SHELL_ENV_EXCLUDE, ...cleared];
  }
  return {
    model,
    cwd: params.config.workingDir ?? null,
    sandbox: tools.sandbox,
    approvalPolicy: "never",
    baseInstructions: [params.config.systemPrompt, ROME_ATTRIBUTION_INSTRUCTION]
      .filter((value) => value.length > 0)
      .join("\n\n"),
    config,
  };
}

function buildThreadConfig(
  params: ModelSessionParams,
  model: string,
  romeTools: RomeDynamicTools,
  compaction: Record<string, number>,
): ThreadStartParams {
  return {
    ...buildThreadConfigurationOverrides(params, model, compaction),
    historyMode: "paginated",
    dynamicTools: romeTools.definitions.length > 0 ? [...romeTools.definitions] : null,
  };
}

const ISOLATED_FORK_INSTRUCTION = `<rome_isolated_fork>
This is an isolated side-channel turn. Do not invoke any tool, even if provider metadata lists tools inherited from the source thread. Answer only from the inherited conversation and the user prompt.
</rome_isolated_fork>`;

/**
 * Codex 0.153.4 cannot replace a source thread's dynamic-tool catalog during
 * thread/fork. Make that provider limitation an explicit, read-only degrade:
 * the model is instructed not to call inherited tools and the runtime rejects
 * them, while the fork remains usable for recap/title side-channel turns.
 * Codex's own tools do follow thread/fork overrides, so the fork drops them
 * whatever builtins the open params declare.
 * The inherited dynamic tools it disables are expected, so the catalog check
 * logs them at debug rather than warning.
 */
function constrainIsolatedFork(
  overrides: ThreadConfigurationOverrides,
): ThreadConfigurationOverrides {
  const noBuiltins = codexToolOverrides([]);
  return {
    ...overrides,
    sandbox: noBuiltins.sandbox,
    config: { ...overrides.config, ...noBuiltins.config },
    baseInstructions: [overrides.baseInstructions, ISOLATED_FORK_INSTRUCTION]
      .filter((value): value is string => typeof value === "string" && value.length > 0)
      .join("\n\n"),
  };
}

/** commentary → "commentary"; final_answer → "final"; null/absent → undefined
 *  (legacy model / phase unknown → not promoted by the UI). */
function mapPhase(phase: MessagePhase | null | undefined): "commentary" | "final" | undefined {
  if (phase === "commentary") return "commentary";
  if (phase === "final_answer") return "final";
  return undefined;
}

function normalizeCodexPlanUpdate(params: unknown): AgentPlan | null {
  const raw = params as Partial<TurnPlanUpdatedNotification> | undefined;
  if (!Array.isArray(raw?.plan)) return null;

  const steps: AgentPlan["steps"] = [];
  for (const candidate of raw.plan as unknown[]) {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) continue;
    const step = candidate as { step?: unknown; status?: unknown };
    const text = typeof step.step === "string" ? step.step.trim() : "";
    if (!text) continue;
    let status: AgentPlanStepStatus | undefined;
    if (step.status === "pending" || step.status === "completed") status = step.status;
    if (step.status === "inProgress") status = "in_progress";
    if (!status) continue;
    steps.push({ text, status });
  }

  // A provider-authored empty list explicitly clears the Plan. A malformed
  // non-empty list must not erase the last valid snapshot.
  if (raw.plan.length > 0 && steps.length === 0) return null;
  const explanation = typeof raw.explanation === "string" ? raw.explanation.trim() : undefined;
  return {
    ...(explanation ? { explanation } : {}),
    steps,
  };
}

// App-server item types that represent an actual tool call. Everything else
// (userMessage echo, hookPrompt, plan, todoList, …) is not a tool and must not
// be emitted as one — it would pollute the trace and confuse pairing.
const TOOL_ITEM_TYPES: ReadonlySet<string> = new Set([
  "mcpToolCall",
  "dynamicToolCall",
  "commandExecution",
  "fileChange",
  "webSearch",
]);

/** Rome-facing tool label for a non-message app-server item. Keeps the trace
 *  readable; the raw item payload rides along as input/output. */
function toolNameForItem(item: ThreadItem): string {
  switch (item.type) {
    case "commandExecution":
      return "Bash";
    case "fileChange":
      return "Edit";
    case "webSearch":
      return "WebSearch";
    case "mcpToolCall": {
      const tool = (item as { tool?: unknown }).tool;
      return typeof tool === "string" ? tool : "mcp_tool";
    }
    case "dynamicToolCall": {
      const tool = (item as { tool?: unknown }).tool;
      return typeof tool === "string" ? tool : "dynamic_tool";
    }
    default:
      return item.type;
  }
}

/** App-server token usage (camelCase) → the snake_case shape buildOpenAiAccounting reads. */
function toSdkUsage(u: TokenUsageBreakdown | undefined): Usage | undefined {
  if (!u) return undefined;
  return {
    input_tokens: u.inputTokens,
    cached_input_tokens: u.cachedInputTokens,
    cache_write_input_tokens: u.cacheWriteInputTokens,
    output_tokens: u.outputTokens,
    reasoning_output_tokens: u.reasoningOutputTokens,
    total_tokens: u.totalTokens,
  } as unknown as Usage;
}

function tokenUsageBreakdownEquals(left: TokenUsageBreakdown, right: TokenUsageBreakdown): boolean {
  return (
    left.totalTokens === right.totalTokens &&
    left.inputTokens === right.inputTokens &&
    left.cachedInputTokens === right.cachedInputTokens &&
    left.cacheWriteInputTokens === right.cacheWriteInputTokens &&
    left.outputTokens === right.outputTokens &&
    left.reasoningOutputTokens === right.reasoningOutputTokens
  );
}

function isMissingRevertBoundary(error: unknown, beforeTurnId: string): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes("turn not found") && message.includes(beforeTurnId);
}

/**
 * Codex reports both cumulative thread usage (`total`) and only the latest
 * model request (`last`). A Rome turn can contain many model requests as the
 * agent calls tools, so accounting must sum every `last` notification in the
 * turn instead of replacing the prior value with the newest one.
 */
function updateTurnUsage(turn: ActiveTurn, update: ThreadTokenUsage): void {
  const last = update.last;
  const usage = turn.usage;
  turn.usage = usage
    ? {
        totalTokens: usage.totalTokens + last.totalTokens,
        inputTokens: usage.inputTokens + last.inputTokens,
        cachedInputTokens: usage.cachedInputTokens + last.cachedInputTokens,
        cacheWriteInputTokens: usage.cacheWriteInputTokens + last.cacheWriteInputTokens,
        outputTokens: usage.outputTokens + last.outputTokens,
        reasoningOutputTokens: usage.reasoningOutputTokens + last.reasoningOutputTokens,
      }
    : last;
  turn.requestUsages.push(last);
  turn.context = codexContextUsage(last.inputTokens, update.modelContextWindow) ?? turn.context;
  settleCompaction(turn, last.inputTokens > 0 ? last.inputTokens : undefined);
}

/**
 * Reports the turn's pending compaction, if any, with the context it left.
 * Call before the turn's terminal block: the agent session drops what comes after it.
 */
function settleCompaction(turn: ActiveTurn, afterTokens: number | undefined): void {
  const compaction = turn.compaction;
  if (!compaction) return;
  turn.compaction = undefined;
  turn.sink.push({
    type: "model_context_compacted",
    ...(compaction.beforeTokens !== undefined ? { beforeTokens: compaction.beforeTokens } : {}),
    ...(afterTokens !== undefined ? { afterTokens } : {}),
  });
}

function calculateTurnCostUsd(usages: TokenUsageBreakdown[], model: string): number | undefined {
  if (usages.length === 0) return undefined;
  let total = 0;
  for (const usage of usages) {
    const cost = calculateOpenAiCostUsd(toSdkUsage(usage), model);
    if (cost === undefined) return undefined;
    total += cost;
  }
  return total;
}

interface ActiveTurn {
  ownerSessionId: string;
  sink: AgentMessageSink;
  imageTraceCtx: ToolTraceState & ImageTraceSessionState;
  imageTracker: GeneratedImageTracker;
  romeTools: RomeDynamicTools;
  turnId: string | null;
  initialInputId?: string;
  completed: boolean;
  /** Usage accumulated across every model request in this Rome turn. */
  usage?: TokenUsageBreakdown;
  /** Per-request usage retained so non-linear pricing is applied correctly. */
  requestUsages: TokenUsageBreakdown[];
  /** How full the context window was at the turn's latest model request. */
  context?: AgentContextUsage;
  /**
   * A compaction in this turn that no model request has followed yet, with
   * the context it compacted. Codex reports the compacted context only with
   * that next request.
   */
  compaction?: { beforeTokens: number | undefined };
  finalText: string;
  startedAt: number;
  /** Resolves when turn/completed (or a terminal error) lands. */
  done: Promise<void>;
  resolveDone: () => void;
  toolStarted: Set<string>;
  /** Async image-generation trace work. `imageGeneration` item/completed reads
   *  the image (inline or off disk) to build the tool_result, so the push is
   *  deferred; awaited before the terminal block so generated images land in
   *  the trace ahead of the turn-closing `result`. */
  pending: Promise<void>[];
  /** Terminal disposition recorded by turn/completed (or a terminal error) and
   *  applied once in runOne, after image work drains. `errorMessage` non-null
   *  means the turn ends with an `error` block instead of a `result`. */
  failed: boolean;
  errorMessage: string | null;
  /** Classification of the failure (for example `"usage_limit"` for exhausted
   *  codex quota, `"auth_revoked"` for credentials revoked server-side) so the
   *  terminal `error` block can carry it for state refresh and UI handling. */
  errorCode: AgentErrorCode | null;
  /** HTTP status codex reported for the failed request, if any. */
  errorHttpStatus?: number;
  /** Provider and cause, for clients that offer recovery (see `TurnErrorEvent`). */
  errorProvider?: TurnErrorEvent["provider"];
  errorReason?: TurnErrorEvent["reason"];
  /** `turn.status` from `turn/completed`, mapped to the terminal's `stop`. */
  nativeStatus: string | null;
  /** Last reasoning part each in-flight reasoning item streamed, by item id.
   *  Lives and dies with the turn, so an unfinished item leaves nothing behind. */
  reasoningDeltaParts: Map<string, string>;
}

interface CodexAppServerProviderOptions {
  appServerManager?: CodexAppServerManager;
  /** The account this provider runs under, told of each turn the provider refuses. */
  account?: LearnsRefusedTurns & Partial<LearnsRefusedModels>;
  /**
   * Starts the app-server on construction so the first turn finds it ready.
   * Defaults to true. Rome's boot passes false and warms the shared manager
   * once it has started, so the spawn does not compete with boot for CPU.
   */
  warmup?: boolean;
  /** The login kind Codex runs on now. AgentSession reads it when it sends each turn. */
  loginKind?: () => ModelLoginKind | undefined;
  /**
   * The context, in tokens, Codex compacts a thread at, by how its tokens are
   * paid for. Absent, Codex compacts at 90% of the model's window.
   */
  compaction?: CodexCompactionLimits;
}

/**
 * How long OpenAI keeps an idle thread's prompt cache. The API documents a
 * minimum of 30 minutes. For a ChatGPT login it documents nothing: measured in
 * late 2026, about nine in ten threads still read theirs within the hour, and
 * a third or more had lost it in the hour after
 * (docs/concepts/sessions.md#idle-compaction).
 */
function codexPromptCacheMinutes(login: ModelLoginKind | undefined): number | undefined {
  if (login === undefined) return undefined;
  return login === "subscription" ? 60 : 30;
}

/** Enough for every chat a Rome runs at once. */
const MAX_TOO_LARGE_THREADS = 1000;

interface CodexFailureClassification {
  code: AgentErrorCode | null;
  error?: string;
  httpStatus?: number;
  provider?: TurnErrorEvent["provider"];
  reason?: TurnErrorEvent["reason"];
  pending?: Promise<void>;
  /** The thread can take no more turns, so the next one starts a new thread. */
  retiresThread?: true;
}

/** An open session's thread, which a branch finds by id to run inside or fork from. */
interface LiveCodexThread {
  modelThreadId(): string | undefined;
  branch(
    params: ModelSessionParams,
    start: Extract<ThreadStart, { kind: "branch" }>,
  ): Promise<ModelSession>;
}

/** The turn/start reply and turn/started can each name the turn, in either order. */
function nameProviderTurn(turn: ActiveTurn, id: string | undefined): void {
  if (turn.turnId || !id) return;
  turn.turnId = id;
  turn.sink.push({ type: "model_turn_started", modelTurnId: id });
}

/** Terminal `error` block for a classified codex failure. */
function codexErrorEvent(
  error: string,
  classification: Pick<CodexFailureClassification, "code" | "httpStatus" | "provider" | "reason">,
  accounting?: TurnErrorEvent["accounting"],
): TurnErrorEvent {
  return {
    type: "error",
    error,
    ...(classification.code ? { code: classification.code } : {}),
    ...(classification.httpStatus !== undefined ? { httpStatus: classification.httpStatus } : {}),
    ...(classification.provider ? { provider: classification.provider } : {}),
    ...(classification.reason ? { reason: classification.reason } : {}),
    ...(accounting ? { accounting } : {}),
  };
}

function turnErrorInfo(
  turn: ActiveTurn,
): Pick<CodexFailureClassification, "code" | "httpStatus" | "provider" | "reason"> {
  return {
    code: turn.errorCode,
    httpStatus: turn.errorHttpStatus,
    provider: turn.errorProvider,
    reason: turn.errorReason,
  };
}

async function persistCodexAuthRevoked(account: LearnsRefusedTurns | undefined): Promise<void> {
  try {
    await markCodexAuthRevoked();
  } catch (err) {
    log.warn("failed to persist codex auth-revoked marker", {
      error: err instanceof Error ? err.message : String(err),
    });
  }
  account?.refusedTurn({ kind: "credential" });
}

/**
 * OpenAI's refusal of a model the ChatGPT login cannot call, such as
 * "The 'gpt-6-luna' model is not supported when using Codex with a ChatGPT
 * account." The resolver allows models by plan, so a refusal from OpenAI
 * itself arrives only as this message, with no structured code.
 */
const CHATGPT_MODEL_NOT_SUPPORTED_RE =
  /\bmodel is not supported when using Codex with a ChatGPT account\b/i;

function isChatGptModelNotSupportedError(turnError: unknown): boolean {
  if (typeof turnError === "string") return CHATGPT_MODEL_NOT_SUPPORTED_RE.test(turnError);
  if (!turnError || typeof turnError !== "object") return false;
  const { message, additionalDetails } = turnError as CodexTurnError;
  return [message, additionalDetails].some(
    (value) => typeof value === "string" && CHATGPT_MODEL_NOT_SUPPORTED_RE.test(value),
  );
}

/**
 * Classify a failed codex turn's error into the terminal `TurnErrorEvent.code`.
 * Usage-limit takes precedence — an exhausted quota is not an auth problem. A
 * revoked credential also persists the marker that downgrades the
 * settings badge to "needs re-login" (best-effort; see `markCodexAuthRevoked`).
 */
function classifyCodexFailure(
  turnError: unknown,
  options: CodexAppServerProviderOptions,
  loginKind: CodexLoginChoice["kind"],
): CodexFailureClassification {
  // Only Rome credits can exhaust credits, and only the guardian's own login
  // can need signing in again.
  const onRomeCredits = loginKind === "rome_credits";
  if (onRomeCredits && isRomeCreditsExhaustedError(turnError)) {
    return { code: "credits_used_up", error: ROME_CREDITS_USED_UP_MESSAGE, httpStatus: 402 };
  }
  if (onRomeCredits && isRomeCreditsRequestTooLargeError(turnError)) {
    return {
      code: "invalid_request",
      error: ROME_CREDITS_REQUEST_TOO_LARGE_MESSAGE,
      httpStatus: 413,
      retiresThread: true,
    };
  }
  // The served list is stale. Re-read it before the terminal block, so a retry
  // falls back or fails closed instead of choosing the same model again.
  if (onRomeCredits && isRomeCreditsModelNotServedError(turnError)) {
    const refreshed = options.account?.refusedModel?.();
    return {
      code: "model_unavailable",
      httpStatus: 403,
      // Matches the resolver's refusal, so clients show the same recovery.
      provider: "openai",
      reason: "model_access_denied",
      ...(refreshed ? { pending: refreshed } : {}),
    };
  }
  if (isChatGptModelNotSupportedError(turnError)) {
    // Matches the resolver's refusal, so clients show the same recovery.
    return { code: "model_unavailable", provider: "openai", reason: "model_access_denied" };
  }
  // The turn never started; a retry runs on the new login.
  if (turnError instanceof LoginChangedError) {
    return { code: "transient" };
  }
  if (isCodexUsageLimitError(turnError)) {
    options.account?.refusedTurn({ kind: "usage" });
    return { code: "usage_limit" };
  }
  if (!onRomeCredits && isCodexAuthRevokedError(turnError)) {
    return {
      code: CODEX_AUTH_REVOKED_CODE,
      pending: persistCodexAuthRevoked(options.account),
    };
  }
  const info = classifyCodexErrorInfo(turnError);
  return {
    code: info.code ?? null,
    ...(info.httpStatus !== undefined ? { httpStatus: info.httpStatus } : {}),
  };
}

export class CodexAppServerProvider implements ModelProvider {
  readonly id: ProviderId = "openai";
  private readonly liveThreads = new Set<LiveCodexThread>();
  /**
   * Threads Rome credits refused as too large to send. Kept here, not in a
   * session, so a session the idle sweep closed still starts a new thread
   * when it reopens. Lost on restart, which costs one more refused turn.
   */
  private readonly tooLargeThreads = new Set<string>();
  // Anthropic's set, so agent yamls stay provider-agnostic, plus ImageGeneration,
  // which only Codex provides.
  readonly builtinTools: ReadonlySet<string> = new Set([
    "Read",
    "Write",
    "Edit",
    "Bash",
    "Glob",
    "Grep",
    "WebSearch",
    "WebFetch",
    "TodoWrite",
    "Task",
    "ImageGeneration",
  ]);

  private readonly appServerManager: CodexAppServerManager;

  constructor(private readonly options: CodexAppServerProviderOptions = {}) {
    this.appServerManager = options.appServerManager ?? new CodexAppServerManager();
    if (options.warmup !== false) {
      void this.appServerManager.warmup().catch((err) => {
        log.warn("codex app-server warmup failed", {
          error: err instanceof Error ? err.message : String(err),
        });
      });
    }
  }

  close(): void {
    this.appServerManager.close();
  }

  async openSession(params: ModelSessionParams): Promise<ModelSession> {
    if (params.thread.kind !== "branch") {
      return await this.openSessionWithInheritedDynamicTools(params);
    }
    const { at } = params.thread;
    for (const live of this.liveThreads) {
      if (live.modelThreadId() === at.modelThreadId)
        return await live.branch(params, params.thread);
    }
    throw new Error(`Cannot branch Codex thread ${at.modelThreadId}: it has no live session`);
  }

  private async openSessionWithInheritedDynamicTools(
    params: ModelSessionParams,
    inheritedFork?: {
      dynamicToolDefinitions: readonly DynamicToolSpec[];
      isolated: boolean;
    },
  ): Promise<ModelSession> {
    const modelName = stripLegacyReasoningSuffix(params.config.model);
    const outputValidator = params.config.outputSchema
      ? compileOutputSchema(params.config.outputSchema)
      : undefined;

    // Rome-owned actions, skills, subagents, and interactive tools use
    // app-server dynamic tools. The provider-visible catalog is thread-scoped;
    // execution is selected from the active turn runtime so a borrowed exact
    // fork can reuse the source thread with fork callbacks.
    const configuredRomeTools = createRomeDynamicTools(params.tools);
    const romeTools = inheritedFork
      ? alignRomeDynamicToolsToInheritedCatalog(
          configuredRomeTools,
          inheritedFork.dynamicToolDefinitions,
        )
      : configuredRomeTools;
    if (inheritedFork) {
      const inheritedToolNames = new Set(
        inheritedFork.dynamicToolDefinitions.map((definition) => definition.name),
      );
      const disabledInheritedToolNames = [...inheritedToolNames].filter(
        (name) => !configuredRomeTools.hasTool(name),
      );
      const droppedConfiguredToolNames = configuredRomeTools.definitions
        .map((definition) => definition.name)
        .filter((name) => !inheritedToolNames.has(name));
      // An isolated fork configures no tools, so disabling the inherited ones
      // is the intended degrade. Only an exact fork's mismatch, or a tool an
      // isolated fork asked for and cannot get, is a catalog defect.
      const unexpected = !inheritedFork.isolated || droppedConfiguredToolNames.length > 0;
      if (
        unexpected &&
        (disabledInheritedToolNames.length > 0 || droppedConfiguredToolNames.length > 0)
      ) {
        log.warn("codex native fork dynamic tool catalogs differ", {
          isolated: inheritedFork.isolated,
          disabledInheritedToolNames,
          droppedConfiguredToolNames,
        });
      } else if (disabledInheritedToolNames.length > 0) {
        log.debug("codex isolated fork disabled inherited dynamic tools", {
          disabledInheritedToolNames,
        });
      }
    }

    const sink = new AgentMessageSink();
    // Image-generation trace. The app-server delivers it as `imageGeneration`
    // thread items (inline `result` + `savedPath`); a filesystem tracker over
    // ~/.codex/generated_images backstops any image codex writes without an
    // item. Both paths share one dedup set (keyed by saved path) so an image is
    // emitted at most once. Same translators the exec provider uses, so the
    // trace shows an identical ImageGeneration tool_use/tool_result.
    const imageTraceCtx: ToolTraceState & ImageTraceSessionState = {
      emittedToolUseIds: new Set(),
      ...createImageTraceSessionState(),
    };
    // Scoped to this session's thread dir (assigned on openThread below,
    // before any turn runs) so concurrent sessions never pick up each other's
    // generated images.
    let threadId: string | null = null;
    // Whether the thread has anything to resume: Codex names a thread as it
    // opens, but keeps no rollout of it until a turn starts on it, and a
    // resume of it before then fails ("no rollout found").
    let threadWritten = params.thread.kind === "resume";
    const imageTracker: GeneratedImageTracker = await createGeneratedImageTracker({
      getThreadId: () => threadId ?? undefined,
    });
    let closed = false;
    let closing = false;
    // Names this session as the owner of its turns on the thread. A borrowed
    // exact fork runs its turn on the same thread under an owner of its own.
    const ownerSessionId = randomUUID();
    // Set when a borrowed exact-fork turn could not be rolled back off the
    // source thread: from then on the thread history permanently contains the
    // fork's turn, so letting any further turn or fork run from it would
    // silently break exact-fork isolation. Never cleared — the session must
    // be replaced.
    let contaminatedReason: string | null = null;
    const tooLargeThreads = this.tooLargeThreads;
    // A borrowed fork's turn is reverted off the thread, so only the
    // session's own turns retire it.
    const retireTooLargeThread = (): void => {
      if (!threadId || (activeTurn && activeTurn.ownerSessionId !== ownerSessionId)) return;
      tooLargeThreads.add(threadId);
      if (tooLargeThreads.size > MAX_TOO_LARGE_THREADS) {
        tooLargeThreads.delete(tooLargeThreads.values().next().value as string);
      }
    };
    let activeTurn: ActiveTurn | null = null;
    let sourceStarted: Promise<void> = Promise.resolve();
    let resolveSourceStarted: (() => void) | undefined;
    let lastCheckpointId: string | undefined;
    const loginKind = this.options.loginKind;
    const appServerManager = this.appServerManager;
    const dynamicToolOutputs = new Map<string, RomeToolResult>();
    const usageByTurnId = new Map<
      string,
      { usage: ThreadTokenUsage; hasNewRequestUsage: boolean }
    >();
    const lastCumulativeUsageByThreadId = new Map<string, TokenUsageBreakdown>();

    const session: ModelSession = {
      providerId: this.id,
      model: params.config.model,
      events: sink.iter(),
      // Named once it can be resumed, as the port says.
      get modelThreadId(): string | undefined {
        if (!threadWritten) return undefined;
        return (
          threadId ?? (params.thread.kind === "resume" ? params.thread.modelThreadId : undefined)
        );
      },
      get loginKind(): ModelLoginKind | undefined {
        return loginKind?.();
      },
      get promptCacheMinutes(): number | undefined {
        return codexPromptCacheMinutes(loginKind?.());
      },
      get needsNewThread(): boolean {
        return (
          (threadId !== null && tooLargeThreads.has(threadId)) ||
          openedThread.loginKind !== appServerManager.login().kind
        );
      },
    } as ModelSession;

    const onItem = (item: ThreadItem, lifecycle: "started" | "completed"): void => {
      const turnSink = activeTurn?.sink ?? sink;
      if (item.type === "userMessage" && lifecycle === "completed") {
        const clientId = (item as { clientId?: unknown }).clientId;
        if (typeof clientId === "string") {
          if (
            activeTurn?.ownerSessionId === ownerSessionId &&
            clientId === activeTurn.initialInputId
          )
            resolveSourceStarted?.();
          turnSink.push({ type: "input_status", inputId: clientId, state: "consumed" });
        }
        return;
      }
      if (item.type === "contextCompaction") {
        // Item notifications reach here only while a turn is active.
        if (lifecycle !== "completed" || !activeTurn) return;
        settleCompaction(activeTurn, undefined);
        activeTurn.compaction = { beforeTokens: activeTurn.context?.usedTokens };
        return;
      }
      const turnImageTraceCtx = activeTurn?.imageTraceCtx ?? imageTraceCtx;
      if (isAgentMessageItem(item)) {
        if (lifecycle !== "completed") return;
        if (!item.text) return;
        const blockId = typeof item.id === "string" && item.id ? item.id : undefined;
        // Codex marks a send_message_to_user_async message final_answer, but the
        // turn goes on and its real answer would replace it. As commentary it
        // stays its own message in the chat.
        const sentMidTurn = item.delivery === "async";
        const turnPhase = sentMidTurn ? "commentary" : mapPhase(item.phase);
        // The final answer is carried by the terminal `result` block; commentary
        // is promoted by the UI. (Anthropic provider mirrors this split.)
        if (!sentMidTurn && (turnPhase === "final" || item.phase == null)) {
          if (activeTurn) activeTurn.finalText = item.text;
        }
        if (params.config.outputSchema) return;
        const msg: AgentEvent = {
          type: "text",
          content: item.text,
          ...(turnPhase ? { turnPhase } : {}),
          ...(blockId ? { blockId } : {}),
        };
        turnSink.push(msg);
        return;
      }
      if (isReasoningItem(item)) {
        if (lifecycle !== "completed") return;
        activeTurn?.reasoningDeltaParts.delete(item.id);
        const text = [...item.summary, ...item.content].filter(Boolean).join("\n").trim();
        if (text)
          turnSink.push(
            item.id
              ? { type: "thinking", content: text, blockId: item.id }
              : { type: "thinking", content: text },
          );
        return;
      }
      // Image generation: the `imageGeneration` item carries the inline image
      // (`result`) and on-disk path (`savedPath`). The completed translator is
      // async (it may read the image off disk), so defer its push onto the
      // turn's pending set — runOne awaits it before the terminal block.
      if (item.type === "imageGeneration") {
        if (lifecycle === "started") {
          for (const m of translateImageGenerationStarted(item, turnImageTraceCtx))
            turnSink.push(m);
          return;
        }
        const work = translateImageGenerationCompleted(item, turnImageTraceCtx)
          .then((msgs) => {
            for (const m of msgs) turnSink.push(m);
          })
          .catch((err) => {
            log.warn("codex image generation trace failed", {
              error: err instanceof Error ? err.message : String(err),
            });
          });
        if (activeTurn) activeTurn.pending.push(work);
        return;
      }
      // Tool calls: tool_use on start, tool_result on completion. Non-tool
      // items (userMessage echo, plan, todoList, …) are skipped.
      if (!TOOL_ITEM_TYPES.has(item.type)) return;
      // External MCP tools arrive as `mcpToolCall`, which nests the real result
      // in `item.result`. Rome-owned tools arrive as `dynamicToolCall` and use
      // the in-process tool output retained by callId. Normalize both so the
      // drain loop sees the real args/result rather than the wrapper item.
      const isMcp = item.type === "mcpToolCall";
      const isDynamic = item.type === "dynamicToolCall";
      // A resumed thread keeps its first tool catalog, so it may call a Rome
      // tool by a former name. The trace names the tool as it is now.
      const tool =
        isDynamic && activeTurn
          ? activeTurn.romeTools.currentName(toolNameForItem(item))
          : toolNameForItem(item);
      const rec = item as {
        tool?: unknown;
        arguments?: unknown;
        result?: unknown;
        error?: unknown;
        contentItems?: unknown;
      };
      if (lifecycle === "started") {
        if (activeTurn?.toolStarted.has(item.id)) return;
        activeTurn?.toolStarted.add(item.id);
        turnSink.push({
          type: "tool_use",
          id: item.id,
          tool,
          input: isMcp || isDynamic ? (rec.arguments ?? item) : item,
          startedAt: new Date().toISOString(),
        });
        return;
      }
      const dynamicOutput = isDynamic ? dynamicToolOutputs.get(item.id) : undefined;
      if (isDynamic) dynamicToolOutputs.delete(item.id);
      const output = isDynamic
        ? (dynamicOutput ?? rec.contentItems ?? rec.error ?? item)
        : isMcp
          ? (rec.result ?? rec.error ?? item)
          : item;
      turnSink.push({
        type: "tool_result",
        toolUseId: item.id,
        tool,
        output:
          !dynamicOutput &&
          ((isDynamic && tool === "execute_action" && mayReturnComputerScreenshot(rec.arguments)) ||
            ((isDynamic || isMcp) && (typeof rec.tool !== "string" || !rec.tool.trim())))
            ? omitInlineImages(output)
            : output,
        endedAt: new Date().toISOString(),
        isError: codexToolItemIsError(item, dynamicOutput?.isError),
      });
    };

    const onNotification = (method: string, params2: unknown): void => {
      switch (method) {
        case Notify.turnStarted: {
          const p = params2 as TurnStartedNotification;
          if (activeTurn) {
            if (activeTurn.turnId && activeTurn.turnId !== p.turn?.id) return;
            nameProviderTurn(activeTurn, p.turn?.id);
            if (activeTurn.turnId) threadWritten = true;
            const update = activeTurn.turnId ? usageByTurnId.get(activeTurn.turnId) : undefined;
            if (update?.hasNewRequestUsage) updateTurnUsage(activeTurn, update.usage);
          }
          return;
        }
        case Notify.turnPlanUpdated: {
          const p = params2 as Partial<TurnPlanUpdatedNotification>;
          if (
            !activeTurn ||
            !threadId ||
            p.threadId !== threadId ||
            !activeTurn.turnId ||
            p.turnId !== activeTurn.turnId
          ) {
            return;
          }
          const plan = normalizeCodexPlanUpdate(params2);
          if (!plan) {
            log.warn("skipping malformed codex plan update", {
              threadId: p.threadId,
              turnId: p.turnId,
            });
            return;
          }
          activeTurn.sink.push({ type: "plan_update", plan });
          return;
        }
        case Notify.agentMessageDelta: {
          const p = params2 as AgentMessageDeltaNotification;
          if (!activeTurn || (activeTurn.turnId && activeTurn.turnId !== p.turnId)) return;
          if (p.delta && !params.config.outputSchema)
            activeTurn.sink.push(
              p.itemId
                ? { type: "text_delta", content: p.delta, blockId: p.itemId }
                : { type: "text_delta", content: p.delta },
            );
          return;
        }
        case Notify.reasoningSummaryTextDelta:
        case Notify.reasoningTextDelta: {
          const p = params2 as ReasoningSummaryTextDeltaNotification &
            Partial<ReasoningTextDeltaNotification>;
          if (!activeTurn || (activeTurn.turnId && activeTurn.turnId !== p.turnId)) return;
          if (!p.delta || !p.itemId) return;
          // The completed `thinking` block joins every summary and content part
          // with a newline; separate parts the same way while streaming.
          const part = `${method}:${p.summaryIndex ?? p.contentIndex ?? 0}`;
          const previousPart = activeTurn.reasoningDeltaParts.get(p.itemId);
          activeTurn.reasoningDeltaParts.set(p.itemId, part);
          const content =
            previousPart !== undefined && previousPart !== part ? `\n${p.delta}` : p.delta;
          activeTurn.sink.push({ type: "thinking_delta", blockId: p.itemId, content });
          return;
        }
        case Notify.commandExecutionOutputDelta: {
          const p = params2 as CommandExecutionOutputDeltaNotification;
          if (!activeTurn || (activeTurn.turnId && activeTurn.turnId !== p.turnId)) return;
          if (!p.delta || !p.itemId) return;
          activeTurn.sink.push({
            type: "tool_output_delta",
            toolUseId: p.itemId,
            content: p.delta,
          });
          return;
        }
        case Notify.itemStarted: {
          const p = params2 as ItemStartedNotification;
          if (!activeTurn || (activeTurn.turnId && activeTurn.turnId !== p.turnId)) return;
          onItem(p.item, "started");
          return;
        }
        case Notify.itemCompleted: {
          const p = params2 as ItemCompletedNotification;
          if (!activeTurn || (activeTurn.turnId && activeTurn.turnId !== p.turnId)) return;
          onItem(p.item, "completed");
          return;
        }
        case Notify.tokenUsageUpdated: {
          const p = params2 as ThreadTokenUsageUpdatedNotification;
          const usage = p.tokenUsage;
          if (!usage) return;
          // Once turn/started establishes the active id, a delayed snapshot
          // from another turn must not reset this thread's cumulative
          // baseline. Keep accepting updates while the id is still null so
          // notifications that race ahead of turn/started remain buffered.
          if (activeTurn?.turnId && activeTurn.turnId !== p.turnId) return;
          const previousTotal = lastCumulativeUsageByThreadId.get(p.threadId);
          const hasNewRequestUsage =
            previousTotal === undefined || !tokenUsageBreakdownEquals(previousTotal, usage.total);
          lastCumulativeUsageByThreadId.set(p.threadId, usage.total);
          usageByTurnId.set(p.turnId, { usage, hasNewRequestUsage });
          if (hasNewRequestUsage && activeTurn?.turnId === p.turnId) {
            updateTurnUsage(activeTurn, usage);
          }
          return;
        }
        case Notify.turnCompleted: {
          // Record the disposition and resolve the turn; the terminal block is
          // emitted in runOne after pending image work drains (the agent
          // session closes the turn sink on the first result/error, so nothing
          // pushed after it survives).
          const p = params2 as TurnCompletedNotification;
          if (activeTurn) {
            if (activeTurn.turnId && activeTurn.turnId !== p.turn?.id) return;
            activeTurn.completed = true;
            activeTurn.nativeStatus = p.turn?.status ?? null;
            if (p.turn?.status === "failed") {
              // `turn.error` is a structured `TurnError` object (camelCase),
              // not a string — extract the human message and classify quota
              // exhaustion / revoked credentials off it.
              activeTurn.failed = true;
              const classification = classifyCodexFailure(
                p.turn?.error,
                this.options,
                this.appServerManager.login().kind,
              );
              activeTurn.errorMessage =
                classification.error ?? codexTurnErrorMessage(p.turn?.error, "codex turn failed");
              activeTurn.errorCode = classification.code;
              activeTurn.errorHttpStatus = classification.httpStatus;
              activeTurn.errorProvider = classification.provider;
              activeTurn.errorReason = classification.reason;
              if (classification.pending) activeTurn.pending.push(classification.pending);
              if (classification.retiresThread) retireTooLargeThread();
            } else if (params.config.outputSchema && p.turn?.status !== "completed") {
              activeTurn.failed = true;
              activeTurn.errorMessage = `Codex app-server structured turn ended with status ${p.turn?.status ?? "unknown"}`;
            }
            activeTurn.resolveDone();
          }
          return;
        }
        case Notify.error: {
          const p = params2 as ErrorNotification;
          if (p.willRetry) return;
          if (p.turnId && (!activeTurn || (activeTurn.turnId && activeTurn.turnId !== p.turnId))) {
            return;
          }
          const classification = classifyCodexFailure(
            p.error,
            this.options,
            this.appServerManager.login().kind,
          );
          const message =
            classification.error ?? codexTurnErrorMessage(p.error, "codex app-server error");
          const code = classification.code;
          if (classification.retiresThread) retireTooLargeThread();
          if (activeTurn) {
            // Route the terminal through runOne (see turn/completed).
            activeTurn.completed = true;
            activeTurn.failed = true;
            activeTurn.errorMessage = message;
            activeTurn.errorCode = code;
            activeTurn.errorHttpStatus = classification.httpStatus;
            activeTurn.errorProvider = classification.provider;
            activeTurn.errorReason = classification.reason;
            if (classification.pending) activeTurn.pending.push(classification.pending);
            activeTurn.resolveDone();
          } else {
            // Out-of-turn error: no turn to attach to, emit directly.
            sink.push(codexErrorEvent(message, classification));
          }
          return;
        }
        default:
          return;
      }
    };

    const onDynamicToolCall = async (
      call: DynamicToolCallParams,
    ): Promise<DynamicToolCallResponse> => {
      const turn = activeTurn;
      if (!turn) {
        return {
          contentItems: [
            { type: "inputText", text: "Dynamic tool call received outside an active turn" },
          ],
          success: false,
        };
      }
      if (turn.turnId && call.turnId !== turn.turnId) {
        return {
          contentItems: [
            {
              type: "inputText",
              text: `Dynamic tool call turn mismatch: ${call.turnId}`,
            },
          ],
          success: false,
        };
      }
      const result = await turn.romeTools.callTool(call.tool, call.arguments, {
        toolUseId: call.callId,
      });
      dynamicToolOutputs.set(call.callId, result.traceOutput);
      return result.response;
    };

    const binding: CodexThreadBinding = {
      onNotification,
      onDynamicToolCall,
      onExit: (error) => {
        if (closed) return;
        const turn = activeTurn;
        if (!turn) return;
        // Exit after turn/start was acknowledged means turn/completed will
        // never arrive. Settle exactly this active turn; idle sessions retain
        // their thread configuration and lazily resume on their next turn.
        turn.failed = true;
        turn.errorMessage ??= `Codex stopped before the turn finished: ${error.message}`;
        turn.resolveDone();
      },
    };

    let threadConfig = buildThreadConfig(
      params,
      modelName,
      romeTools,
      codexCompactionConfig(modelName, this.options.loginKind?.(), this.options.compaction),
    );
    if (inheritedFork?.isolated) threadConfig = constrainIsolatedFork(threadConfig);

    const openedThread = await this.appServerManager.openThread(
      threadConfig,
      binding,
      params.thread.kind === "resume" ? params.thread.modelThreadId : undefined,
      // Codex may restart on other settings before the thread resumes.
      () => codexCompactionConfig(modelName, this.options.loginKind?.(), this.options.compaction),
    );
    threadId = openedThread.threadId;

    const sourceRuntime: CodexTurnRuntime = {
      ownerSessionId,
      sink,
      imageTraceCtx,
      imageTracker,
      romeTools,
      ...(params.builtinGate ? { builtinGate: params.builtinGate } : {}),
      isClosed: () => closed,
    };

    // The source dispatcher and exact forks share one app-server thread. Keep
    // all turns serialized so a hidden exact turn cannot interleave with a
    // normal source turn while its dynamic callbacks and event sink are borrowed.
    const turnCoordinator = new SerialTurnCoordinator();

    const turnAccounting = (turn: ActiveTurn, failed: boolean) =>
      buildOpenAiAccounting({
        usage: toSdkUsage(turn.usage),
        model: modelName,
        reportedCostUsd: calculateTurnCostUsd(turn.requestUsages, modelName),
        // Each request's own usage, so they count the model calls the turn made.
        numTurns: turn.requestUsages.length,
        stop: codexStop(turn.nativeStatus ?? undefined, failed),
        stopReason: failed ? "error" : "end_turn",
        durationMs: Date.now() - turn.startedAt,
        context: turn.context,
      });

    // A failed turn still counts, and its token cost comes from the
    // accounting on its terminal (docs/concepts/sessions.md#turn). A turn
    // that failed before Codex reported any usage gets none, because
    // accounting built from no usage prices the failure at $0.
    const failedTurnAccounting = (turn: ActiveTurn) =>
      turn.usage ? turnAccounting(turn, true) : undefined;

    // The login each source input was sent under. Codex may replace its
    // process while an input waits in the turn lane or in buildTurnInput.
    const loginAtSend = new WeakMap<ModelUserInput, CodexLoginChoice["kind"]>();

    // `compacts` runs a compaction in place of a turn on `inputs`, which Codex
    // reports as a turn of its own.
    const runOne = async (
      inputs: ModelUserInput[],
      runtime: CodexTurnRuntime,
      compacts = false,
    ): Promise<void> => {
      const text = inputs
        .map((i) => i.text)
        .join("\n")
        .trim();
      if ((!text && !compacts) || closed || runtime.isClosed()) return;
      if (contaminatedReason) {
        runtime.sink.push({ type: "error", error: contaminatedReason });
        return;
      }
      const tid = threadId;
      if (!tid) throw new Error("Codex session has no model thread id");
      // Inline any attached input images as data-URL items. Fails the turn
      // (never drops an image) so an edit/combine request can't silently run
      // against a subset of its inputs.
      let turnInput: Awaited<ReturnType<typeof buildTurnInput>>;
      try {
        turnInput = await buildTurnInput(
          text,
          inputs.flatMap((i) => i.images ?? []),
        );
      } catch (err) {
        runtime.sink.push({
          type: "error",
          error: err instanceof Error ? err.message : String(err),
        });
        return;
      }
      let resolveDone!: () => void;
      const done = new Promise<void>((resolve) => {
        resolveDone = resolve;
      });
      const turn: ActiveTurn = {
        ownerSessionId: runtime.ownerSessionId,
        sink: runtime.sink,
        imageTraceCtx: runtime.imageTraceCtx,
        imageTracker: runtime.imageTracker,
        romeTools: runtime.romeTools,
        turnId: null,
        initialInputId: inputs[0]?.inputId,
        completed: false,
        requestUsages: [],
        finalText: "",
        startedAt: Date.now(),
        done,
        resolveDone,
        toolStarted: new Set(),
        pending: [],
        failed: false,
        errorMessage: null,
        errorCode: null,
        nativeStatus: null,
        reasoningDeltaParts: new Map(),
      };
      activeTurn = turn;
      const effort = normalizeEffort(
        inputs.at(-1)?.reasoningEffort ?? params.config.reasoningEffort,
      );
      // A borrowed exact fork runs here too, and leaves the source's head alone.
      if (runtime === sourceRuntime) lastCheckpointId = undefined;
      try {
        const logins = new Set(inputs.flatMap((i) => loginAtSend.get(i) ?? []));
        // A batch that spans a login change fails whole, including inputs sent
        // under the current login, and surfaces as a transient failure to retry.
        if (logins.size > 1) throw new LoginChangedError();
        const [expectedLogin] = logins;
        // A borrowed fork's turn runs with the fork's own gate.
        const limited = runtime.builtinGate?.limited() === true;
        // Rome cannot check a call to another MCP server Codex mounts, and
        // the thread keeps it whatever the turn's tier, so a turn with
        // limited tools does not run beside one.
        if (limited && Object.keys(params.config.externalMcpServers ?? {}).length > 0) {
          throw new Error(
            "Refused: this chat's agent has outside tools mounted, which a turn a community account or an outside event started may not use.",
          );
        }
        const toolOverrides = turnToolOverrides(
          limited,
          params.config.builtinTools,
          params.config.chatgptApps,
        );
        const started = (await this.appServerManager.requestForThread(
          tid,
          compacts ? Method.threadCompactStart : Method.turnStart,
          compacts
            ? { threadId: tid }
            : {
                threadId: tid,
                input: turnInput,
                // Codex keeps a loaded thread's model across thread/resume, so a
                // session that moved to another model of the provider names it
                // on each turn (docs/domains/agents.md#provider-failure).
                ...(params.config.model ? { model: params.config.model } : {}),
                effort,
                ...(params.config.outputSchema ? { outputSchema: params.config.outputSchema } : {}),
                ...(inputs[0]?.inputId ? { clientUserMessageId: inputs[0].inputId } : {}),
                ...toolOverrides,
              },
          { expectedLogin },
        )) as { turn?: { id?: string } } | undefined;
        nameProviderTurn(turn, started?.turn?.id);
        threadWritten = true;
        // turn/start can acknowledge before the native input becomes steerable.
        // Identified chat inputs wait for their user-message confirmation.
        if (runtime === sourceRuntime && !turn.initialInputId) resolveSourceStarted?.();
        await done;
        // Turn finished. Drain deferred image-generation trace work and the
        // filesystem backstop BEFORE the terminal block — the agent session
        // closes the turn sink on the first result/error, so anything pushed
        // after it is dropped.
        await Promise.allSettled(turn.pending);
        settleCompaction(turn, undefined);
        // The compaction's own request read the context it replaced.
        if (compacts) turn.context = undefined;
        try {
          for (const m of await runtime.imageTracker.collectTraceMessages(runtime.imageTraceCtx)) {
            runtime.sink.push(m);
          }
        } catch (err) {
          log.warn("codex generated-image scan failed", {
            error: err instanceof Error ? err.message : String(err),
          });
        }
        if (runtime.beforeTerminal && turn.turnId) {
          await runtime.beforeTerminal({ threadId: tid, turnId: turn.turnId });
        }
        if (!closed && !runtime.isClosed()) {
          if (turn.errorMessage) {
            runtime.sink.push(
              codexErrorEvent(turn.errorMessage, turnErrorInfo(turn), failedTurnAccounting(turn)),
            );
          } else {
            let position: ModelPosition | undefined;
            if (runtime === sourceRuntime && turn.turnId) {
              lastCheckpointId = turn.turnId;
              if (turn.nativeStatus !== "interrupted") {
                position = { provider: this.id, modelThreadId: tid, checkpointId: turn.turnId };
              }
            }
            const accounting = turnAccounting(turn, turn.failed);
            if (params.config.outputSchema) {
              try {
                const structuredOutput: unknown = JSON.parse(turn.finalText);
                if (outputValidator && !outputValidator.validate(structuredOutput)) {
                  runtime.sink.push({
                    type: "error",
                    error: `Codex app-server returned structured output that failed validation: ${formatOutputSchemaErrors(outputValidator.validate.errors).join("; ")}`,
                    accounting,
                  });
                } else {
                  runtime.sink.push({
                    type: "result",
                    content: JSON.stringify(structuredOutput),
                    structuredOutput,
                    accounting,
                    reasoningEffort: effort,
                    position,
                  });
                }
              } catch (err) {
                runtime.sink.push({
                  type: "error",
                  error: `Codex app-server returned invalid structured output: ${
                    err instanceof Error ? err.message : String(err)
                  }`,
                  accounting,
                });
              }
            } else {
              runtime.sink.push({
                type: "result",
                content: turn.finalText,
                accounting,
                reasoningEffort: effort,
                position,
              });
            }
          }
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        log.warn("codex app-server turn failed", { error: message });
        const classification = classifyCodexFailure(
          err,
          this.options,
          this.appServerManager.login().kind,
        );
        if (classification.pending) await classification.pending;
        // A restart or shutdown records its cause on the turn and then closes
        // the client, which rejects a pending turn/start with a bare
        // "app-server client closed". The recorded cause says more.
        const recorded = !classification.code && turn.errorMessage;
        // A recorded model error may still be persisting the state its code
        // tells clients to act on, such as auth_revoked.
        if (recorded) await Promise.allSettled(turn.pending);
        if (!closed && !runtime.isClosed()) {
          settleCompaction(turn, undefined);
          runtime.sink.push(
            recorded
              ? codexErrorEvent(recorded, turnErrorInfo(turn), failedTurnAccounting(turn))
              : codexErrorEvent(
                  classification.error ?? message,
                  classification,
                  failedTurnAccounting(turn),
                ),
          );
        }
      } finally {
        if (runtime === sourceRuntime) resolveSourceStarted?.();
        if (turn.turnId) usageByTurnId.delete(turn.turnId);
        activeTurn = null;
      }
    };

    const dispatcher = new TurnDispatcher<ModelUserInput>({
      runOne: async (inputs) => {
        try {
          await turnCoordinator.run(async () => await runOne(inputs, sourceRuntime));
        } finally {
          resolveSourceStarted?.();
        }
      },
    });

    session.sendUserInput = async (input: ModelUserInput) => {
      if (closed || closing) throw new Error("ModelSession is closed");
      if (contaminatedReason) throw new Error(contaminatedReason);
      if (input.text) {
        sourceStarted = new Promise<void>((resolve) => {
          resolveSourceStarted = resolve;
        });
        loginAtSend.set(input, this.appServerManager.login().kind);
        dispatcher.enqueue(input);
      }
    };

    session.compact = async () => {
      if (closed || closing) throw new Error("ModelSession is closed");
      if (contaminatedReason) throw new Error(contaminatedReason);
      void turnCoordinator.run(async () => await runOne([], sourceRuntime, true));
    };

    session.steerUserInput = async (input) => {
      await sourceStarted;
      const turn = activeTurn;
      if (!turn || turn.completed || turn.ownerSessionId !== ownerSessionId || !turn.turnId)
        return "deferred";
      if (closed || closing) throw new Error("ModelSession is closed");
      if (input.injectedToolResult) return "deferred";
      if (
        input.reasoningEffort &&
        normalizeEffort(input.reasoningEffort) !== normalizeEffort(params.config.reasoningEffort)
      )
        return "deferred";
      const nativeInput = await buildTurnInput(input.text, input.images ?? []);
      for (let attempt = 0; ; attempt++) {
        // A turn Codex exited under has failed and is still ending. Nothing
        // was sent to it, so the input waits for the next turn.
        if (activeTurn !== turn || turn.completed || turn.failed) return "deferred";
        if (closed || closing) throw new Error("ModelSession is closed");
        const response = this.appServerManager.requestForThread(threadId!, Method.turnSteer, {
          threadId,
          expectedTurnId: turn.turnId,
          clientUserMessageId: input.inputId,
          input: nativeInput,
        });
        let timeout: ReturnType<typeof setTimeout>;
        const request = Promise.race([
          response,
          new Promise<never>((_, reject) => {
            timeout = setTimeout(
              () => reject(new Error("Steering acknowledgement timed out; delivery is unknown")),
              10_000,
            );
            timeout.unref?.();
          }),
        ]).finally(() => clearTimeout(timeout));
        // A terminal must not overtake a steering RPC's definitive rejection.
        turn.pending.push(
          request.then(
            () => {},
            () => {},
          ),
        );
        try {
          await request;
          return "accepted";
        } catch (error) {
          // Only the server's own answer says it did not take the input; a
          // timeout or a lost connection leaves delivery unknown.
          if (!(error instanceof Error && error.name === "AppServerRpcError")) throw error;
          if (/no active turn|expected.*turn|turn.*mismatch/i.test(error.message)) {
            return "deferred";
          }
          // A turn that takes no steer for now, such as a compaction or a
          // review, is asked again a few times, then the input waits for the
          // next turn.
          if (attempt >= STEER_REFUSAL_RETRIES) return "deferred";
          log.info("codex app-server refused a steer; asking again", {
            attempt: attempt + 1,
            error: error.message,
          });
          await new Promise((resolve) => setTimeout(resolve, STEER_REFUSAL_RETRY_MS));
        }
      }
    };

    const interruptOwnerTurn = async (ownerSessionId: string, reason?: string): Promise<void> => {
      if (closed || !threadId || !activeTurn?.turnId) return;
      if (activeTurn.ownerSessionId !== ownerSessionId) return;
      log.info("codex app-server interrupt", { reason, ownerSessionId });
      try {
        await this.appServerManager.requestForThread(threadId, Method.turnInterrupt, {
          threadId,
          turnId: activeTurn.turnId,
        });
      } catch {
        // best-effort; turn/completed (interrupted) still resolves the turn.
      }
    };

    const liveThread: LiveCodexThread = {
      // A branch finds its source by the thread's id, written or not.
      modelThreadId: () => threadId ?? undefined,
      branch: async (openParams, { at, lifetime }) => {
        if (closed || closing) throw new Error("Cannot branch a closed ModelSession");
        // A native thread/fork would copy the contaminated history into the
        // child; a borrowed fork would run on it directly. Refuse both.
        if (contaminatedReason) throw new Error(contaminatedReason);
        const source = at.modelThreadId;
        // The fork's turn runs under an owner of its own, whether on a borrowed
        // source thread or a native child.
        const forkOwnerId = randomUUID();
        // A branch that serves no tools uses none, but Codex keeps the source's
        // catalog on a forked thread, so it is told so and refuses them.
        const isolated =
          !openParams.config.builtinTools?.length &&
          createRomeDynamicTools(openParams.tools).definitions.length === 0;
        const compatibility = evaluateBorrowedExactFork({
          openParams,
          sourceConfig: params.config,
          sourceDynamicTools: romeTools.definitions,
        });
        const targetIsCurrentHead = at.checkpointId === lastCheckpointId;
        // Borrowing runs the turn inside the source thread and reverts it
        // (a temporary workaround for openai/codex#24704 — see
        // codex/borrowed-exact-fork.ts). That leaves nothing to resume and
        // reports the source's own thread id, so a fork that asked to be
        // persisted must take the native path instead, whatever it costs in
        // uncached prefix. Every other fork keeps the cheap path.
        const borrowSourceThread =
          lifetime === "ephemeral" &&
          compatibility.eligible &&
          targetIsCurrentHead &&
          openedThread.historyMode === "paginated";
        log.info("codex fork strategy selected", {
          strategy: borrowSourceThread ? "borrow_source_thread" : "native_thread_fork",
          isolated,
          targetIsCurrentHead,
          sameModel: compatibility.sameModel,
          sameSystemPrompt: compatibility.sameSystemPrompt,
          sameWorkingDir: compatibility.sameWorkingDir,
          sameTurnSettings: compatibility.sameTurnSettings,
          sourceHistoryMode: openedThread.historyMode,
        });

        if (borrowSourceThread) {
          return await createBorrowedExactForkSession({
            providerId: this.id,
            forkOwnerId,
            sourceThreadId: source,
            openParams,
            runExclusive: async (work) => await turnCoordinator.run(work),
            runTurn: async (input, runtime) => await runOne([input], runtime),
            // The fork turn queues behind the source's turns like any other.
            onSend: (input) => loginAtSend.set(input, this.appServerManager.login().kind),
            revertTurn: async (threadIdToRevert, beforeTurnId) => {
              // Revert is the only thing keeping the borrowed turn out of
              // the source conversation, so its failure cannot be a plain
              // turn error. The turn-id boundary prevents a retry from
              // removing an earlier source turn: after a successful first
              // request the boundary is gone and a second request fails
              // closed. Retry once so pre-mutation shutdown/drain failures
              // can recover; if both attempts fail, source state is still
              // uncertain and the session must be poisoned.
              const revertParams: ThreadRevertParams = {
                threadId: threadIdToRevert,
                beforeTurnId,
              };
              let lastMessage = "unknown error";
              for (let attempt = 1; attempt <= 2; attempt++) {
                try {
                  await this.appServerManager.requestForThread(
                    threadIdToRevert,
                    Method.threadRevert,
                    revertParams,
                  );
                  return;
                } catch (err) {
                  if (isMissingRevertBoundary(err, beforeTurnId)) {
                    // The borrowed turn was never persisted, or an earlier
                    // request already removed this exact boundary. Upstream
                    // reloads the paginated runtime before returning this
                    // error, so the source history is clean in either case.
                    log.info("codex exact-fork revert boundary already absent", {
                      attempt,
                      beforeTurnId,
                    });
                    return;
                  }
                  lastMessage = err instanceof Error ? err.message : String(err);
                  log.warn("codex exact-fork revert failed", { attempt, error: lastMessage });
                }
              }
              // The fork's turn may now be part of the source thread, or a
              // response may have been lost after a successful mutation.
              // Poison the session so nothing resumes from uncertain
              // history, and surface the failure on the source events
              // stream (out-of-turn, like Notify.error).
              contaminatedReason = `codex exact-fork revert failed, source thread state is uncertain: ${lastMessage}`;
              if (!closed) sink.push({ type: "error", error: contaminatedReason });
              throw new Error(contaminatedReason);
            },
            interrupt: async (reason) => await interruptOwnerTurn(forkOwnerId, reason),
            loginKind,
          });
        }

        // A model- or prompt-changing fork cannot safely borrow the source
        // thread. Materialize a native child and rejoin it through its own
        // session binding on the shared app-server. Supplying the final
        // model at fork time avoids a transient default-model switch in the
        // child's rollout.
        //
        // The snapshot goes through the turn lane: a borrowed exact fork may
        // be mid-turn, and a thread/fork issued then would copy its
        // not-yet-reverted turn into the child. Contamination is
        // re-checked inside the lane because a queued snapshot would
        // otherwise run immediately after the failed revert that set it.
        const forkModel = stripLegacyReasoningSuffix(openParams.config.model);
        const forkRes = await turnCoordinator.run(async () => {
          if (contaminatedReason) throw new Error(contaminatedReason);
          // Built once the lane is free: a login change while the fork
          // waited decides where the child compacts.
          let forkThreadConfiguration = buildThreadConfigurationOverrides(
            openParams,
            forkModel,
            codexCompactionConfig(forkModel, this.options.loginKind?.(), this.options.compaction),
          );
          if (isolated) {
            forkThreadConfiguration = constrainIsolatedFork(forkThreadConfiguration);
          }
          const nativeForkParams: ThreadForkParams = {
            threadId: source,
            lastTurnId: at.checkpointId,
            ...forkThreadConfiguration,
            ephemeral: false,
            excludeTurns: true,
          };
          return await this.appServerManager.requestForThread<
            { thread?: { id?: string } } | undefined
          >(source, Method.threadFork, nativeForkParams, {
            // The child runs on the current login, which may refuse the
            // reasoning another login encrypted.
            expectedLogin: openedThread.loginKind,
          });
        });
        const forkedId = forkRes?.thread?.id;
        if (!forkedId) throw new Error("codex thread/fork did not return a thread id");
        return await this.openSessionWithInheritedDynamicTools(
          {
            ...openParams,
            thread: { kind: "resume", modelThreadId: forkedId },
          },
          {
            dynamicToolDefinitions: romeTools.definitions,
            isolated,
          },
        );
      },
    };
    this.liveThreads.add(liveThread);
    session.interrupt = async (reason?: string) => await interruptOwnerTurn(ownerSessionId, reason);
    session.close = async () => {
      if (closed || closing) return;
      closing = true;
      dispatcher.close();
      await dispatcher.waitForIdle();
      await turnCoordinator.waitForIdle();
      closed = true;
      this.liveThreads.delete(liveThread);
      if (threadId) await this.appServerManager.unsubscribe(threadId);
      sink.end();
    };

    return session;
  }
}
