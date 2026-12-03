// PROTOTYPE: pieces the members-tab variants share. See ./index.tsx.

import type { MemberAccount, MemberView, MembersResponse } from "@rome/api-types/members";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { ConnectionBrandBadge } from "@/components/brand-icons/connection-badges";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { fetchJson } from "@/lib/fetch-json";
import { cn } from "@/lib/utils";

/** The platform of a Rome Cloud sign-in's account, as Identity names it. */
export const SIGN_IN_PLATFORM = "rome-cloud-email";

const PLATFORM_NAMES: Readonly<Record<string, string>> = {
  [SIGN_IN_PLATFORM]: "Rome sign-in",
  email: "Email",
  slack: "Slack",
  discord: "Discord",
  telegram: "Telegram",
  whatsapp: "WhatsApp",
  feishu: "Feishu",
  lark: "Lark",
  linkedin: "LinkedIn",
  webchat: "Rome chat",
};

export function platformName(platform: string): string {
  return (
    PLATFORM_NAMES[platform] ??
    platform.replace(/[_-]+/g, " ").replace(/\b\w/g, (character) => character.toUpperCase())
  );
}

/** The brand mark a platform's account is drawn with: a sign-in is Rome's own. */
export function badgeOf(platform: string): string {
  if (platform === SIGN_IN_PLATFORM) return "webchat";
  if (platform === "lark") return "feishu";
  return platform;
}

/** The sign-in first, then the platforms in the order the person got them. */
export function ordered(accounts: MemberAccount[]): MemberAccount[] {
  return [
    ...accounts.filter((account) => account.platform === SIGN_IN_PLATFORM),
    ...accounts.filter((account) => account.platform !== SIGN_IN_PLATFORM),
  ];
}

/** What a member is called: their name, else the address they sign in with. */
export function displayName(member: MemberView): string {
  if (member.name) return member.name;
  const signIn = member.accounts.find((account) => account.platform === SIGN_IN_PLATFORM);
  return signIn?.accountId ?? member.personId;
}

export function useMembers() {
  const [members, setMembers] = useState<MemberView[]>([]);
  const [load, setLoad] = useState<"loading" | "failed" | "loaded">("loading");
  const reload = useCallback(async () => {
    setLoad("loading");
    try {
      const response = await fetchJson<MembersResponse>("/api/members", {
        fallback: "Failed to load the members.",
      });
      setMembers(response.members);
      setLoad("loaded");
    } catch (error) {
      console.error("Failed to load the members", error);
      setLoad("failed");
    }
  }, []);
  useEffect(() => {
    void reload();
  }, [reload]);
  return { members, load, reload };
}

/** A platform's mark in one neutral tone: brand colors on every row add up to
 *  too many colors on one screen, so the shape alone names the platform. */
export function PlatformMark({ platform, size = "md" }: { platform: string; size?: "sm" | "md" }) {
  return (
    <ConnectionBrandBadge
      connection={badgeOf(platform)}
      className={cn(
        "border border-border bg-surface-muted text-muted-foreground [&_svg]:grayscale",
        size === "sm" ? "h-6 w-6 [&_svg]:h-3.5 [&_svg]:w-3.5" : "h-7 w-7 [&_svg]:h-4 [&_svg]:w-4",
      )}
    />
  );
}

/** One row per account: the platform's mark and name, then the platform's id. */
export function AccountList({ member }: { member: MemberView }) {
  const { t } = useTranslation("settings");
  const accounts = ordered(member.accounts);
  if (accounts.length === 0) {
    return <p className="px-4 py-3 text-ui text-muted-foreground">{t("memberAccounts.none")}</p>;
  }
  return (
    <ul aria-label={t("memberAccounts.accountsOf", { name: displayName(member) })}>
      {accounts.map((account) => (
        <li
          key={`${account.platform}:${account.accountId}`}
          className="flex items-center gap-3 px-4 py-2.5"
        >
          <PlatformMark platform={account.platform} />
          <span className="w-28 shrink-0 text-ui text-foreground">
            {platformName(account.platform)}
          </span>
          <span className="min-w-0 flex-1 truncate font-mono text-aux text-muted-foreground">
            {account.accountId}
          </span>
        </li>
      ))}
    </ul>
  );
}

export function MemberAvatar({ member, size = "sm" }: { member: MemberView; size?: "sm" | "lg" }) {
  return (
    <Avatar size={size}>
      {member.avatarUrl ? <AvatarImage src={member.avatarUrl} alt="" /> : null}
      <AvatarFallback className="bg-surface-muted text-muted-foreground">
        {displayName(member)[0]?.toUpperCase()}
      </AvatarFallback>
    </Avatar>
  );
}

export function RoleBadge({ role }: { role: MemberView["role"] }) {
  const { t } = useTranslation("settings");
  return <Badge variant="muted">{t(`memberAccounts.role.${role}`)}</Badge>;
}

/** The rows of a list a guardian clicks: hover fill and an inset focus outline. */
export const PRESSABLE_ROW =
  "w-full text-left transition-colors hover:bg-surface-muted outline-1 -outline-offset-1 outline-transparent focus-visible:outline-solid focus-visible:outline-ring/50";
