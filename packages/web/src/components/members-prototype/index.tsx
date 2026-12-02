// PROTOTYPE: three variants of opening a member from the people list on the
// members tab to see the accounts that belong to them, switchable with
// `?variant=A|B|C` on /settings/team. Throwaway: fold the winner into the tab
// and drop the rest.

import { RefreshCw } from "lucide-react";
import { type ReactNode, useState } from "react";
import { useTranslation } from "react-i18next";
import { PrototypeSwitcher, usePrototypeVariant } from "@/components/prototype-switcher";
import { Button } from "@/components/ui/button";
import { useMembers } from "./shared";
import { type ListProps, ListA, ListB, ListC, PageA } from "./variants";

const VARIANTS = [
  { key: "A", name: "Drill into a page", List: ListA },
  { key: "B", name: "List and detail side by side", List: ListB },
  { key: "C", name: "Platform grid, panel on click", List: ListC },
] as const;

type PeopleSlot = (list: Pick<ListProps, "remove" | "saving">) => ReactNode;

/**
 * The members tab. `invites` draws the people card, which owns inviting and
 * removing; this draws the people inside it, each of whom opens to show their
 * accounts, and reloads them after every save.
 */
export function MembersTab({
  invites,
}: {
  invites: (people: PeopleSlot, onSaved: () => void) => ReactNode;
}) {
  const { t } = useTranslation("settings");
  const { members, load, reload } = useMembers();
  const current = usePrototypeVariant(VARIANTS.map((variant) => variant.key));
  const variant = VARIANTS.find((each) => each.key === current) ?? VARIANTS[0];
  const [chosenId, setChosenId] = useState<string | null>(null);
  const chosen = members.find((each) => each.personId === chosenId);
  const choose = (personId: string | null) => setChosenId(personId);

  const people: PeopleSlot = ({ remove, saving }) => {
    if (load === "failed") {
      return (
        <div className="flex flex-col items-start gap-3 px-4 py-3">
          <p className="text-ui text-destructive">{t("memberAccounts.loadFailed")}</p>
          <Button type="button" size="sm" onClick={() => void reload()}>
            <RefreshCw data-icon="inline-start" />
            {t("page.retry")}
          </Button>
        </div>
      );
    }
    if (load !== "loaded") return null;
    return (
      <variant.List
        members={members}
        chosen={chosen}
        choose={choose}
        remove={remove}
        saving={saving}
      />
    );
  };

  // A opens a member as a page of its own (removing stays on the list rows), so the people card is hidden then,
  // not unmounted: its loaded list and any draft address survive the trip.
  const page = variant.key === "A" && chosen;
  return (
    <div className="flex flex-col gap-8 pb-16">
      <div hidden={Boolean(page)}>{invites(people, () => void reload())}</div>
      {page ? <PageA member={chosen} choose={choose} /> : null}
      <PrototypeSwitcher variants={VARIANTS} current={variant.key} />
    </div>
  );
}
