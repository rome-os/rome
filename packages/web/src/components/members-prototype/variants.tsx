// PROTOTYPE: three ways to open a member from the people list and see the
// accounts that belong to them. See ./index.tsx.

import type { MemberView } from "@rome/api-types/members";
import { FormRows } from "@rome-os/ui/layout-form";
import { Check, ChevronLeft, ChevronRight, X } from "lucide-react";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { IconButton } from "@/components/ui/icon-button";
import { Sheet, SheetTitle } from "@/components/ui/sheet";
import { cn } from "@/lib/utils";
import {
  AccountList,
  MemberAvatar,
  PRESSABLE_ROW,
  PlatformMark,
  RoleBadge,
  SIGN_IN_PLATFORM,
  displayName,
  ordered,
} from "./shared";

/** What each variant draws inside the people card. */
export interface ListProps {
  members: MemberView[];
  chosen: MemberView | undefined;
  choose: (personId: string | null) => void;
  /** Removes a member by the email they were invited with. */
  remove: (email: string) => void;
  saving: boolean;
}

/** The email a member was invited with: their Rome sign-in's. Null for the guardian. */
function invitedEmail(member: MemberView): string | null {
  if (member.role === "guardian") return null;
  return member.accounts.find((a) => a.platform === SIGN_IN_PLATFORM)?.accountId ?? null;
}

function RemoveButton({
  member,
  remove,
  saving,
  onRemoved,
}: {
  member: MemberView;
  remove: (email: string) => void;
  saving: boolean;
  onRemoved?: () => void;
}) {
  const { t } = useTranslation("settings");
  const email = invitedEmail(member);
  if (!email) return null;
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      disabled={saving}
      onClick={() => {
        remove(email);
        onRemoved?.();
      }}
    >
      {t("memberAccounts.removeMember")}
    </Button>
  );
}

function DetailHeader({ member, children }: { member: MemberView; children?: ReactNode }) {
  return (
    <div className="flex items-center gap-3">
      <MemberAvatar member={member} size="lg" />
      <span className="min-w-0 flex-1 truncate text-title font-medium text-foreground">
        {displayName(member)}
      </span>
      <RoleBadge role={member.role} />
      {children}
    </div>
  );
}

// ── A: rows that drill into a page per member ─────────────────────────────

const MARKS_SHOWN = 4;

export function ListA({ members, choose, remove, saving }: ListProps) {
  const { t } = useTranslation("settings");
  return (
    <ul aria-label={t("memberAccounts.title")} className="divide-y divide-border">
      {members.map((each) => {
        const platforms = [...new Set(ordered(each.accounts).map((a) => a.platform))];
        const hidden = platforms.length - MARKS_SHOWN;
        const email = invitedEmail(each);
        return (
          <li key={each.personId} className="flex items-center">
            <button
              type="button"
              onClick={() => choose(each.personId)}
              className={cn(PRESSABLE_ROW, "flex min-w-0 flex-1 items-center gap-3 px-4 py-3")}
            >
              <MemberAvatar member={each} />
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="truncate text-ui text-foreground">{displayName(each)}</span>
                <span className="text-aux text-muted-foreground">
                  {t("memberAccounts.accountCount", { count: each.accounts.length })}
                </span>
              </span>
              <span className="flex items-center gap-1" aria-hidden>
                {platforms.slice(0, MARKS_SHOWN).map((platform) => (
                  <PlatformMark key={platform} platform={platform} size="sm" />
                ))}
                {hidden > 0 ? (
                  <span className="px-1 text-aux text-muted-foreground">+{hidden}</span>
                ) : null}
              </span>
              {each.role === "guardian" ? <RoleBadge role={each.role} /> : null}
              <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden />
            </button>
            <span className="flex w-12 shrink-0 justify-center">
              {email ? (
                <IconButton
                  size="sm"
                  label={t("team.members.remove", { email })}
                  icon={<X />}
                  className="text-muted-foreground hover:text-foreground"
                  disabled={saving}
                  onClick={() => remove(email)}
                />
              ) : null}
            </span>
          </li>
        );
      })}
    </ul>
  );
}

/** A's page for one member, drawn in place of the people card. */
export function PageA({
  member,
  choose,
}: {
  member: MemberView;
  choose: (personId: string | null) => void;
}) {
  const { t } = useTranslation("settings");
  return (
    <div className="flex w-full max-w-2xl flex-col gap-4">
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="self-start"
        onClick={() => choose(null)}
      >
        <ChevronLeft data-icon="inline-start" />
        {t("memberAccounts.back")}
      </Button>
      <div className="px-1">
        <DetailHeader member={member} />
      </div>
      <FormRows>
        <div className="px-4 pt-3 pb-1 text-aux text-muted-foreground">
          {t("memberAccounts.detailTitle")}
        </div>
        <AccountList member={member} />
      </FormRows>
    </div>
  );
}

