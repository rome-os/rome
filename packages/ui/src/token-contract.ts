const SHADCN_COMPATIBILITY_TOKENS = [
  // Neutral hover/selected state for shadcn-derived primitives.
  "--accent",
  "--accent-foreground",
] as const;

const HOST_REMAP_TARGETS = [
  // The host points `--foreground` at this inside a sent chat bubble
  // (`.rome-bubble-sent` in the dashboard's globals.css), so it has to resolve
  // wherever `--foreground` is read. No app paints with it.
  "--chat-sent-foreground",
] as const;

/** Custom properties an app bundle inherits from the Rome host. */
export const INHERITED_TOKENS = [
  ...SHADCN_COMPATIBILITY_TOKENS,
  ...HOST_REMAP_TARGETS,
  "--app-canvas",
  "--background",
  "--border",
  "--border-strong",
  "--border-subtle",
  "--brand",
  "--brand-fg",
  "--destructive",
  "--destructive-bg",
  "--destructive-border",
  "--destructive-fg",
  "--foreground",
  "--info",
  "--info-bg",
  "--info-border",
  "--info-fg",
  "--input",
  "--muted",
  "--muted-foreground",
  "--overlay",
  "--primary",
  "--primary-foreground",
  "--primary-hover",
  "--ring",
  "--rome-shadow-1",
  "--rome-shadow-10",
  "--rome-shadow-25",
  "--rome-shadow-4",
  "--secondary",
  "--secondary-foreground",
  "--subtle-foreground",
  "--success",
  "--success-bg",
  "--success-border",
  "--success-fg",
  "--surface",
  "--surface-elevated",
  "--surface-foreground",
  "--surface-hover",
  "--surface-muted",
  "--surface-muted-foreground",
  "--warning",
  "--warning-bg",
  "--warning-border",
  "--warning-fg",
] as const;
