import { type CSSProperties, type RefCallback, useId, useState } from "react";
import { useTranslation } from "react-i18next";
import type { ReleaseNotesRange, ReleaseNotesRangeHighlight } from "@rome/api-types/release-notes";
import { Button } from "@/components/ui/button";
import { InlineSkeleton, TextSkeleton } from "@/components/inline-skeleton";
import { useReleaseNotes } from "@/hooks/use-release-notes";
import { useRememberedHeight } from "@/hooks/use-remembered-height";
import { cn } from "@/lib/utils";

/** Highlights listed before "Show all". */
export const COLLAPSED_ENTRIES = 5;

interface UpgradeRange {
  from: string | null;
  to: string;
}

/**
 * The upgrade dialog's "What's new": what moving from `from`, the running
 * release, to `to` changes. Mount it with `key={to}`, so a new target starts
 * collapsed. Whatever the notes' state, it never holds up the dialog's
 * buttons.
 */
export function UpgradeWhatsNew({ from, to, className }: UpgradeRange & { className?: string }) {
  const headingId = useId();
  return (
    <section aria-labelledby={headingId} className={cn("flex flex-col gap-3", className)}>
      <NotesHeader headingId={headingId} from={from} to={to} />
      <NotesBody from={from} to={to} />
    </section>
  );
}

function useNotes({ from, to }: UpgradeRange) {
  const query = useReleaseNotes(from, to);
  return {
    loading: query.isPending,
    // Keyed by both versions, but checked again: notes for any other target
    // must never describe this one.
    notes: query.data && query.data.to === to ? query.data : null,
  };
}

/**
 * The dialog is centered, so a part that changes height moves all of it. Kept
 * per range: another release's notes can be one line or a full list.
 */
function useNotesHeight(part: "header" | "body", { from, to }: UpgradeRange) {
  const { i18n } = useTranslation("settings");
  const language = highlightLanguage(i18n.language);
  return useRememberedHeight(`upgrade-notes.${part}`, `${language} ${from}...${to}`);
}

function NotesHeader({ headingId, ...range }: UpgradeRange & { headingId: string }) {
  const { t } = useTranslation("settings");
  const { loading, notes } = useNotes(range);
  const { measure, placeholder } = useNotesHeight("header", range);
  const released = notes?.releases[0]?.date;

  let heading = t("system.notesHeading");
  if (notes && (notes.releases.length > 1 || notes.status === "partial")) {
    const start = notes.status === "complete" ? notes.from : notes.coveredFrom;
    const count = notes.releases.length;
    heading = start
      ? t("system.notesRange", { from: start, count })
      : t("system.notesCount", { count });
  }

  return (
    <div
      ref={released ? measure : undefined}
      style={loading ? placeholder : undefined}
      className="flex shrink-0 flex-wrap items-baseline justify-between gap-x-3"
    >
      <h3 id={headingId} className="text-section text-foreground">
        {heading}
      </h3>
      {loading ? <ReleasedOnSkeleton /> : released ? <ReleasedOn date={released} /> : null}
    </div>
  );
}

function NotesBody(range: UpgradeRange) {
  const { t } = useTranslation("settings");
  const { loading, notes } = useNotes(range);
  const { measure, placeholder } = useNotesHeight("body", range);

  if (loading) return <NotesBodySkeleton style={placeholder} />;
  if (notes === null || notes.status === "failed") {
    return (
      <Fallback text={t("system.notesFailed")} url={notes?.releaseUrl ?? releasePage(range.to)} />
    );
  }
  if (notes.status === "missing") {
    return (
      <Fallback text={t("system.notesMissing", { version: range.to })} url={notes.releaseUrl} />
    );
  }
  return <Loaded notes={notes} measure={measure} />;
}

/** How far each highlight's last line runs. */
const LAST_LINES = ["w-1/4", "w-2/5", "w-1/3", "w-1/2", "w-1/4"];

function NotesBodySkeleton({ style }: { style: CSSProperties | undefined }) {
  const { t } = useTranslation("settings");
  return (
    <div
      role="status"
      aria-label={t("system.notesLoading")}
      style={style}
      className="flex shrink-0 flex-col gap-3"
    >
      {/* A remembered height shorter than five full highlights cuts the list, not the link. */}
      <ul
        aria-hidden
        className="flex min-h-0 list-disc flex-col gap-1 overflow-hidden pl-5 text-ui marker:text-muted"
      >
        {LAST_LINES.map((width, index) => (
          <li key={index} className="shrink-0">
            <InlineSkeleton className="h-4 w-full" />
            {/* On a phone most highlights wrap onto a third line. */}
            <InlineSkeleton className="h-4 w-full sm:hidden" />
            <InlineSkeleton className={cn("h-4", width)} />
          </li>
        ))}
      </ul>
      <Button asChild variant="link" size="sm" className="h-auto self-start px-0">
        <span>
          <TextSkeleton>{t("system.notesSeeFull")}</TextSkeleton>
        </span>
      </Button>
    </div>
  );
}

