import { type ReactNode, useState } from "react";
import { Link2 } from "lucide-react";
import { serviceIconUrls } from "@rome/api-types/service-icons";

import { cn } from "@/lib/utils";

/**
 * A service's mark: the PNG this instance serves for it, the dark one in dark
 * mode where it has one. With no URL, or when the file does not load, it shows
 * `fallback`, else a neutral tile with the label's initial, the same size.
 */
export function ServiceMark({
  iconUrl,
  iconDarkUrl,
  label,
  fallback,
  className,
}: {
  iconUrl: string | null | undefined;
  iconDarkUrl?: string;
  label?: string;
  fallback?: ReactNode;
  className?: string;
}) {
  // The URL that failed, so a new one is tried again.
  const [failed, setFailed] = useState<string | null>(null);
  if (!iconUrl || failed === iconUrl) {
    return (
      fallback ?? (
        <div
          className={cn(
            "flex h-9 w-9 shrink-0 items-center justify-center rounded-8 border border-border bg-surface text-ui font-medium text-muted-foreground",
            className,
          )}
          aria-hidden
        >
          {label?.trim().charAt(0).toUpperCase()}
        </div>
      )
    );
  }
  const image = (src: string, mode: string) => (
    <img
      src={src}
      alt=""
      aria-hidden
      draggable={false}
      className={cn("h-9 w-9 shrink-0 select-none", mode, className)}
      onError={() => setFailed(iconUrl)}
    />
  );
  if (!iconDarkUrl) return image(iconUrl, "");
  // Both are in the page and CSS shows the one for the mode, so a dark
  // region of a light page shows the dark mark too.
  return (
    <>
      {image(iconUrl, "dark:hidden")}
      {image(iconDarkUrl, "hidden dark:block")}
    </>
  );
}

/** The mark of a service added by its address, which has no logo Rome knows. */
export function LinkMark({ className }: { className?: string }) {
  return (
    <div
      className={cn(
        "flex h-9 w-9 shrink-0 items-center justify-center rounded-8 border border-border bg-surface text-muted-foreground",
        className,
      )}
      aria-hidden
    >
      <Link2 className="size-4" />
    </div>
  );
}

/**
 * The mark of a service the Concierge lists. Its entry carries the mark's
 * URLs; a card stored before they existed carries only the mark's id
 * (`brand:<connection kind>` or `glyph:<id>`), whose URLs this build knows.
 */
export function ConnectorIcon({
  icon,
  iconUrl,
  iconDarkUrl,
  label,
  className,
}: {
  icon?: string | null;
  iconUrl?: string | null;
  iconDarkUrl?: string;
  label: string;
  className?: string;
}) {
  const urls = iconUrl !== undefined ? { iconUrl, iconDarkUrl } : serviceIconUrls(icon);
  return <ServiceMark {...urls} label={label} className={className} />;
}
