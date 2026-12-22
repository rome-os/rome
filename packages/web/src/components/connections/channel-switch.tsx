import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  List,
  ListRow,
  ListRowContent,
  ListRowDescription,
  ListRowTitle,
} from "@/components/ui/list-row";
import { Switch } from "@/components/ui/switch";
import { setChannelOpen, type Account } from "@/lib/connections-api";

/** Opens and closes the account's channel: whether people reach Rome in its
 *  chats. Nothing for an account that brings no messages. */
export function ChannelSwitch({
  account,
  onRefresh,
  onFlash,
}: {
  account: Account;
  onRefresh: () => void | Promise<void>;
  onFlash: (message: string) => void;
}) {
  const { t } = useTranslation("settings");
  const titleId = useId();
  const [saving, setSaving] = useState<boolean | null>(null);
  if (account.channelOpen === undefined) return null;
  const open = saving ?? account.channelOpen;
  const change = async (next: boolean) => {
    setSaving(next);
    const error = await setChannelOpen(account.id, next);
    if (error !== null) onFlash(error || t("connections.channel.failed"));
    await onRefresh();
    setSaving(null);
  };
  return (
    <List className="overflow-hidden rounded-12 border border-border-subtle">
      <ListRow>
        <ListRowContent>
          <ListRowTitle id={titleId}>{t("connections.channel.title")}</ListRowTitle>
          <ListRowDescription>
            {t(open ? "connections.channel.open" : "connections.channel.closed")}
          </ListRowDescription>
        </ListRowContent>
        <Switch
          aria-labelledby={titleId}
          checked={open}
          disabled={saving !== null}
          onCheckedChange={(next) => void change(next)}
        />
      </ListRow>
    </List>
  );
}
