import type { Meta, StoryObj } from "storybook-react-rsbuild";
import { MemoryRouter } from "react-router-dom";
import "../src/i18n";
import { ConnectionBrandBadge } from "../src/components/brand-icons/connection-badges";
import { ConnectionDetailBody } from "../src/components/ConnectionDetail";
import { ConnectionHeaderStatus } from "../src/components/connections/connection-header-status";
import { DetailPane } from "../src/components/connections/detail-pane";
import type { ConnectionCard } from "../src/lib/connection-cards";
import { accountAbout, kindAbout } from "@rome/api-types/connection-about";

const notConnected: ConnectionCard = {
  service: "discord",
  kindLabel: "Discord (legacy)",
  label: "Discord (legacy)",
  kind: "channel",
  slots: [
    {
      key: "bot",
      connectionId: null,
      grant: "bot",
      state: null,
      status: null,
      display: null,
      identity: null,
      activeSetupCid: null,
      link: "own_account",
      // What core says the kind does, as `GET /api/connections` answers it.
      about: kindAbout("discord", "en"),
    },
  ],
  connect: { url: "/api/connections/discord/start", available: true, unavailableReason: null },
  route: "discord",
  agent: null,
  linkReported: false,
  link: "own_account",
};

const connected: ConnectionCard = {
  ...notConnected,
  slots: [
    {
      ...notConnected.slots[0],
      connectionId: "storybook-discord",
      state: "working",
      status: { state: "working" },
      identity: "Rome Bot",
      about: accountAbout("discord", { name: "Rome Bot", handle: null }, "en"),
    },
  ],
};

const meta = {
  title: "Dev/Connections/Channel status",
  component: ConnectionDetailBody,
  parameters: { layout: "padded" },
  args: {
    onRefresh: () => undefined,
    onFlash: () => undefined,
  },
  argTypes: {
    card: { control: false },
    onRefresh: { control: false },
    onFlash: { control: false },
  },
  // The pane the detail opens in, with the status the kind reports.
  render: (args) => (
    <DetailPane
      label={args.card.label}
      backLabel="Connections"
      onClose={() => undefined}
      mark={<ConnectionBrandBadge connection={args.card.service} />}
      status={<ConnectionHeaderStatus status={args.card.slots[0]?.status ?? null} />}
    >
      <ConnectionDetailBody {...args} />
    </DetailPane>
  ),
  // No core runs here: the Connect button's read of an attempt running at its
  // start path answers that none runs, without a request.
  beforeEach: () => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) =>
      (init?.method ?? "GET") === "GET" && String(input).endsWith("/start")
        ? Response.json({ cid: null })
        : realFetch(input, init)) as typeof fetch;
    return () => {
      globalThis.fetch = realFetch;
    };
  },
  decorators: [
    (Story) => (
      <MemoryRouter>
        <Story />
      </MemoryRouter>
    ),
  ],
} satisfies Meta<typeof ConnectionDetailBody>;

export default meta;
type Story = StoryObj<typeof meta>;

export const NotConnected: Story = { args: { card: notConnected } };

export const Connected: Story = { args: { card: connected } };
