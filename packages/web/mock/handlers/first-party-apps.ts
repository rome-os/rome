// The first-party apps core installs at boot, as `GET /api/apps` lists them.
// Catalog scope: docs/dashboard-mock-mode.md.
import type { InstalledAppCard } from "@rome/api-types/apps";
// Imported from each app's tree rather than copied, so an icon change in
// rome_apps/ reaches the mock without a second edit.
import assistantIcon from "../../../../rome_apps/assistant/assets/icon.svg";
import browserAutomationIcon from "../../../../rome_apps/browser-automation/assets/icon.svg";
import codingIcon from "../../../../rome_apps/coding/assets/icon.svg";
import connectorIcon from "../../../../rome_apps/connector/assets/icon.svg";
import dreamIcon from "../../../../rome_apps/dream/assets/icon.svg";
import showcasesIcon from "../../../../rome_apps/showcases/src/assets/icon.svg";
import skillsIcon from "../../../../rome_apps/skills/assets/icon.svg";
import systemIcon from "../../../../rome_apps/system/assets/icon.svg";
import workflowStudioIcon from "../../../../rome_apps/workflow-studio/src/assets/icon.svg";

// One entry per rome_apps/<id>/ that has an app.yaml, which is the set
// `pnpm build:apps` packs into dist/first-party-artifacts/ and boot installs.
// Each field is copied from that app.yaml. `hasFrontend` mirrors whether the
// manifest declares `web:`. Core still lists an app without one (assistant),
// with no open link. `hideInLauncher` mirrors the manifest's top-level flag.
const definitions = [
  {
    id: "assistant",
    displayName: "Assistant",
    version: "0.1.6",
    description:
      'Turns "do this automatically" into a routine: a reminder, a scheduled job, or a reaction to an event such as a new email. Use it first for anything that should happen on its own, once or again and again.',
    hasFrontend: false,
    iconUrl: assistantIcon,
    hideInLauncher: true,
  },
  {
    id: "browser-automation",
    displayName: "Browser Automation",
    version: "0.2.1",
    description:
      "Works on websites through the agent's signed-in browser, with ready commands for Amazon, Google, Instagram, LinkedIn, X, YouTube, Xiaohongshu and more, and asks ChatGPT. Use it when a site has no API or needs the guardian's login.",
    hasFrontend: true,
    iconUrl: browserAutomationIcon,
    hideInLauncher: true,
  },
  {
    id: "coding",
    displayName: "Coding",
    version: "0.3.2",
    description:
      "The coding agent, the app_creation skill, and a frontend gallery of live UI mocks. Use app_creation when visuals are important, such as for apps, dashboards, games, and other Rome experiences that need a polished UI.",
    hasFrontend: true,
    iconUrl: codingIcon,
    hideInLauncher: true,
  },
  {
    id: "connector",
    displayName: "Connector",
    version: "0.14.0",
    description:
      "Connects outside services and works in them through their APIs: Google Calendar, Drive, Sheets, Docs and Slides, Google Ads, Dropbox, Linear, Discord, LinkedIn, Meta Ads, Supabase, Neon, HubSpot, Stripe, Freshdesk, Otter.ai. Gmail, Outlook, Slack, Notion, GitHub and Shopify have their own actions.",
    hasFrontend: true,
    iconUrl: connectorIcon,
    hideInLauncher: true,
  },
  {
    id: "dream",
    displayName: "Dream",
    version: "0.9.0",
    description:
      "Periodic self-review agent that updates memory from collected inbox mail, Rome chats and synced personal data",
    hasFrontend: true,
    iconUrl: dreamIcon,
    hideInLauncher: true,
  },
  {
    id: "showcases",
    displayName: "Showcases",
    version: "0.1.1",
    description: "Import, view, export, and share static Rome agent trace showcases.",
    hasFrontend: true,
    iconUrl: showcasesIcon,
  },
  {
    id: "skills",
    displayName: "Skills",
    version: "0.2.0",
    description:
      "Browse every skill installed on this Rome, start a chat that uses one (each skill is a slash command in webchat), and import or generate new skills with the import-skill skill.",
    hasFrontend: true,
    iconUrl: skillsIcon,
  },
  {
    id: "system",
    displayName: "System",
    version: "0.2.21",
    description:
      'Rome\'s own controls: messages on any channel, routines, chats, devices, connections, apps, the Rome App Store and image generation. Use it to send a message, find or install an app ("the store" is the Rome App Store), make an image, or find out why Rome is slow or something failed.',
    hasFrontend: true,
    iconUrl: systemIcon,
    hideInLauncher: true,
    // Core refuses to disable the system app, unlike every other first-party app.
    canToggle: false,
  },
  {
    id: "workflow-studio",
    displayName: "Workflows",
    version: "0.1.0",
    description:
      "Describe an automation in plain language; approve the short spec, and it's built into a runnable workflow in one conversation.",
    hasFrontend: true,
    iconUrl: workflowStudioIcon,
    hideInLauncher: true,
  },
];

// Boot installs these before the guardian can install anything, so the
// timestamp predates every recorded App Store install.
const bootedAt = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();

export const firstPartyApps: InstalledAppCard[] = definitions.map((app) => ({
  id: app.id,
  displayName: app.displayName,
  description: app.description,
  version: app.version,
  status: "active",
  phase: "installed",
  hasFrontend: app.hasFrontend,
  href: app.hasFrontend ? `/apps/${app.id}` : null,
  fullHref: app.hasFrontend ? `/full/apps/${app.id}` : null,
  capabilities: [],
  capabilityDetails: { agents: [], actions: [], skills: [], hooks: [] },
  isEnabled: true,
  canToggle: app.canToggle ?? true,
  canUninstall: false,
  // Core refuses to publish a boot-installed artifact, since it is Rome's own build.
  canPublish: false,
  accessMode: "private",
  isPublic: false,
  cloudAllowedEmails: [],
  canManagePublicAccess: app.hasFrontend,
  source: { mode: "bundle", path: `/opt/rome/dist/first-party-artifacts/${app.id}` },
  projectPath: null,
  origin: "builtin",
  iconUrl: app.iconUrl,
  hideInLauncher: app.hideInLauncher ?? false,
  isInLauncher: !app.hideInLauncher,
  canRemix: false,
  canPin: app.hasFrontend && !app.hideInLauncher,
  installedAt: bootedAt,
}));
