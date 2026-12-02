import type { MemberAccount, MemberView, MembersResponse } from "@rome/api-types/members";
import { FormRows } from "@rome-os/ui/layout-form";
import { ChevronLeft, ChevronRight, RefreshCw } from "lucide-react";
import { type ReactNode, useCallback, useEffect, useState } from "react";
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
 * The members tab: `children` (the invited people) above a list of every
 * person with a role. Choosing one shows that person on their own, with the
 * accounts that belong to them, until the guardian goes back.
 */
export function MembersTab({ children }: { children: ReactNode }) {
  const { t } = useTranslation("settings");
  const [members, setMembers] = useState<MemberView[]>([]);
  const [load, setLoad] = useState<"loading" | "failed" | "loaded">("loading");
  const [chosen, setChosen] = useState<string | null>(null);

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

  const member = members.find((each) => each.personId === chosen);
  if (member) return <MemberDetail member={member} onBack={() => setChosen(null)} />;

  return (
    <div className="flex flex-col gap-8">
      {children}
      {load === "failed" ? (
        <FormRows className="flex flex-col items-start gap-3 p-4">
          <p className="text-ui text-destructive">{t("memberAccounts.loadFailed")}</p>
          <Button type="button" size="sm" onClick={() => void loadMembers()}>
            <RefreshCw data-icon="inline-start" />
            {t("page.retry")}
          </Button>
        </FormRows>
      ) : load === "loaded" ? (
        <section className="flex w-full max-w-2xl flex-col gap-3">
          <div className="flex flex-col gap-1 px-1">
            <h2 className="text-ui font-medium text-foreground">{t("memberAccounts.title")}</h2>
            <p className="text-aux text-muted-foreground">{t("memberAccounts.description")}</p>
          </div>
          <FormRows>
            <ul aria-label={t("memberAccounts.title")} className="divide-y divide-border">
              {members.map((each) => (
                <li key={each.personId}>
                  <MemberRow member={each} onOpen={() => setChosen(each.personId)} />
                </li>
              ))}
            </ul>
          </FormRows>
        </section>
      ) : null}
    </div>
  );
}

/** How many platform marks a row shows before it counts the rest. */
const MARKS_SHOWN = 4;

function MemberRow({ member, onOpen }: { member: MemberView; onOpen: () => void }) {
  const { t } = useTranslation("settings");
  const name = displayName(member);
  const platforms = [...new Set(ordered(member.accounts).map((account) => account.platform))];
  const hidden = platforms.length - MARKS_SHOWN;
  return (
    <button
      type="button"
      onClick={onOpen}
      className="flex w-full items-center gap-3 px-4 py-3 text-left transition-colors hover:bg-surface-muted outline-1 -outline-offset-1 outline-transparent focus-visible:outline-solid focus-visible:outline-ring/50"
    >
      <MemberAvatar member={member} name={name} />
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate text-ui text-foreground">{name}</span>
        <span className="text-aux text-muted-foreground">
          {t("memberAccounts.accountCount", { count: member.accounts.length })}
        </span>
      </span>
      <span className="flex items-center gap-1" aria-hidden>
        {platforms.slice(0, MARKS_SHOWN).map((platform) => (
          <ConnectionBrandBadge
            key={platform}
            connection={badgeOf(platform)}
            className="h-6 w-6 [&_svg]:h-3.5 [&_svg]:w-3.5"
          />
        ))}
        {hidden > 0 ? <span className="px-1 text-aux text-muted-foreground">+{hidden}</span> : null}
      </span>
      <RoleBadge role={member.role} />
      <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden />
    </button>
  );
}

function MemberDetail({ member, onBack }: { member: MemberView; onBack: () => void }) {
  const { t } = useTranslation("settings");
  const name = displayName(member);
  const accounts = ordered(member.accounts);
  return (
    <div className="flex w-full max-w-2xl flex-col gap-4">
      <Button type="button" variant="ghost" size="sm" className="self-start" onClick={onBack}>
        <ChevronLeft data-icon="inline-start" />
        {t("memberAccounts.back")}
      </Button>
      <div className="flex items-center gap-3 px-1">
        <MemberAvatar member={member} name={name} size="lg" />
        <h2 className="min-w-0 flex-1 truncate text-title font-medium text-foreground">{name}</h2>
        <RoleBadge role={member.role} />
      </div>
      <FormRows>
        <div className="px-4 pt-3 pb-1 text-aux text-muted-foreground">
          {t("memberAccounts.detailTitle")}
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
    </div>
  );
}

function MemberAvatar({
  member,
  name,
  size = "sm",
}: {
  member: MemberView;
  name: string;
  size?: "sm" | "lg";
}) {
  return (
    <Avatar size={size}>
      {member.avatarUrl ? <AvatarImage src={member.avatarUrl} alt="" /> : null}
      <AvatarFallback className="bg-primary/15 text-primary">
        {name[0]?.toUpperCase()}
      </AvatarFallback>
    </Avatar>
  );
}

function RoleBadge({ role }: { role: MemberView["role"] }) {
  const { t } = useTranslation("settings");
  return (
    <Badge variant={role === "guardian" ? "brand" : "muted"}>
      {t(`memberAccounts.role.${role}`)}
    </Badge>
  );
}
