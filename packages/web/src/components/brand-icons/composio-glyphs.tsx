import { Plug } from "lucide-react";
import { serviceIconUrls } from "@rome/api-types/service-icons";

import { cn } from "@/lib/utils";
import { ServiceMark } from "./connector-icon";

/** The badge for a Composio service row, by the catalog's `glyph` id
 *  (`rome_apps/connector/src/catalog.ts`), sized like `ConnectionBrandBadge`.
 *  A service with no mark gets a plug. */
export function ComposioServiceBadge({
  glyph,
  className,
}: {
  glyph: string | undefined;
  className?: string;
}) {
  return (
    <ServiceMark
      {...serviceIconUrls(glyph ? `glyph:${glyph}` : null)}
      fallback={
        <div
          className={cn(
            "flex h-9 w-9 shrink-0 items-center justify-center rounded-8 border border-border bg-surface text-foreground",
            className,
          )}
          aria-hidden
        >
          <Plug className="h-5 w-5" />
        </div>
      }
      className={className}
    />
  );
}
