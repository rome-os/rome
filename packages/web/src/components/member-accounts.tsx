import type { MemberAccount, MemberView, MembersResponse } from "@rome/api-types/members";
import { FormRows } from "@rome-os/ui/layout-form";
import { RefreshCw } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { ConnectionBrandBadge } from "@/components/brand-icons/connection-badges";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { fetchJson } from "@/lib/fetch-json";

/** The platform of a Rome Cloud sign-in's account, as Identity names it. */
const SIGN_IN_PLATFORM = "rome-cloud-email";

/** How each platform reads to the guardian. Others fall back to the id, capitalized. */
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

function platformName(platform: string): string {
  return (
    PLATFORM_NAMES[platform] ??
    platform.replace(/[_-]+/g, " ").replace(/\b\w/g, (character) => character.toUpperCase())
  );
}

/** The brand mark a platform's account is drawn with: a sign-in is Rome's own. */
function badgeOf(platform: string): string {
  if (platform === SIGN_IN_PLATFORM) return "webchat";
  if (platform === "lark") return "feishu";
  return platform;
}

/** The sign-in first, then the platforms in the order the person got them. */
function ordered(accounts: MemberAccount[]): MemberAccount[] {
  return [
    ...accounts.filter((account) => account.platform === SIGN_IN_PLATFORM),
    ...accounts.filter((account) => account.platform !== SIGN_IN_PLATFORM),
  ];
}

/** What a member is called: their name, else the address they sign in with. */
function displayName(member: MemberView): string {
  if (member.name) return member.name;
  const signIn = member.accounts.find((account) => account.platform === SIGN_IN_PLATFORM);
  return signIn?.accountId ?? member.personId;
}

/**
 * Every member with the accounts that belong to them: each one a header with
 * the member's name and role, then one row per account, by platform.
 */
export function MemberAccountsSection() {
  const { t } = useTranslation("settings");
  const [members, setMembers] = useState<MemberView[]>([]);
  const [load, setLoad] = useState<"loading" | "failed" | "loaded">("loading");

  const loadMembers = useCallback(async () => {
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
    void loadMembers();
  }, [loadMembers]);

  if (load === "loading") return null;
  if (load === "failed") {
    return (
      <FormRows className="flex flex-col items-start gap-3 p-4">
        <p className="text-ui text-destructive">{t("memberAccounts.loadFailed")}</p>
        <Button type="button" size="sm" onClick={() => void loadMembers()}>
          <RefreshCw data-icon="inline-start" />
          {t("page.retry")}
        </Button>
      </FormRows>
    );
  }

  return (
    <section className="flex w-full max-w-2xl flex-col gap-3">
      <div className="flex flex-col gap-1 px-1">
        <h2 className="text-ui font-medium text-foreground">{t("memberAccounts.title")}</h2>
        <p className="text-aux text-muted-foreground">{t("memberAccounts.description")}</p>
      </div>
      {members.map((member) => (
        <MemberCard key={member.personId} member={member} />
      ))}
    </section>
  );
}

function MemberCard({ member }: { member: MemberView }) {
  const { t } = useTranslation("settings");
  const name = displayName(member);
  const accounts = ordered(member.accounts);
  return (
    <FormRows aria-label={name}>
      <div className="flex items-center gap-3 px-4 py-3">
        <Avatar size="sm">
          {member.avatarUrl ? <AvatarImage src={member.avatarUrl} alt="" /> : null}
          <AvatarFallback className="bg-primary/15 text-primary">
            {name[0]?.toUpperCase()}
          </AvatarFallback>
        </Avatar>
        <span className="min-w-0 flex-1 truncate text-ui font-medium text-foreground">{name}</span>
        <Badge variant={member.role === "guardian" ? "brand" : "muted"}>
          {t(`memberAccounts.role.${member.role}`)}
        </Badge>
      </div>
      {accounts.length > 0 ? (
        <ul aria-label={t("memberAccounts.accountsOf", { name })}>
          {accounts.map((account) => (
            <li
              key={`${account.platform}:${account.accountId}`}
              className="flex items-center gap-3 px-4 py-2.5"
            >
              <ConnectionBrandBadge
                connection={badgeOf(account.platform)}
                className="h-7 w-7 [&_svg]:h-4 [&_svg]:w-4"
              />
              <span className="w-28 shrink-0 text-ui text-foreground">
                {platformName(account.platform)}
              </span>
              <span className="min-w-0 flex-1 truncate font-mono text-aux text-muted-foreground">
                {account.accountId}
              </span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="px-4 py-3 text-ui text-muted-foreground">{t("memberAccounts.none")}</p>
      )}
    </FormRows>
  );
}
