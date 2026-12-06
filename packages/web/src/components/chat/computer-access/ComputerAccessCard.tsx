import { type ComputerAccessPart, isComputerAccessPending } from "@rome/api-types/chat";
import { Check, MousePointerClick } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Card, CardTitle } from "@/components/ui/card";
import { cancelComputerAccess } from "@/lib/chat-api";

export function ComputerAccessCard({
  part,
  sessionId,
  messageId,
}: {
  part: ComputerAccessPart;
  sessionId?: string;
  messageId?: string;
}) {
  const { t } = useTranslation("chat", { keyPrefix: "computerAccess" });
  const [cancelling, setCancelling] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const title = t("title");
  const pending = isComputerAccessPending(part.status);
  const current = part.status === "pending_consent" ? 0 : 1;
  const permissions = part.missing?.length === 1 ? part.missing[0] : "both";
  const steps = [
    { title: t("consent"), detail: t("prompt") },
    {
      title: t(`permissions.${permissions}`),
      detail:
        current === 1 && part.guideOpened !== undefined
          ? t(part.guideOpened ? "guide" : "guideFallback")
          : undefined,
    },
    { title: t("continue") },
  ];

  async function cancel() {
    if (!sessionId || !messageId) return;
    setCancelling(true);
    setError(null);
    try {
      await cancelComputerAccess(sessionId, messageId, t("cancelError"));
    } catch {
      setError(t("cancelError"));
    } finally {
      setCancelling(false);
    }
  }

  return (
    <Card role="region" aria-label={title} className="w-full max-w-lg gap-3 px-4 py-3">
      <div className="flex items-center gap-2">
        <MousePointerClick className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        {pending && <CardTitle>{title}</CardTitle>}
        <span className={pending ? "sr-only" : "text-ui"} role="status">
          {pending ? steps[current].title : t(`outcomes.${part.status}`)}
        </span>
      </div>
      {pending && (
        <>
          <ol role="list" className="space-y-3">
            {steps.map((step, index) => (
              <li
                key={step.title}
                className="flex items-start gap-3"
                aria-current={index === current ? "step" : undefined}
              >
                <span
                  className="flex size-5 shrink-0 items-center justify-center"
                  aria-hidden="true"
                >
                  {index < current ? (
                    <span className="grid size-5 place-items-center rounded-full bg-success-bg text-success-fg">
                      <Check className="size-3.5" />
                    </span>
                  ) : (
                    <span
                      className={`size-2.5 rounded-full ${index === current ? "bg-primary" : "bg-muted"}`}
                    />
                  )}
                </span>
                <div className={index > current ? "text-ui text-muted-foreground" : "text-ui"}>
                  {step.title}
                  {step.detail && <p className="text-aux text-muted-foreground">{step.detail}</p>}
                </div>
              </li>
            ))}
          </ol>
          {sessionId && messageId && (
            <div className="flex items-center justify-end gap-2">
              {error && (
                <p role="alert" className="mr-auto text-aux text-destructive-fg">
                  {error}
                </p>
              )}
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={cancel}
                disabled={cancelling}
              >
                {t("cancel")}
              </Button>
            </div>
          )}
        </>
      )}
    </Card>
  );
}

/** A Computer Use card as anyone but the guardian in the chat that asked sees
 *  it: that a request was made, not how it went. */
export function ComputerAccessHiddenCard() {
  const { t } = useTranslation("chat", { keyPrefix: "computerAccess" });
  return (
    <Card className="w-full max-w-lg gap-3 px-4 py-3">
      <div className="flex items-center gap-2">
        <MousePointerClick className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        <span className="text-ui text-muted-foreground">{t("hidden")}</span>
      </div>
    </Card>
  );
}
