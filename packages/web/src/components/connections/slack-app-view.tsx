import { useTranslation } from "react-i18next";
import type { ConnectedViewProps } from "@/components/channels/channel-connect-card";
import { CommunityCard } from "@/components/connections/community-card";
import { CommunityTrustSwitch } from "@/components/connections/community-trust";
import { useTeamSlack } from "@/components/team-slack";
import { Button } from "@/components/ui/button";

/**
 * The page of a working Slack connection, which is one workspace: the
 * workspace's card, with Disconnect and whether everyone there can use Rome,
 * then what the connection lets the agent do. The switch waits for Rome
 * Cloud to name the workspace's installation.
 */
export function SlackAppView({ slot, intro, onDisconnect, disconnecting }: ConnectedViewProps) {
  const { t } = useTranslation("settings");
  const { data, dataUpdatedAt, refetch } = useTeamSlack();
  const workspace = data?.workspaces.find(
    (each) => slot.account && each.accountId === slot.account.id,
  );
  const name = workspace?.teamName || slot.identity || t("common:appName");
  return (
    <div className="flex flex-col gap-4">
      <CommunityCard
        name={name}
        action={
          <Button variant="destructive" size="sm" onClick={onDisconnect} disabled={disconnecting}>
            {disconnecting ? t("common.disconnecting") : t("common.disconnect")}
          </Button>
        }
      >
        {workspace?.installationId && (
          <CommunityTrustSwitch
            community="workspace"
            installationId={workspace.installationId}
            trusted={workspace.trusted}
            readAt={dataUpdatedAt}
            onChanged={refetch}
          />
        )}
      </CommunityCard>
      {intro}
    </div>
  );
}
