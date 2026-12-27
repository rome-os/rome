import { Check } from "lucide-react";
import { useTranslation } from "react-i18next";
import { WorkingFoldersField } from "../ChatSettingsFields";
import type { useWorkingFolders } from "./use-working-folders";

/** A Concierge chat's working folders, in the quick bar's layer. No Save: each change is stored as it is made. */
export function WorkingFoldersLayer({
  folders,
  canEdit,
  saving,
  saved,
  error,
  change,
}: ReturnType<typeof useWorkingFolders>) {
  const { t } = useTranslation("chat");
  return (
    <div className="flex min-h-0 flex-col gap-4 overflow-y-auto overscroll-contain p-3 [&_h3]:text-aux [&_h3]:font-normal [&_h3]:text-muted-foreground">
      <WorkingFoldersField
        folders={folders ?? []}
        loading={!folders && !error}
        disabled={!folders}
        canEdit={canEdit}
        onChange={change}
        status={
          <span role="status" className="flex items-center gap-1 text-aux text-muted-foreground">
            {saving ? (
              t("concierge.quickBar.saving")
            ) : saved ? (
              <>
                <Check className="size-3.5" aria-hidden />
                {t("concierge.quickBar.saved")}
              </>
            ) : null}
          </span>
        }
      />
      {error ? (
        <p role="alert" className="text-ui text-destructive-fg">
          {error}
        </p>
      ) : null}
    </div>
  );
}
