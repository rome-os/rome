import {
  CHAT_LIST_LAYOUT_SETTING_KEY,
  type ChatListLayout,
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
  FormRowDescription,
  FormRowHeading,
  FormRowIcon,
  FormRowLabel,
  FormRows,
} from "@rome-os/ui/layout-form";
import { SettingsGroup } from "@/components/settings-group";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useChatListLayout } from "@/hooks/use-chat-list-mode";
import { useInvalidateSettings, usePatchSettings } from "@/hooks/use-settings";
import { fetchJson } from "@/lib/fetch-json";

/**
 * The General tab's Chats group: whether this Rome's chat list offers Chat
 * and Agent with a switch, or Agent only. It is one setting for everyone on
 * this Rome, and it saves the moment it changes.
 */
export function ChatListLayoutGroup() {
  const { t } = useTranslation("settings");
  const uid = useId();
  const layout = useChatListLayout();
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
    <SettingsGroup title={t("chatList.title")}>
      <FormRows>
        <FormRow>
          <FormRowIcon>
            <MessagesSquare />
          </FormRowIcon>
          <FormRowHeading>
            <FormRowLabel htmlFor={`${uid}-layout`}>{t("chatList.layout.title")}</FormRowLabel>
            <FormRowDescription>{t("chatList.layout.description")}</FormRowDescription>
          </FormRowHeading>
          <FormRowControl>
            <Select
              value={value ?? undefined}
              disabled={value === null || mutation.isPending}
              onValueChange={(next) => {
                if (isChatListLayout(next) && next !== layout) mutation.mutate(next);
              }}
            >
              <SelectTrigger id={`${uid}-layout`} aria-label={t("chatList.layout.title")}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent position="popper" align="end">
                <SelectItem value="chat_and_agent">{t("chatList.layout.chatAndAgent")}</SelectItem>
                <SelectItem value="agent_only">{t("chatList.layout.agentOnly")}</SelectItem>
              </SelectContent>
            </Select>
          </FormRowControl>
        </FormRow>
      </FormRows>
    </SettingsGroup>
  );
}
