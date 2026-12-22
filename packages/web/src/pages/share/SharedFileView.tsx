import type { SharedFilePayload } from "@rome/api-types/shares";
import { formatTimestamp } from "@rome-os/ui/timestamp";
import { ArrowLeft, Download, FileText } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router-dom";
import { CardBoundary } from "@/components/chat/entries/widget-ui/CardBoundary";
import Markdown from "@/components/markdown";
import { Button } from "@/components/ui/button";
import { getTextPreviewKind } from "@/lib/file-preview";
import { sizeLabel } from "@/lib/size-label";
import { ShareHeader } from "./ShareBranding";

// Markdown builds a tree of elements. Larger documents stay a single text node.
const MAX_MARKDOWN_BYTES = 128 * 1024;
const MAX_TEXT_BYTES = 1024 * 1024;

async function readText(contentUrl: string, signal: AbortSignal) {
  // The owner can replace the copy after the page reads its size. Ask for
  // one byte past the limit so a larger replacement never looks complete.
  const response = await fetch(contentUrl, {
    signal,
    mode: "same-origin",
    redirect: "error",
    cache: "no-store",
    headers: { Range: `bytes=0-${MAX_TEXT_BYTES}` },
  });
  if (!response.ok) return null;
  const bytes = await response.arrayBuffer();
  if (bytes.byteLength > MAX_TEXT_BYTES) return null;
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  return text.includes("\0") ? null : { text, size: bytes.byteLength };
}

/** A shared file as its page shows it: a file link's, or one a chat link carries. */
type SharedFileContent = Pick<SharedFilePayload, "file" | "contentUrl">;

function TextPreview({ payload, fallback }: { payload: SharedFileContent; fallback: ReactNode }) {
  const { t } = useTranslation("chat");
  const { contentUrl, file } = payload;
  const [result, setResult] = useState<Awaited<ReturnType<typeof readText>>>();
  useEffect(() => {
    const controller = new AbortController();
    readText(contentUrl, controller.signal)
      .catch(() => null)
      .then((value) => {
        if (!controller.signal.aborted) setResult(value);
      });
    return () => controller.abort();
  }, [contentUrl]);

  if (result === undefined)
    return (
      <p role="status" className="text-ui text-muted-foreground">
        {t("share.loading")}
      </p>
    );
  if (!result) return fallback;
  const formatted =
    result.size <= MAX_MARKDOWN_BYTES &&
    getTextPreviewKind(file.name, file.mimeType) === "markdown";
  const source = (
    <pre className="whitespace-pre-wrap wrap-anywhere font-mono text-ui">{result.text}</pre>
  );
  return (
    <div className="overflow-x-auto rounded-12 border border-border bg-surface p-4 text-foreground shadow-1 sm:p-6">
      {formatted ? (
        <CardBoundary fallback={source}>
          <Markdown inert complete>
            {result.text}
          </Markdown>
        </CardBoundary>
      ) : (
        source
      )}
    </div>
  );
}

export function SharedFileView({
  payload,
  chat,
}: {
  payload: SharedFileContent;
  /** The shared chat the file came with, which the page links back to. */
  chat?: { page: string; title: string };
}) {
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
  if (file.fileKind === "text" && file.size <= MAX_TEXT_BYTES) {
    preview = <TextPreview key={contentUrl} payload={payload} fallback={preview} />;
  } else if (file.fileKind === "image") {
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

  // The page shows the file as it was then, whatever became of it since.
  const copiedOn = formatTimestamp(file.copiedAt, { format: "date", locale: i18n.language });

  return (
    <div className="flex min-h-dvh flex-col pb-safe pt-safe">
      <ShareHeader />
      <main className="mx-auto flex w-full max-w-4xl flex-1 flex-col gap-4 px-4 py-6">
        {chat ? (
          <Link
            to={chat.page}
            className="flex w-fit max-w-full items-center gap-1 rounded-4 text-ui text-muted-foreground outline-none hover:text-foreground focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring/50"
          >
            <ArrowLeft className="size-4 shrink-0" aria-hidden />
            <span className="truncate">{chat.title}</span>
          </Link>
        ) : null}
        <div className="flex items-center gap-3">
          <div className="min-w-0 flex-1">
            <h1 className="truncate text-title text-foreground" title={file.name}>
              {file.name}
            </h1>
            <p className="text-aux text-muted-foreground">
              {[
                sizeLabel(file.size, i18n.language),
                copiedOn && t("share.copiedOn", { date: copiedOn }),
              ]
                .filter(Boolean)
                .join(" · ")}
            </p>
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
