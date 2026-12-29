import { z } from "zod";

// Shared app lifecycle wire contracts. App lifecycle: docs/architecture/app-lifecycle.md.

/**
 * Installs from an editable workspace. The daemon builds it, packs it into
 * `<path>/.rome/artifact`, and installs the artifact.
 */
export const SourceDirSourceSchema = z.object({
  mode: z.literal("source"),
  path: z.string().min(1),
});

/**
 * Installs a packed artifact as-is. The path must not point to a source
 * workspace; the daemon does not build, snapshot, or select an `appRoot`.
 */
export const BundleSourceSchema = z.object({
  mode: z.literal("bundle"),
  path: z.string().min(1),
});

export const AppstoreSourceSchema = z.object({
  mode: z.literal("appstore"),
  listingId: z.string().min(1),
  version: z.string().min(1),
  /** May be omitted on the first fetch; the daemon resolves and pins the authoritative digest. */
  contentHash: z
    .string()
    .regex(/^[a-f0-9]{64}$/i, "contentHash must be 64-char hex sha256")
    .optional(),
});

export const SpecSourceSchema = z.discriminatedUnion("mode", [
  SourceDirSourceSchema,
  BundleSourceSchema,
  AppstoreSourceSchema,
]);

export type SourceDirSource = z.infer<typeof SourceDirSourceSchema>;
export type BundleSource = z.infer<typeof BundleSourceSchema>;
export type AppstoreSource = z.infer<typeof AppstoreSourceSchema>;
export type SpecSource = z.infer<typeof SpecSourceSchema>;

/** A Store intent identifies an exact version, never a moving latest release. */
export type AppRemixStoreIntent = {
  listingId: string;
  version: string;
};

export type AppRemixStorePin = AppRemixStoreIntent & {
  contentHash: string;
};

export type AppRemixSource =
  | { appId: string; expectedSource?: AppRemixStorePin }
  | AppRemixStorePin;

export const PERSISTED_APP_STATES = ["installed", "failed", "broken"] as const;

export const APP_VIEW_STATES = [...PERSISTED_APP_STATES, "installing", "uninstalling"] as const;
export type AppViewState = (typeof APP_VIEW_STATES)[number];

export type RomeAppRuntimeStatus = "active" | "disabled" | "failed";
export type AppAccessMode = "private" | "public" | "cloud-email";

/** Provenance only; callers must use the capability fields for authorization. */
export type AppOrigin = "builtin" | "appstore" | "local";

export interface AppArtifactSummary {
  name: string;
  description: string;
  /** Diagnostic for a declared artifact that failed to load. Consumers must surface it. */
  loadError?: string;
}

export interface AppArtifactDetails {
  agents: AppArtifactSummary[];
  actions: AppArtifactSummary[];
  skills: AppArtifactSummary[];
  hooks: AppArtifactSummary[];
}

/** Non-binding routing hint from an app manifest. Channel contract: docs/architecture/channels.md. */
export interface SuggestedChannelBinding {
  channel: "discord" | "telegram" | "whatsapp" | "wechat" | "webchat" | "feishu";
  agent: string;
  reason?: string;
}

export interface AppSpec {
  source: SpecSource;
  enabled: boolean;
}

export interface InstalledAppCard {
  id: string;
  version: string;
  description: string;
  displayName: string;
  status: RomeAppRuntimeStatus;
  phase: AppViewState;
  error?: string;
  hasFrontend: boolean;
  href: string | null;
  fullHref: string | null;
  /** The app declares `web.shareTarget`, so it can open with text shared to it. Missing means false. */
  acceptsSharedText?: boolean;
  capabilities: string[];
  capabilityDetails: AppArtifactDetails;
  isEnabled: boolean;
  canToggle: boolean;
  canUninstall: boolean;
  /** Projection of the installed app.yaml flag. Missing means false. */
  includeSource?: boolean;
  /** Projection of the installed app.yaml flag. Missing means false. Read `isInLauncher` instead. */
  hideInLauncher?: boolean;
  /**
   * The app shows on the launcher of whoever asked: the Apps page, the sidebar,
   * search and the app picker. The iOS app meets instances that predate the field.
   */
  isInLauncher: boolean;
  /** The app menu offers Remix. */
  canRemix: boolean;
  /** The app menu offers Pin or Unpin. */
  canPin: boolean;
  /** UI capability hint only; the publish endpoint still enforces store policy. */
  canPublish: boolean;
  accessMode: AppAccessMode;
  isPublic: boolean;
  cloudAllowedEmails: string[];
  /**
   * Visitors may chat about the app while it is shared
   * (docs/domains/chats.md#visitor-chat). Kept while it is private. Missing means false.
   */
  visitorChat?: boolean;
  canManagePublicAccess: boolean;
  /** Authoritative installed source, suitable for a re-install or upgrade request. */
  source: SpecSource;
  /**
   * Project-root-relative path of the app's editable source workspace. This is
   * present only when the installed source is a workspace inside Rome's
   * projects tree, and can be passed directly to the new-chat flow.
   */
  projectPath: string | null;
  origin: AppOrigin;
  /**
   * When the app first installed, ISO-8601. `null` for installs that predate
   * the field. Optional on the wire; consumers must default to `null`.
   */
  installedAt?: string | null;
  /** Root-relative icon URL, or `null` when the manifest declares no icon. */
  iconUrl: string | null;
  /**
   * The icon's glyph alone, black on nothing, for a client to tint, as a chat
   * list row does. Missing when the app has no icon or the instance predates it.
   */
  markUrl?: string;
  /** Optional on the wire; consumers must default to `[]`. */
  suggestedChannelBindings?: SuggestedChannelBinding[];
}

/**
 * One entry of the dashboard sidebar: an installed app, or one of the
 * dashboard's own pages, named as the dashboard names it.
 */
export interface SidebarPin {
  type: "app" | "builtin";
  id: string;
}

/**
 * Answer of `GET /api/sidebar`, and of `PUT` and `DELETE
 * /api/sidebar/pins/:type/:id` after the write: the sidebar's pins, in order.
 */
export interface SidebarResponse {
  pins: SidebarPin[];
}

export interface AppListResponse {
  apps: InstalledAppCard[];
}

/**
 * Returns the packed root README. `readme` is `null` when it is absent or the
 * installed app is unresolved; an unknown app is an error.
 */
export interface AppReadmeResponse {
  appId: string;
  readme: string | null;
}

export interface AppDetailResponse {
  spec: AppSpec;
  phase: AppViewState;
  error?: string;
}

export interface AppInstallResponse extends AppDetailResponse {
  appId: string;
  /** What the author of a `source` install should improve. None of it stops the install. */
  warnings?: string[];
}

/**
 * Successful App Store publish result. `claimed` reports whether this request
 * claimed the listing handle for the account.
 */
export interface AppPublishResponse {
  appId: string;
  listing: { id: string; handle: string; slug: string };
  version: {
    version: string;
    contentHash: string;
    sizeBytes: number;
    sourceAvailable: boolean;
  };
  claimed: boolean;
}