/** The release page, for when the server's answer did not arrive. */
function releasePage(version: string): string {
  return `https://github.com/rome-os/rome/releases/tag/v${version}`;
}

function formatReleaseDate(at: Date, language: string): string {
  return new Intl.DateTimeFormat(language, { dateStyle: "medium" }).format(at);
}

function ReleasedOn({ date }: { date: string }) {
  const { t, i18n } = useTranslation("settings");
  const at = new Date(date);
  if (Number.isNaN(at.getTime())) return null;
  return (
    <p className="text-aux text-muted-foreground">
      {t("system.notesReleased", { date: formatReleaseDate(at, i18n.language) })}
    </p>
  );
}

function ReleasedOnSkeleton() {
  const { t, i18n } = useTranslation("settings");
  return (
    <p className="text-aux">
      <TextSkeleton>
        {t("system.notesReleased", { date: formatReleaseDate(new Date(), i18n.language) })}
      </TextSkeleton>
    </p>
  );
}

function Fallback({ text, url }: { text: string; url: string }) {
  const { t } = useTranslation("settings");
  return (
    <div className="flex flex-col items-start gap-1">
      <p className="text-ui text-muted-foreground">{text}</p>
      <ExternalLink href={url}>{t("system.notesOnGitHub")}</ExternalLink>
    </div>
  );
}

/** The language highlights are shown in: Chinese for a Chinese UI, English otherwise. */
export function highlightLanguage(language: string | undefined): "en" | "zh" {
  return language?.toLowerCase().startsWith("zh") ? "zh" : "en";
}

function Loaded({
  notes,
  measure,
}: {
  notes: ReleaseNotesRange;
  measure: RefCallback<HTMLElement>;
}) {
  const { t, i18n } = useTranslation("settings");
  const [expanded, setExpanded] = useState(false);
  const multi = notes.releases.length > 1 || notes.status === "partial";
  const highlights = notes.highlights[highlightLanguage(i18n.language)];
  // One list. A highlight the owner may have to act on comes first, styled
  // like the rest.
  const ordered = [
    ...highlights.filter((highlight) => highlight.breaking),
    ...highlights.filter((highlight) => !highlight.breaking),
  ];
  const shown = expanded ? ordered : ordered.slice(0, COLLAPSED_ENTRIES);

  return (
    // The list opens collapsed, so only that height is worth remembering.
    <div ref={expanded ? undefined : measure} className="flex shrink-0 flex-col gap-3">
      {notes.status === "partial" ? (
        <p className="text-aux text-muted-foreground">
          {notes.coveredFrom
            ? t("system.notesPartial", { version: notes.coveredFrom })
            : t("system.notesPartialUnknown")}
        </p>
      ) : null}
      {shown.length > 0 ? <HighlightList highlights={shown} /> : null}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
        {ordered.length > COLLAPSED_ENTRIES ? (
          <Button
            variant="link"
            size="sm"
            className="h-auto px-0"
            aria-expanded={expanded}
            onClick={() => setExpanded((value) => !value)}
          >
            {expanded
              ? t("system.notesShowFewer")
              : t("system.notesShowAll", { count: ordered.length })}
          </Button>
        ) : null}
        {/* Releases without highlights add nothing above; this link covers them. */}
        <ExternalLink href={multi && notes.compareUrl ? notes.compareUrl : notes.releaseUrl}>
          {t("system.notesSeeFull")}
        </ExternalLink>
      </div>
    </div>
  );
}

function HighlightList({ highlights }: { highlights: ReleaseNotesRangeHighlight[] }) {
  return (
    <ul className="flex list-disc flex-col gap-1 pl-5 text-ui">
      {highlights.map((highlight) => (
        <li key={highlight.pr} className="[overflow-wrap:anywhere]">
          {highlight.text}
        </li>
      ))}
    </ul>
  );
}

function ExternalLink({ href, children }: { href: string; children: string }) {
  return (
    <Button asChild variant="link" size="sm" className="h-auto px-0">
      <a href={href} target="_blank" rel="noreferrer">
        {children}
      </a>
    </Button>
  );
}
