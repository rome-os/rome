import {
  CHAT_LIST_LAYOUT_SETTING_KEY,
  type ChatListLayout,
  chatListLayoutOf,
  isChatListLayout,
} from "@rome/api-types/chat-list-layout";
import { useMutation } from "@tanstack/react-query";
import { MessagesSquare } from "lucide-react";
import { useId } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import {
  FormRow,
  FormRowControl,
  FormRowHeading,
  FormRowIcon,
  FormRowLabel,
} from "@rome-os/ui/layout-form";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useInvalidateSettings, usePatchSettings, useSettings } from "@/hooks/use-settings";
import { fetchJson } from "@/lib/fetch-json";

/**
 * The Appearance row for whether this Rome's chat list offers Chat and Agent
 * with a switch, or Agent only. It is one setting for everyone on this Rome,
 * and it saves the moment it changes. Call it inside `FormRows`.
 */
export function ChatListLayoutRow() {
  const { t } = useTranslation("settings");
  const uid = useId();
  // Only a layout the settings were read with: the default the chat list
  // falls back on when they fail to load is no stored value to show.
  const { data } = useSettings();
  const layout = data ? chatListLayoutOf(data[CHAT_LIST_LAYOUT_SETTING_KEY]) : null;
  const patchSettings = usePatchSettings();
  const invalidateSettings = useInvalidateSettings();
  const saveFailed = t("page.saveFailedFallback");
  const mutation = useMutation({
    mutationFn: (next: ChatListLayout) =>
      fetchJson<unknown>("/api/settings", {
        method: "PUT",
        json: { [CHAT_LIST_LAYOUT_SETTING_KEY]: next },
        fallback: saveFailed,
      }),
    onSuccess: (_data, next) => {
      patchSettings({ [CHAT_LIST_LAYOUT_SETTING_KEY]: next });
      void invalidateSettings();
      toast.success(t("page.savedFlash"));
    },
    onError: (error) => toast.error(error.message || saveFailed),
  });
  // The choice shows at once while it saves, and goes back if the save fails.
  const value = mutation.isPending ? mutation.variables : layout;

  return (
    <FormRow>
      <FormRowIcon>
        <MessagesSquare />
      </FormRowIcon>
      <FormRowHeading>
        <FormRowLabel htmlFor={`${uid}-layout`}>{t("appearance.chatList.title")}</FormRowLabel>
      </FormRowHeading>
      <FormRowControl>
        <Select
          value={value ?? undefined}
          disabled={value === null || mutation.isPending}
          onValueChange={(next) => {
            if (isChatListLayout(next) && next !== layout) mutation.mutate(next);
          }}
        >
          <SelectTrigger id={`${uid}-layout`} aria-label={t("appearance.chatList.title")}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent position="popper" align="end">
            <SelectItem value="chat_and_agent">{t("appearance.chatList.chatAndAgent")}</SelectItem>
            <SelectItem value="agent_only">{t("appearance.chatList.agentOnly")}</SelectItem>
          </SelectContent>
        </Select>
      </FormRowControl>
    </FormRow>
  );
}
