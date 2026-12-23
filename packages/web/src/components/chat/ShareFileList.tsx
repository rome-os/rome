import { ChevronDown, FileImage, FileText } from "lucide-react";
import { useId, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import type { ChatShareFile } from "@rome/api-types/shares";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { thumbnailSrc } from "@/lib/asset-links";
import { sizeLabel } from "@/lib/size-label";
import { cn } from "@/lib/utils";

/** The square that starts each row of the share panel. */
export const SHARE_ROW_TILE =
  "flex size-8 shrink-0 items-center justify-center overflow-hidden rounded-8 bg-surface-muted text-muted-foreground";

const PROJECT_FILE = /^\/projects\/(?:(.+)\/)?[^/]+$/;

/** What tells `files` of one name apart, by id: the folder of a project file, else its place among them. */
function sameNameHints(
  files: readonly ChatShareFile[],
  nth: (n: number) => string,
): ReadonlyMap<string, string> {
  const hints = new Map<string, string>();
  for (const file of files) {
    const same = files.filter(({ name }) => name === file.name);
    if (same.length < 2) continue;
    hints.set(file.id, PROJECT_FILE.exec(file.link ?? "")?.[1] ?? nth(same.indexOf(file) + 1));
  }
  return hints;
}

/** The address of a small picture of `file`, or null when it is no picture the instance serves. */
function pictureOf({ fileKind, link, reason }: ChatShareFile): string | null {
  if (fileKind !== "image" || reason || !link) return null;
  if (link.startsWith("/api/assets/")) return thumbnailSrc(link, 160);
  if (!link.startsWith("/projects/")) return null;
  return thumbnailSrc(`/api/projects/asset?path=${encodeURIComponent(link.slice(1))}`, 160);
}

function FileTile({ file }: { file: ChatShareFile }) {
  const [broken, setBroken] = useState(false);
  const picture = pictureOf(file);
  const Icon = file.fileKind === "image" ? FileImage : FileText;
  return (
    <span className={SHARE_ROW_TILE} aria-hidden="true">
      {picture && !broken ? (
        <img
          src={picture}
          alt=""
          loading="lazy"
          className="size-full rounded-8 border border-border object-cover"
          onError={() => setBroken(true)}
        />
      ) : (
        <Icon className="size-4" />
      )}
    </span>
  );
}

/**
 * How many files the picked messages take along, in one row that opens the list
 * of them. Each has a box that leaves it out of the share link. A file that
 * cannot go with the link says why and has no box.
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
  const [open, setOpen] = useState(false);
  const hints = useMemo(() => sameNameHints(files, (n) => t("share.fileNth", { n })), [files, t]);
  if (failed) {
    return (
      <div className="flex items-center gap-3 py-2" role="alert">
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
  const going = able.filter((file) => !left.has(file.id)).length;
  return (
    <div>
      <button
        type="button"
        data-share-files-summary
        aria-expanded={open}
        aria-controls={baseId}
        onClick={() => setOpen((was) => !was)}
        className="flex w-full items-center gap-3 rounded-8 py-2 text-left outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring/50"
      >
        <span className={SHARE_ROW_TILE} aria-hidden="true">
          <FileText className="size-4" />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block text-ui text-foreground">
            {going > 0 ? t("share.filesGoing", { count: going }) : t("share.filesNone")}
          </span>
          {unable.length > 0 ? (
            <span className="block text-aux text-muted-foreground">
              {t("share.filesUnable", { count: unable.length })}
            </span>
          ) : null}
        </span>
        <ChevronDown
          className={cn(
            "size-4 shrink-0 text-muted-foreground transition-transform",
            open && "rotate-180",
          )}
          aria-hidden="true"
        />
      </button>
      {open ? (
        <div id={baseId} className="rounded-12 border border-border">
          <ul
            aria-label={t("share.filesLabel")}
            className="max-h-[min(18rem,40dvh)] divide-y divide-border-subtle overflow-y-auto overscroll-contain px-3"
          >
            {[...able, ...unable].map((file) => {
              const boxId = `${baseId}-${file.id}`;
              const hint = hints.get(file.id);
              const detail = [
                hint,
                file.reason ? t(`share.fileReason.${file.reason}`) : null,
                file.size === null ? null : sizeLabel(file.size, i18n.language),
              ].filter(Boolean);
              const row = (
                <>
                  <FileTile file={file} />
                  <span className="min-w-0 flex-1">
                    <span
                      className={cn(
                        "block truncate text-ui",
                        file.reason ? "text-muted-foreground" : "text-foreground",
                      )}
                      title={file.name}
                    >
                      {file.name}
                    </span>
                    <span className="block wrap-anywhere text-aux text-muted-foreground">
                      {detail.join(" · ")}
                    </span>
                  </span>
                </>
              );
              return (
                <li key={file.id}>
                  {file.reason ? (
                    <div className="flex items-center gap-3 py-2">{row}</div>
                  ) : (
                    <label htmlFor={boxId} className="flex cursor-pointer items-center gap-3 py-2">
                      {row}
                      <Checkbox
                        id={boxId}
                        checked={!left.has(file.id)}
                        disabled={disabled}
                        onCheckedChange={() => onToggle(file.id)}
                        aria-label={hint ? `${file.name}, ${hint}` : file.name}
                      />
                    </label>
                  )}
                </li>
              );
            })}
          </ul>
          {able.length > 0 ? (
            <p className="border-border border-t px-3 py-2 text-aux text-muted-foreground">
              {t("share.filesNote")}
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
