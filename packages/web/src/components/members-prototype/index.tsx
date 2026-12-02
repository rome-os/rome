// PROTOTYPE: three variants of opening a member on the members tab to see the
// accounts that belong to them, switchable with `?variant=A|B|C` on
// /settings/team. Throwaway: fold the winner into the tab and drop the rest.

import { FormRows } from "@rome-os/ui/layout-form";
import { RefreshCw } from "lucide-react";
import { type ReactNode, useState } from "react";
import { useTranslation } from "react-i18next";
import { PrototypeSwitcher, usePrototypeVariant } from "@/components/prototype-switcher";
import { Button } from "@/components/ui/button";
import { useMembers } from "./shared";
import { VariantA, VariantB, VariantC } from "./variants";

const VARIANTS = [
  { key: "A", name: "Drill into a page", Component: VariantA },
  { key: "B", name: "List and detail side by side", Component: VariantB },
  { key: "C", name: "Platform grid, panel on click", Component: VariantC },
] as const;

/** The members tab, with `children` (the invited people) in each variant. */
export function MembersTab({ children }: { children: ReactNode }) {
  const { t } = useTranslation("settings");
  const { members, load, reload } = useMembers();
  const current = usePrototypeVariant(VARIANTS.map((variant) => variant.key));
  const variant = VARIANTS.find((each) => each.key === current) ?? VARIANTS[0];
  const [alone, setAlone] = useState(false);

  // The invited people stay mounted across loads and variants, so their own
  // state (a load in flight, a draft address) survives; a variant showing one
  // member alone only hides them.
  return (
    <div className="flex flex-col gap-8 pb-16">
      <div hidden={alone}>{children}</div>
      {load === "failed" ? (
        <FormRows className="flex flex-col items-start gap-3 p-4">
          <p className="text-ui text-destructive">{t("memberAccounts.loadFailed")}</p>
          <Button type="button" size="sm" onClick={() => void reload()}>
            <RefreshCw data-icon="inline-start" />
            {t("page.retry")}
          </Button>
        </FormRows>
      ) : load === "loaded" ? (
        <variant.Component key={variant.key} members={members} onAlone={setAlone} />
      ) : null}
      <PrototypeSwitcher variants={VARIANTS} current={variant.key} />
    </div>
  );
}
