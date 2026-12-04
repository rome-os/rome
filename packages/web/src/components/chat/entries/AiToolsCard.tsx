import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { RomeCreditsView } from "@rome/api-types/rome-credits";
import { AiToolsPanel, hasConnectedAiProvider } from "@/components/ai-tools-panel";
import {
  formatCreditDollars,
  hasUsableRomeCredits,
  readRomeCredits,
} from "@/components/rome-credits-row";
import { Button } from "@/components/ui/button";
import { useReadAiToolsStatus } from "@/hooks/use-ai-tools-status";

// Core built-in rendering of the built-in `connect_ai` step of a scripted conversation. The
// turn parks with a `pending_interaction` whose render is `{ kind: "inline",
// componentId: "ai-tools-card", builtin: true }`; this card embeds the same AI
// tools panel the settings page uses, limited to the Claude and ChatGPT
// sign-ins. It resolves with `{ connected: true }` once a provider is signed
// in, so a login that leaves the page (the Codex browser flow) resolves on
// return. "Skip for now" resolves with `{ skip: true }`. When the account has
// Rome credits left, the card offers them instead of a skip and resolves with
// `{ connected: true, credits: true }`, because credits run Rome as a sign-in
// would.
//
// The card probes the status itself before mounting the panel. Mounting first
// and waiting for the panel's own probe would show sign-in buttons to a
// guardian who already has a provider, then snatch them away a moment later.
// The probe goes through the shared status query, so the panel it then mounts
// takes the same answer instead of asking again.

const HIDDEN_PROVIDERS = ["gemini", "grok"] as const;

type Probe = "checking" | "connected" | "absent";

/** How long an unconnected card waits for the credits read before opening
 *  with its plain wording. */
const CREDITS_GRACE_MS = 1_500;

/** How long the card waits before asking again for a ChatGPT login whose
 *  first probe has not settled. */
const STATUS_RETRY_MS = 1_000;

export interface AiToolsCardProps {
  toolUseId: string;
  /** Prior submitted output when this instance already resolved. */
  result?: Record<string, unknown>;
  onSubmit: (
    toolUseId: string,
    output: Record<string, unknown>,
    summary?: string,
  ) => void | Promise<void>;
}

interface Submission {
  output: Record<string, unknown>;
  summary: string;
}

