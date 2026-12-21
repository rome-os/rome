import type { SharedFilePayload } from "@rome/api-types/shares";
import { Download, FileText } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { ShareHeader } from "./ShareBranding";

/** `bytes` in the largest unit that keeps it at least 1, in the page's language. */
function sizeLabel(bytes: number, locale: string): string {
  const units = ["byte", "kilobyte", "megabyte", "gigabyte"] as const;
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return new Intl.NumberFormat(locale, {
    style: "unit",
    unit: units[unit],
    unitDisplay: "short",
    maximumFractionDigits: unit === 0 ? 0 : 1,
  }).format(value);
}

/**
 * A file link's page: the file's name, size and a download, with a picture, a
 * PDF, a video or audio file shown in the page. Nothing else draws, so
 * nothing in the file runs. docs/domains/chats.md#share-link
 */
export function SharedFileView({ payload }: { payload: SharedFilePayload }) {
  const { t, i18n } = useTranslation("chat");
  const { file, contentUrl } = payload;
  const separator = contentUrl.includes("?") ? "&" : "?";
  const frame = "w-full rounded-12 border border-border bg-surface shadow-1";

  let preview = (
    <div className="flex flex-col items-center gap-2 rounded-12 border border-border bg-surface-muted px-6 py-12 text-center">
      <FileText className="size-8 text-muted-foreground" aria-hidden />
      <p className="text-ui text-muted-foreground">{t("share.fileDownloadOnly")}</p>
    </div>
  );
  if (file.fileKind === "image") {
    preview = (
      <img
        src={contentUrl}
        alt={file.name}
        className="mx-auto max-h-[75dvh] max-w-full rounded-12 border border-border object-contain"
      />
    );
  } else if (file.fileKind === "video") {
    preview = (
      <video controls preload="metadata" className="mx-auto max-h-[75dvh] max-w-full rounded-12">
        <source src={contentUrl} type={file.mimeType} />
      </video>
    );
  } else if (file.fileKind === "audio") {
    preview = (
      <audio controls preload="metadata" className="w-full">
        <source src={contentUrl} type={file.mimeType} />
      </audio>
    );
  } else if (file.fileKind === "pdf") {
    preview = <iframe src={contentUrl} title={file.name} className={`h-[80dvh] ${frame}`} />;
  }

  return (
    <div className="flex min-h-dvh flex-col pb-safe pt-safe">
      <ShareHeader />
      <main className="mx-auto flex w-full max-w-4xl flex-1 flex-col gap-4 px-4 py-6">
        <div className="flex items-center gap-3">
          <div className="min-w-0 flex-1">
            <h1 className="truncate text-title text-foreground" title={file.name}>
              {file.name}
            </h1>
            <p className="text-aux text-muted-foreground">{sizeLabel(file.size, i18n.language)}</p>
          </div>
          <Button asChild>
            <a href={`${contentUrl}${separator}download=1`} download={file.name}>
              <Download data-icon="inline-start" />
              {t("share.download")}
            </a>
          </Button>
        </div>
        {preview}
      </main>
    </div>
  );
}
