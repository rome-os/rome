// PROTOTYPE: three ways to open a member and see the accounts that belong to
// them. See ./index.tsx.

import type { MemberView } from "@rome/api-types/members";
import { FormRows } from "@rome-os/ui/layout-form";
import { Check, ChevronLeft, ChevronRight } from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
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

interface VariantProps {
  members: MemberView[];
  /** Hides the invited people above the variant while it shows one member alone. */
  onAlone: (alone: boolean) => void;
}

function SectionHeading() {
  const { t } = useTranslation("settings");
  return (
    <div className="flex flex-col gap-1 px-1">
      <h2 className="text-ui font-medium text-foreground">{t("memberAccounts.title")}</h2>
      <p className="text-aux text-muted-foreground">{t("memberAccounts.description")}</p>
    </div>
  );
}

// ── A: a list that drills into a page per member ─────────────────────────

const MARKS_SHOWN = 4;

export function VariantA({ members, onAlone }: VariantProps) {
  const { t } = useTranslation("settings");
  const [chosen, setChosen] = useState<string | null>(null);
  const member = members.find((each) => each.personId === chosen);
  const alone = member !== undefined;
  useEffect(() => {
    onAlone(alone);
    return () => onAlone(false);
  }, [alone, onAlone]);

  if (member) {
    return (
      <div className="flex w-full max-w-2xl flex-col gap-4">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="self-start"
          onClick={() => setChosen(null)}
        >
          <ChevronLeft data-icon="inline-start" />
          {t("memberAccounts.back")}
        </Button>
        <div className="flex items-center gap-3 px-1">
          <MemberAvatar member={member} size="lg" />
          <h2 className="min-w-0 flex-1 truncate text-title font-medium text-foreground">
            {displayName(member)}
          </h2>
          <RoleBadge role={member.role} />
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

  return (
    <>
      <section className="flex w-full max-w-2xl flex-col gap-3">
        <SectionHeading />
        <FormRows>
          <ul aria-label={t("memberAccounts.title")} className="divide-y divide-border">
            {members.map((each) => {
              const platforms = [...new Set(ordered(each.accounts).map((a) => a.platform))];
              const hidden = platforms.length - MARKS_SHOWN;
              return (
                <li key={each.personId}>
                  <button
                    type="button"
                    onClick={() => setChosen(each.personId)}
                    className={cn(PRESSABLE_ROW, "flex items-center gap-3 px-4 py-3")}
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
                    <RoleBadge role={each.role} />
                    <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                  </button>
                </li>
              );
            })}
          </ul>
        </FormRows>
      </section>
    </>
  );
}

// ── B: members on the left, the chosen member's accounts on the right ─────

export function VariantB({ members }: Pick<VariantProps, "members">) {
  const { t } = useTranslation("settings");
  const [chosen, setChosen] = useState<string | null>(null);
  const member = members.find((each) => each.personId === chosen) ?? members[0];

  return (
    <>
      <section className="flex w-full max-w-2xl flex-col gap-3">
        <SectionHeading />
        <div className="grid grid-cols-[13rem_1fr] overflow-hidden rounded-12 border border-border bg-surface">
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
                    onClick={() => setChosen(each.personId)}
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
              <div className="flex items-center gap-3 border-b border-border px-4 py-3">
                <MemberAvatar member={member} size="lg" />
                <span className="min-w-0 flex-1 truncate text-ui font-medium text-foreground">
                  {displayName(member)}
                </span>
                <RoleBadge role={member.role} />
              </div>
              <div className="py-1">
                <AccountList member={member} />
              </div>
            </div>
          ) : null}
        </div>
      </section>
    </>
  );
}

// ── C: who is on which platform at a glance; a member opens in a panel ────

export function VariantC({ members }: Pick<VariantProps, "members">) {
  const { t } = useTranslation("settings");
  const [chosen, setChosen] = useState<string | null>(null);
  const member = members.find((each) => each.personId === chosen);
  const platforms = [
    ...new Set(members.flatMap((each) => ordered(each.accounts).map((a) => a.platform))),
  ].sort((a, b) => Number(b === SIGN_IN_PLATFORM) - Number(a === SIGN_IN_PLATFORM));

  return (
    <>
      <section className="flex w-full max-w-2xl flex-col gap-3">
        <SectionHeading />
        <div className="overflow-x-auto rounded-12 border border-border bg-surface">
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
                    onClick={() => setChosen(each.personId)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" || event.key === " ") {
                        event.preventDefault();
                        setChosen(each.personId);
                      }
                    }}
                    className={cn(PRESSABLE_ROW, "cursor-pointer")}
                  >
                    <td className="px-4 py-3">
                      <span className="flex items-center gap-2.5">
                        <MemberAvatar member={each} />
                        <span className="truncate text-ui text-foreground">
                          {displayName(each)}
                        </span>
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
        </div>
      </section>
      <Sheet
        open={member !== undefined}
        onClose={() => setChosen(null)}
        widthClassName="w-full max-w-md"
      >
        {member ? (
          <div className="flex flex-col gap-4 p-5">
            <div className="flex items-center gap-3">
              <MemberAvatar member={member} size="lg" />
              <SheetTitle className="min-w-0 flex-1 truncate text-title font-medium">
                {displayName(member)}
              </SheetTitle>
              <RoleBadge role={member.role} />
            </div>
            <FormRows>
              <div className="px-4 pt-3 pb-1 text-aux text-muted-foreground">
                {t("memberAccounts.detailTitle")}
              </div>
              <AccountList member={member} />
            </FormRows>
          </div>
        ) : null}
      </Sheet>
    </>
  );
}
