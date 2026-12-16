import { useEffect, useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { useTeamSlack } from "@/components/team-slack";
import { Switch } from "@/components/ui/switch";
import type { ConnectionSlot } from "@/lib/connection-cards";
import { fetchJson } from "@/lib/fetch-json";

// Whether everyone in a community Rome is in can use Rome there: one switch
// per installation, a Slack workspace or a Discord server. Contract:
// docs/product/access/community.md, docs/design/access.md behavior 11.

/**
 * The switch that trusts the installation `installationId`, or stops trusting
 * it. It shows `trusted` as the server read it, the asked-for position while
 * the change is under way, and a position the server took until the next read
 * that succeeds, which changes `readAt`, so a read that fails afterwards does
 * not show the old one. `onChanged`
 * reads the server again once a change is done, whether it went through or failed.
 */
export function CommunityTrustSwitch({
  community,
  installationId,
  trusted,
  readAt,
  disabled = false,
  onChanged,
}: {
  /** What the platform calls the community, which the label names. */
  community: "workspace" | "server";
  installationId: string;
  trusted: boolean;
  /** Changes with each read of `trusted` that succeeds. */
  readAt: number;
  /** Holds the switch still, such as while the server is being removed. */
  disabled?: boolean;
  onChanged: () => Promise<unknown>;
}) {
  const { t } = useTranslation("settings");
  const id = useId();
  const [asked, setAsked] = useState<boolean | null>(null);
  const [taken, setTaken] = useState<boolean | null>(null);
  // A read that succeeds replaces the position the server took.
  useEffect(() => setTaken(null), [readAt]);

  async function change(trust: boolean) {
    setAsked(trust);
    try {
      await fetchJson(`/api/access/trusted-installations/${encodeURIComponent(installationId)}`, {
        method: trust ? "PUT" : "DELETE",
        fallback: t(`channels.community.trustFailed.${community}`),
      });
      setTaken(trust);
    } catch (error) {
      toast.error(
        (error instanceof Error && error.message) ||
          t(`channels.community.trustFailed.${community}`),
      );
    }
    try {
      await onChanged();
    } finally {
      setAsked(null);
    }
  }

  return (
    <div className="flex items-center justify-between gap-3">
      <label htmlFor={id} className="text-ui text-foreground">
        {t(`channels.community.trust.${community}`)}
      </label>
      <Switch
        id={id}
        checked={asked ?? taken ?? trusted}
        disabled={disabled || asked !== null}
        onCheckedChange={(trust) => void change(trust)}
      />
    </div>
  );
}

/** The switch on a Slack connection's page, for the workspace its account is
 *  in. Nothing while Rome Cloud names no installation for that workspace. */
export function SlackCommunityTrust({ slot }: { slot: ConnectionSlot }) {
  const { data, dataUpdatedAt, refetch } = useTeamSlack();
  const workspace = data?.workspaces.find(
    (each) => slot.account && each.accountId === slot.account.id,
  );
  if (!workspace?.installationId) return null;
  return (
    <CommunityTrustSwitch
      community="workspace"
      installationId={workspace.installationId}
      trusted={workspace.trusted}
      readAt={dataUpdatedAt}
      onChanged={refetch}
    />
  );
}