// ── B: the people on the left, the chosen one's accounts on the right ─────

export function ListB({ members, chosen, choose, remove, saving }: ListProps) {
  const { t } = useTranslation("settings");
  const member = chosen ?? members[0];
  return (
    <div className="grid grid-cols-[13rem_1fr]">
      <ul
        aria-label={t("memberAccounts.title")}
        className="flex flex-col gap-0.5 border-r border-border bg-surface-muted/40 p-1.5"
      >
        {members.map((each) => {
          const selected = each.personId === member?.personId;
          return (
            <li key={each.personId}>
              <button
                type="button"
                aria-current={selected ? "true" : undefined}
                onClick={() => choose(each.personId)}
                className={cn(
                  PRESSABLE_ROW,
                  "flex items-center gap-2.5 rounded-8 px-2.5 py-2",
                  selected && "bg-surface-muted",
                )}
              >
                <MemberAvatar member={each} />
                <span className="min-w-0 flex-1 truncate text-ui text-foreground">
                  {displayName(each)}
                </span>
                <span className="text-aux text-muted-foreground tabular-nums">
                  {each.accounts.length}
                </span>
              </button>
            </li>
          );
        })}
      </ul>
      {member ? (
        <div className="flex min-w-0 flex-col">
          <div className="border-b border-border px-4 py-3">
            <DetailHeader member={member}>
              <RemoveButton
                member={member}
                remove={remove}
                saving={saving}
                onRemoved={() => choose(null)}
              />
            </DetailHeader>
          </div>
          <div className="py-1">
            <AccountList member={member} />
          </div>
        </div>
      ) : null}
    </div>
  );
}

// ── C: who is on which platform at a glance; a member opens in a panel ────

export function ListC({ members, chosen, choose, remove, saving }: ListProps) {
  const { t } = useTranslation("settings");
  const platforms = [
    ...new Set(members.flatMap((each) => ordered(each.accounts).map((a) => a.platform))),
  ].sort((a, b) => Number(b === SIGN_IN_PLATFORM) - Number(a === SIGN_IN_PLATFORM));

  return (
    <div className="overflow-x-auto">
      <table className="w-full border-collapse">
        <thead>
          <tr className="border-b border-border">
            <th className="px-4 py-2.5 text-left text-aux font-normal text-muted-foreground">
              {t("memberAccounts.title")}
            </th>
            {platforms.map((platform) => (
              <th key={platform} className="px-1.5 py-2.5" title={platform}>
                <span className="flex justify-center">
                  <PlatformMark platform={platform} size="sm" />
                </span>
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-border">
          {members.map((each) => {
            const held = new Set(each.accounts.map((a) => a.platform));
            return (
              <tr
                key={each.personId}
                tabIndex={0}
                onClick={() => choose(each.personId)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" || event.key === " ") {
                    event.preventDefault();
                    choose(each.personId);
                  }
                }}
                className={cn(PRESSABLE_ROW, "cursor-pointer")}
              >
                <td className="px-4 py-3">
                  <span className="flex items-center gap-2.5">
                    <MemberAvatar member={each} />
                    <span className="truncate text-ui text-foreground">{displayName(each)}</span>
                    {each.role === "guardian" ? <RoleBadge role={each.role} /> : null}
                  </span>
                </td>
                {platforms.map((platform) => (
                  <td key={platform} className="px-1.5 py-3 text-center">
                    {held.has(platform) ? (
                      <Check className="mx-auto size-4 text-foreground" aria-label={platform} />
                    ) : (
                      <span className="text-muted-foreground/40">·</span>
                    )}
                  </td>
                ))}
              </tr>
            );
          })}
        </tbody>
      </table>
      <Sheet
        open={chosen !== undefined}
        onClose={() => choose(null)}
        widthClassName="w-full max-w-md"
      >
        {chosen ? (
          <div className="flex flex-col gap-4 p-5">
            <div className="flex items-center gap-3">
              <MemberAvatar member={chosen} size="lg" />
              <SheetTitle className="min-w-0 flex-1 truncate text-title font-medium">
                {displayName(chosen)}
              </SheetTitle>
              <RoleBadge role={chosen.role} />
            </div>
            <FormRows>
              <div className="px-4 pt-3 pb-1 text-aux text-muted-foreground">
                {t("memberAccounts.detailTitle")}
              </div>
              <AccountList member={chosen} />
            </FormRows>
            <div className="self-start">
              <RemoveButton
                member={chosen}
                remove={remove}
                saving={saving}
                onRemoved={() => choose(null)}
              />
            </div>
          </div>
        ) : null}
      </Sheet>
    </div>
  );
}
