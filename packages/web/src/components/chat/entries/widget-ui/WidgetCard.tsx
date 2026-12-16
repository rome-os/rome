import { type ComponentProps, lazy, Suspense, useState } from "react";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import type { WidgetUiCard as WidgetUiCardType } from "./WidgetUiCard";

type WidgetUiCardProps = ComponentProps<typeof WidgetUiCardType>;

// The A2UI renderer is a chunk of its own, which a page without cards never
// needs. A chat page loads it when it opens (`loadWidgetCards`), so it is
// usually here by the time the messages are.
let loaded: typeof WidgetUiCardType | null = null;
let loading: Promise<typeof WidgetUiCardType> | null = null;

/** Loads the card renderer once. A failed load is tried again on the next call. */
export function loadWidgetCards(): Promise<typeof WidgetUiCardType> {
  loading ??= import("./WidgetUiCard").then(
    (m) => {
      loaded = m.WidgetUiCard;
      return m.WidgetUiCard;
    },
    (error: unknown) => {
      loading = null;
      throw error;
    },
  );
  return loading;
}

const LazyWidgetUiCard = lazy(() => loadWidgetCards().then((card) => ({ default: card })));

/**
 * A card described as data. Once the renderer has loaded, the card draws in
 * the same frame as the messages around it. Before that, a card-shaped
 * placeholder holds its place, so the chat never shows a column of empty
 * rows while the renderer loads.
 *
 * Wrap it in a `CardBoundary`: a renderer that fails to load throws.
 */
export function WidgetCard(props: WidgetUiCardProps) {
  // Decided once per card: a card that started on the lazy path keeps it, so
  // it is not mounted again, and its state lost, when the renderer arrives.
  const [Card] = useState(() => loaded);
  if (Card) return <Card {...props} />;
  return (
    <Suspense fallback={<WidgetCardPlaceholder waits={props.waiting !== undefined} />}>
      <LazyWidgetUiCard {...props} />
    </Suspense>
  );
}

/** The frame a card draws in, at its width, while the renderer loads. */
export function WidgetCardPlaceholder({ waits }: { waits: boolean }) {
  return (
    <div
      aria-busy
      data-widget-placeholder
      // The frame and widths match `WidgetUiCard`'s.
      className={cn(
        "flex w-full flex-col gap-2 rounded-12 border border-border bg-surface px-4 py-3",
        waits ? "max-w-md" : "max-w-[min(100%,var(--container-2xl))]",
      )}
    >
      <Skeleton className="h-4 w-2/5" />
      <Skeleton className="h-3 w-4/5" />
      <Skeleton className="h-3 w-3/5" />
    </div>
  );
}
