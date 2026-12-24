import { useId, useState } from "react";
import { useQueryClient, useMutation } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Bot, UserRound } from "lucide-react";
import { toast } from "sonner";
import {
  FormRow,
  FormRowHeading,
  FormRowLabel,
  FormRowControl,
  FormRows,
  FormRowIcon,
} from "@rome-os/ui/layout-form";
import { SettingsGroup } from "@/components/settings-group";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { DASHBOARD_IDENTITY_QUERY_KEY, useDashboardIdentity } from "@/hooks/use-dashboard-identity";
import { usePatchSettings, useSettings, useInvalidateSettings } from "@/hooks/use-settings";
import { useRememberedCount } from "@/hooks/use-remembered-count";
import { mainAgentDisplayName } from "@/lib/agent-name";
import { fetchJson } from "@/lib/fetch-json";
import { awaitsFirstRead } from "@/lib/first-read";

type Names = Partial<Record<"guardianName" | "agentName", string>>;

export function ProfileNames() {
  const { t } = useTranslation("settings");
  const id = useId();
  const identityQuery = useDashboardIdentity();
  const settingsQuery = useSettings();
  const identity = identityQuery.data;
  const settings = settingsQuery.data;
  const [draft, setDraft] = useState<Names>({});
  const patch = usePatchSettings();
  const invalidate = useInvalidateSettings();
  const client = useQueryClient();
  const save = useMutation({
    mutationFn: (names: Names) =>
      fetchJson("/api/settings", {
        method: "PUT",
        json: names,
        fallback: t("page.saveFailedFallback"),
      }),
    onSuccess: async (_, names) => {
      patch(names);
      await Promise.all([
        invalidate(),
        client.invalidateQueries({ queryKey: DASHBOARD_IDENTITY_QUERY_KEY }),
        client.invalidateQueries({ queryKey: ["dashboard-access"] }),
      ]);
      setDraft({});
      toast.success(t("page.savedFlash"));
    },
    onError: (error) => toast.error(error.message || t("page.saveFailedFallback")),
  });
  const pending = awaitsFirstRead(identityQuery) || awaitsFirstRead(settingsQuery);
  const isGuardian = identity?.kind === "guardian";
  // The fields hold their place while they load, unless this browser last
  // belonged to a member, who has none.
  const remembered = useRememberedCount(
    "profile-names",
    identity && settings && Number(isGuardian),
    1,
  );
  if (pending ? remembered === 0 : !isGuardian || !settings) return null;
  const saved = {
    guardianName: (isGuardian && identity.displayName) || "",
    agentName: pending ? "" : mainAgentDisplayName(settings?.agentName),
  };
  const changes: Names = {};
  const fields = [
    { key: "guardianName", label: t("names.guardian"), Icon: UserRound, max: 100 },
    { key: "agentName", label: t("names.agent"), Icon: Bot, max: 60 },
  ] as const;
  for (const { key } of fields) {
    const value = draft[key]?.trim();
    if (value !== undefined && value !== saved[key]) changes[key] = value;
  }
  const canSave =
    !pending &&
    Object.keys(changes).length > 0 &&
    Object.values(changes).every(Boolean) &&
    !save.isPending;
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        if (canSave) save.mutate(changes);
      }}
    >
      <SettingsGroup
        title={t("names.title")}
        actions={
          <Button size="sm" type="submit" disabled={!canSave}>
            {t("names.save")}
          </Button>
        }
      >
        <FormRows>
          {fields.map(({ key, label, Icon, max }) => (
            <FormRow key={key}>
              <FormRowIcon>
                <Icon />
              </FormRowIcon>
              <FormRowHeading>
                <FormRowLabel htmlFor={id + key}>{label}</FormRowLabel>
              </FormRowHeading>
              <FormRowControl className="w-32 sm:w-52">
                <Input
                  id={id + key}
                  autoComplete="off"
                  maxLength={key === "guardianName" ? max : undefined}
                  disabled={pending || save.isPending}
                  value={draft[key] ?? saved[key]}
                  onChange={(event) =>
                    setDraft({
                      ...draft,
                      [key]: Array.from(event.target.value).slice(0, max).join(""),
                    })
                  }
                />
              </FormRowControl>
            </FormRow>
          ))}
        </FormRows>
      </SettingsGroup>
    </form>
  );
}
