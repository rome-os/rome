import { FileImage, FileText } from "lucide-react";
import { useId } from "react";
import { useTranslation } from "react-i18next";
import type { ChatShareFile } from "@rome/api-types/shares";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { sizeLabel } from "@/lib/size-label";

/**
 * The files the picked messages link or show, each with a box that leaves it
 * out of the share link. A file that cannot go with the link says why and has
 * no box.
 */
export function ShareFileList({
  files,
  left,
  onToggle,
  disabled,
  failed,
  onRetry,
}: {
  files: readonly ChatShareFile[];
  /** The ids of the files the owner took out. */
  left: ReadonlySet<string>;
  onToggle: (id: string) => void;
  /** The link is being made with the files as picked. */
  disabled: boolean;
  /** The files could not be read, so the link would carry none. */
  failed: boolean;
  onRetry: () => void;
}) {
  const { t, i18n } = useTranslation("chat");
  const baseId = useId();
  if (failed) {
    return (
      <div className="mt-4 flex items-center gap-2" role="alert">
        <p className="min-w-0 flex-1 text-ui text-destructive">{t("share.filesError")}</p>
        <Button variant="outline" size="sm" onClick={onRetry}>
          {t("share.filesRetry")}
        </Button>
      </div>
    );
  }
  if (files.length === 0) return null;
  const able = files.filter((file) => file.reason === null);
  const unable = files.filter((file) => file.reason !== null);
  return (
    <div className="mt-4">
      <div className="flex items-baseline justify-between gap-3 text-aux text-muted-foreground">
        <p id={baseId}>{t("share.filesLabel")}</p>
        {/* The list scrolls, so the files that cannot go may be out of sight. */}
        {unable.length > 0 ? (
          <p className="shrink-0">{t("share.filesUnable", { count: unable.length })}</p>
        ) : null}
      </div>
      <ul
        aria-labelledby={baseId}
        className="mt-2 max-h-52 border-border border-y divide-y divide-border-subtle overflow-y-auto overscroll-contain sm:max-h-56"
      >
        {[...able, ...unable].map((file) => {
          const Icon = file.fileKind === "image" ? FileImage : FileText;
          const boxId = `${baseId}-${file.id}`;
          const row = (
            <>
              <Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
              <span className="min-w-0 flex-1">
                <span
                  className={`block truncate text-ui ${file.reason ? "text-muted-foreground" : "text-foreground"}`}
                  title={file.name}
                >
                  {file.name}
                </span>
                {file.reason ? (
                  <span className="block text-aux text-muted-foreground">
                    {t(`share.fileReason.${file.reason}`)}
                  </span>
                ) : null}
              </span>
              {file.size !== null ? (
                <span className="shrink-0 text-aux text-muted-foreground tabular-nums">
                  {sizeLabel(file.size, i18n.language)}
                </span>
              ) : null}
            </>
          );
          return (
            <li key={file.id}>
              {file.reason ? (
                <div className="flex items-center gap-3 py-2 pr-1">{row}</div>
              ) : (
                <label htmlFor={boxId} className="flex cursor-pointer items-center gap-3 py-2 pr-1">
                  {row}
                  <Checkbox
                    id={boxId}
                    checked={!left.has(file.id)}
                    disabled={disabled}
                    onCheckedChange={() => onToggle(file.id)}
                    aria-label={file.name}
                  />
                </label>
              )}
            </li>
          );
        })}
      </ul>
      {able.length > 0 ? (
        <p className="mt-2 text-aux text-muted-foreground">{t("share.filesNote")}</p>
      ) : null}
    </div>
  );
}
