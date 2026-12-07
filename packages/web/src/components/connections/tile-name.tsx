import { useTranslation } from "react-i18next";
import type { ConnectionAccountType } from "@/lib/connection-cards";

/** A tile's service name, and under it the kind of account it is. */
export function TileName({ label, type }: { label: string; type?: ConnectionAccountType }) {
  const { t } = useTranslation("settings");
  return (
    <span className="flex min-w-0 flex-col">
      <span className="truncate text-ui text-foreground">{label}</span>
      {type ? (
        <span className="truncate text-aux text-muted-foreground">
          {t(`connections.accountTypes.${type}`)}
        </span>
      ) : null}
    </span>
  );
}
