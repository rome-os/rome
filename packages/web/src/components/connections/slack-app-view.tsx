import { useState } from "react";
import { useTranslation } from "react-i18next";
import type { ConnectedViewProps } from "@/components/channels/channel-connect-card";
import { CommunityCard } from "@/components/connections/community-card";
import { CommunityTrustSwitch } from "@/components/connections/community-trust";
import { RomeConfirmDialog } from "@/components/rome-confirm-dialog";
import { useTeamSlack } from "@/components/team-slack";
import { Button } from "@/components/ui/button";

/**
 * The page of a working Slack connection, which is one workspace: the
 * workspace's card, with Disconnect and whether everyone there can use Rome,
 * as each Discord server's card has, then what the connection lets the agent
 * do. The workspace is the whole connection, so its button disconnects (a
 * Discord server's removes only that server), once the guardian confirms. The switch waits for Rome Cloud to name the workspace's installation.
 */
export function SlackAppView({ slot, intro, disconnect, disconnecting }: ConnectedViewProps) {
  const { t } = useTranslation("settings");
  const { data, dataUpdatedAt, refetch } = useTeamSlack();
  const [confirming, setConfirming] = useState(false);
  const workspace = data?.workspaces.find(
    (each) => slot.account && each.accountId === slot.account.id,
  );
  const name = workspace?.teamName || slot.identity || t("common:appName");
  return (
    <div className="flex flex-col gap-4">
      <CommunityCard
        name={name}
        action={
          disconnecting ? (
            <span className="text-aux text-muted-foreground">{t("common.disconnecting")}</span>
          ) : (
            <Button
              variant="destructive"
              size="sm"
              onClick={() => setConfirming(true)}
              aria-label={t("connections.accounts.disconnectConfirm", { name })}
            >
              {t("common.disconnect")}
            </Button>
          )
        }
      >
        {workspace?.installationId && (
          <CommunityTrustSwitch
            community="workspace"
            installationId={workspace.installationId}
            trusted={workspace.trusted}
            readAt={dataUpdatedAt}
            disabled={disconnecting}
            onChanged={refetch}
          />
        )}
      </CommunityCard>
      {intro}
      <RomeConfirmDialog
        open={confirming}
        destructive
        title={t("channels.disconnectConfirmTitle", { name })}
        description={t("channels.slackApp.disconnectConfirmBody")}
        confirmLabel={t("common.disconnect")}
        onCancel={() => setConfirming(false)}
        onConfirm={() => {
          setConfirming(false);
          disconnect();
        }}
      />
    </div>
  );
}
