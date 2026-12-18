import type { ReactNode } from "react";
import { ChatImage } from "@/components/chat/ChatImage";
import { FileChip } from "@/components/chat/FileChip";
import type { UploadLink } from "@/lib/asset-links";
import { cn } from "@/lib/utils";

// One picture keeps its shape, at most 320 by 240, so it asks for the 900
// thumbnail to stay sharp on a dense screen. Several are 132 px squares, for
// which the 320 one is enough.
// The width cap sits on the wrapper: the wrapper takes the picture's natural
// width, so a cap on the picture alone left a wide one short of the edge.
const SINGLE_WRAPPER = "my-0 max-w-[min(100%,20rem)]";
const SINGLE_PICTURE = "max-h-60 max-w-full rounded-16 ring-1 ring-border";
const PICTURE_TILE = "size-33 max-h-none max-w-none rounded-12 object-cover ring-1 ring-border";

/**
 * The files of a message the guardian sent, outside its text bubble: a row of
 * pictures as zoomable thumbnails, then a row of chips for every other file.
 * They line up on the message's side, `end` for the guardian's own. The
 * pictures page together in the viewer, apart from any picture in the
 * message's text. `badge` sits on the corner of the first of them, the first
 * picture or else the first chip, as it sits on a text bubble's: the box
 * around them can be wider than what it draws, as for a picture that shrinks
 * to fit or a row of tiles that wraps.
 */
export function UploadFiles({
  uploads,
  align = "end",
  badge,
}: {
  uploads: UploadLink[];
  align?: "start" | "end";
  badge?: ReactNode;
}) {
  const pictures = uploads.filter((upload) => upload.kind === "image");
  const files = uploads.filter((upload) => upload.kind !== "image");
  const row = cn(
    "flex max-w-full flex-wrap gap-2",
    align === "end" ? "justify-end" : "justify-start",
  );
  return (
    <div
      className={cn(
        "flex max-w-full flex-col gap-2",
        align === "end" ? "items-end" : "items-start",
      )}
      data-uploaded-pictures=""
    >
      {pictures.length > 0 ? (
        <div className={row}>
          {pictures.map((upload, index) => (
            <ChatImage
              key={upload.url}
              src={upload.url}
              alt={upload.label}
              wrapperClassName={pictures.length === 1 ? SINGLE_WRAPPER : "my-0"}
              className={pictures.length === 1 ? SINGLE_PICTURE : PICTURE_TILE}
              thumbnailWidth={pictures.length === 1 ? 900 : 320}
              badge={index === 0 ? badge : undefined}
            />
          ))}
        </div>
      ) : null}
      {files.length > 0 ? (
        <div className={row}>
          {files.map((upload, index) =>
            index === 0 && pictures.length === 0 && badge !== undefined ? (
              // Beside the link, not in it, so the link's name stays the file's.
              <span key={upload.url} className="relative inline-flex min-w-0 max-w-full">
                <FileChip href={upload.url} label={upload.label} />
                {badge}
              </span>
            ) : (
              <FileChip key={upload.url} href={upload.url} label={upload.label} />
            ),
          )}
        </div>
      ) : null}
    </div>
  );
}
