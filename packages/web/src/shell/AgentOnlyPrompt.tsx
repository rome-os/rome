import {
  AGENT_ONLY_PROMPT_SETTING_KEY,
  AGENT_ONLY_PROMPT_VERSION,
  CHAT_LIST_LAYOUT_SETTING_KEY,
  showsAgentOnlyPrompt,
} from "@rome/api-types/chat-list-layout";
import { useMutation } from "@tanstack/react-query";
import { Sparkle } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { RomeConfirmDialog } from "@/components/rome-confirm-dialog";
import { Button } from "@/components/ui/button";
import {
  type SettingsMap,
  useInvalidateSettings,
  usePatchSettings,
  useSettings,
} from "@/hooks/use-settings";
import { fetchJson } from "@/lib/fetch-json";

type Answer = "upgrade" | "not_now";

/** What each answer stores: both store the version, so the prompt is answered. */
function answerPatch(answer: Answer): SettingsMap {
  return answer === "upgrade"
    ? {
        [CHAT_LIST_LAYOUT_SETTING_KEY]: "agent_only",
        [AGENT_ONLY_PROMPT_SETTING_KEY]: AGENT_ONLY_PROMPT_VERSION,
      }
    : { [AGENT_ONLY_PROMPT_SETTING_KEY]: AGENT_ONLY_PROMPT_VERSION };
}

/**
 * The card at the foot of the chat list that offers a Rome with Chat and
 * Agent the Agent-only layout, while the prompt's version is not answered.
 * Upgrade, after a confirm, stores Agent only; Not now, or closing the
 * confirm, stores only the version. Either way the card goes for everyone on
 * the Rome until the version is raised. `onUpgraded` runs once Agent only is
 * saved.
 */
export function AgentOnlyPrompt({ onUpgraded }: { onUpgraded?: () => void }) {
  const { t } = useTranslation("common");
  const { data } = useSettings();
  const patchSettings = usePatchSettings();
  const invalidateSettings = useInvalidateSettings();
  const [confirming, setConfirming] = useState(false);
  const saveFailed = t("page.saveFailedFallback", { ns: "settings" });
  const mutation = useMutation({
    mutationFn: (answer: Answer) =>
      fetchJson<unknown>("/api/settings", {
        method: "PUT",
        json: answerPatch(answer),
        fallback: saveFailed,
      }),
    onSuccess: (_data, answer) => {
      patchSettings(answerPatch(answer));
      void invalidateSettings();
      setConfirming(false);
      if (answer === "upgrade") onUpgraded?.();
    },
    onError: (error) => toast.error(error.message || saveFailed),
  });

  // Not now hides the card while it saves, and a failed save brings it back.
  const hiding = mutation.isPending && mutation.variables === "not_now";
  if (!data || !showsAgentOnlyPrompt(data) || hiding) return null;

  const notNow = () => {
    // Closing the confirm while Upgrade saves would answer it twice.
    if (mutation.isPending) return;
    setConfirming(false);
    mutation.mutate("not_now");
  };

  return (
    <div className="shrink-0 px-2 pb-2">
      <div className="flex items-center gap-2 rounded-12 bg-surface py-2 pr-2 pl-3 shadow-4 ring-1 ring-border/70 dark:bg-surface-hover">
        <Sparkle className="size-3.5 shrink-0 fill-current text-brand" aria-hidden />
        <p className="min-w-0 flex-1 text-ui font-medium text-foreground">
          {t("recentChats.agentOnlyPrompt.card")}
        </p>
        <Button size="sm" onClick={() => setConfirming(true)}>
          {t("recentChats.agentOnlyPrompt.upgrade")}
        </Button>
      </div>
      <RomeConfirmDialog
        open={confirming}
        dismissible
        iconBesideTitle
        icon={
          <span className="flex size-10 items-center justify-center rounded-12 bg-brand/15 text-brand">
            <Sparkle className="size-4 fill-current" aria-hidden />
          </span>
        }
        title={t("recentChats.agentOnlyPrompt.title")}
        description={t("recentChats.agentOnlyPrompt.body")}
        cancelLabel={t("recentChats.agentOnlyPrompt.notNow")}
        confirmLabel={t("recentChats.agentOnlyPrompt.upgrade")}
        confirmDisabled={mutation.isPending}
        onCancel={notNow}
        onConfirm={() => mutation.mutate("upgrade")}
      />
    </div>
  );
}
