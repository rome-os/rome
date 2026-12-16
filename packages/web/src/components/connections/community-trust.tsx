import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { useTeamSlack } from "@/components/team-slack";
import { Switch } from "@/components/ui/switch";
import type { ConnectionSlot } from "@/lib/connection-cards";
import { fetchJson } from "@/lib/fetch-json";

// Whether everyone in a community Rome is in can use Rome there: one switch
// per installation, a Slack workspace or a Discord server. Contract:
// docs/product/access/community.md, docs/design/access.md behavior 11.

/** What each kind of community is called, in the switch and its error. */
const PLACE = {
  workspace: {
    trust: "channels.community.trustWorkspace",
    failed: "channels.community.trustFailedWorkspace",
  },
  server: {
    trust: "channels.community.trustServer",
    failed: "channels.community.trustFailedServer",
  },
} as const;

/**
 * The switch that trusts the installation `installationId`, or stops trusting
 * it: everyone in the `place` then counts as a member. It shows `trusted` as the server read it, and the asked-for position
 * while the change is under way. `onChanged` reads the server again once a
 * change is done, whether it went through or failed.
 */
export function CommunityTrustSwitch({
  installationId,
  place,
  trusted,
  disabled = false,
  onChanged,
}: {
  installationId: string;
  place: keyof typeof PLACE;
  trusted: boolean;
  /** Holds the switch still, such as while the server is being removed. */
  disabled?: boolean;
  onChanged: () => Promise<unknown>;
}) {
  const { t } = useTranslation("settings");
  const keys = PLACE[place];
  const id = useId();
  const [asked, setAsked] = useState<boolean | null>(null);

  async function change(trust: boolean) {
    setAsked(trust);
    try {
      await fetchJson(`/api/access/trusted-installations/${encodeURIComponent(installationId)}`, {
        method: trust ? "PUT" : "DELETE",
        fallback: t(keys.failed),
      });
    } catch (error) {
      toast.error((error instanceof Error && error.message) || t(keys.failed));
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
        {t(keys.trust)}
      </label>
      <Switch
        id={id}
        checked={asked ?? trusted}
        disabled={disabled || asked !== null}
        onCheckedChange={(trust) => void change(trust)}
      />
    </div>
  );
}

/** The switch on a Slack connection's page, for the workspace its account is
 *  in. Nothing while Rome Cloud names no installation for that workspace. */
export function SlackCommunityTrust({ slot }: { slot: ConnectionSlot }) {
  const { data, refetch } = useTeamSlack();
  const workspace = data?.workspaces.find(
    (each) => slot.account && each.accountId === slot.account.id,
  );
  if (!workspace?.installationId) return null;
  return (
    <CommunityTrustSwitch
      installationId={workspace.installationId}
      place="workspace"
      trusted={workspace.trusted}
      onChanged={refetch}
    />
  );
}