export function AiToolsCard({ toolUseId, result, onSubmit }: AiToolsCardProps) {
  const { t, i18n } = useTranslation("chat");
  const [sent, setSent] = useState(false);
  const [sentWithCredits, setSentWithCredits] = useState(false);
  // An answer that did not go through. The card hides its controls once it
  // sends, so a failed send brings back one way to send the same answer again,
  // and the connected probe stops sending it on its own.
  const [failed, setFailed] = useState<Submission | null>(null);
  const [probe, setProbe] = useState<Probe>("checking");
  const [credits, setCredits] = useState<RomeCreditsView | null>(null);
  const resolved = result !== undefined || sent;
  const readAiToolsStatus = useReadAiToolsStatus();

  const submit = useCallback(
    (output: Record<string, unknown>, summary: string) => {
      setSent(true);
      setSentWithCredits(output.credits === true);
      setFailed(null);
      Promise.resolve(onSubmit(toolUseId, output, summary)).catch(() => {
        setSent(false);
        setSentWithCredits(false);
        setFailed({ output, summary });
      });
    },
    [onSubmit, toolUseId],
  );

  // A resolved card is a transcript row, so it never probes.
  useEffect(() => {
    if (result !== undefined) return;
    let cancelled = false;
    type Status = Record<string, { loggedIn?: boolean } | null>;
    const readStatus = (): Promise<Status> => readAiToolsStatus<Status>({ fresh: true });
    void readStatus()
      .then(async (first) => {
        let status = first;
        // Right after boot the first Codex probe may not have settled. Ask
        // once more before settling, since only a signed-out ChatGPT lets
        // credits pay.
        if (!hasConnectedAiProvider(status, HIDDEN_PROVIDERS) && status.codex?.loggedIn == null) {
          await new Promise((resolve) => setTimeout(resolve, STATUS_RETRY_MS));
          if (cancelled) return;
          status = await readStatus().catch(() => status);
        }
        if (hasConnectedAiProvider(status, HIDDEN_PROVIDERS)) {
          // A connected guardian advances without waiting on Rome Cloud.
          if (!cancelled) setProbe("connected");
          return;
        }
        // Rome counts an unknown ChatGPT login as connected, so credits
        // are offered only once ChatGPT reads as signed out.
        if (status.codex?.loggedIn !== false) {
          if (!cancelled) setProbe("absent");
          return;
        }
        // Credits only change the wording, so a failed read shows the plain
        // card. Wait briefly so the card opens with the right wording, but
        // never hold the step on a slow Rome Cloud. A late read is dropped
        // rather than swapping the buttons under the guardian's cursor.
        const creditsProbe = readRomeCredits().then((credits) => credits ?? null);
        const early = await Promise.race([
          creditsProbe,
          new Promise<null>((resolve) => setTimeout(() => resolve(null), CREDITS_GRACE_MS)),
        ]);
        if (cancelled) return;
        setCredits(early);
        setProbe("absent");
      })
      .catch(() => {
        // A failed probe offers the panel rather than blocking the step.
        if (!cancelled) setProbe("absent");
      });
    return () => {
      cancelled = true;
    };
  }, [result, readAiToolsStatus]);

  useEffect(() => {
    if (probe === "connected" && !resolved && !failed) {
      submit({ connected: true }, t("aiToolsCard.connectedSummary"));
    }
  }, [probe, resolved, failed, submit, t]);

  const usingCredits = result ? result.credits === true : sentWithCredits;
  const connected =
    !usingCredits && (result?.connected === true || (sent && probe === "connected"));
  const skipped = result?.skip === true || result?.dismissed === true;
  const offerCredits = !resolved && probe === "absent" && hasUsableRomeCredits(credits);

  return (
    <div
      tabIndex={-1}
      data-chat-pending-card={!resolved && (probe === "absent" || failed) ? "" : undefined}
      className="mb-4 rounded-12 border border-border bg-surface"
    >
      <div className="p-4">
        <p className="text-ui text-foreground">
          {connected
            ? t("aiToolsCard.connectedTitle")
            : usingCredits
              ? t("aiToolsCard.credits.usingTitle")
              : offerCredits
                ? t("aiToolsCard.credits.title")
                : t("aiToolsCard.title")}
        </p>
        {!resolved && probe === "absent" ? (
          <>
            <p className="mt-1 text-aux text-muted-foreground">
              {offerCredits && credits
                ? t("aiToolsCard.credits.hint", {
                    amount: formatCreditDollars(credits.availableMicros, i18n.language),
                  })
                : t("aiToolsCard.hint")}
            </p>
            <div className="mt-4">
              <AiToolsPanel
                hiddenProviders={HIDDEN_PROVIDERS}
                showHeader={false}
                showUsage={false}
                showRomeCredits={offerCredits}
                romeCredits={credits}
                onConnectedChange={(isConnected) => {
                  if (isConnected) setProbe("connected");
                }}
              />
            </div>
          </>
        ) : null}
      </div>
      <div className="flex items-center justify-between gap-3 border-t border-border px-4 py-3">
        <span className="text-aux text-muted-foreground">
          {failed && !resolved
            ? t("aiToolsCard.sendFailed")
            : connected
              ? t("aiToolsCard.connected")
              : usingCredits
                ? t("aiToolsCard.credits.using")
                : skipped
                  ? t("aiToolsCard.skipped")
                  : probe === "checking"
                    ? t("aiToolsCard.checking")
                    : offerCredits
                      ? t("aiToolsCard.credits.ready")
                      : t("aiToolsCard.waiting")}
        </span>
        {failed && !resolved ? (
          <Button type="button" size="sm" onClick={() => submit(failed.output, failed.summary)}>
            {t("aiToolsCard.retry")}
          </Button>
        ) : offerCredits ? (
          <Button
            type="button"
            size="sm"
            onClick={() =>
              submit({ connected: true, credits: true }, t("aiToolsCard.credits.summary"))
            }
          >
            {t("aiToolsCard.credits.continue")}
          </Button>
        ) : (
          !resolved &&
          probe === "absent" && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => submit({ skip: true }, t("aiToolsCard.skippedSummary"))}
            >
              {t("aiToolsCard.skip")}
            </Button>
          )
        )}
      </div>
    </div>
  );
}
