import type { Meta, StoryObj } from "storybook-react-rsbuild";
import { MemoryRouter } from "react-router-dom";
import "../src/i18n";
import { ConnectionDetailPane } from "../src/components/ConnectionDetail";
import type { ConnectionCard } from "../src/lib/connection-cards";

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
    },
  ],
  connect: { url: "/api/connections/discord/start", available: true, unavailableReason: null },
  route: "discord",
  agent: null,
  linkReported: false,
  link: "own_account",
  severalAccounts: false,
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
    },
  ],
};

const meta = {
  title: "Dev/Connections/Channel status",
  component: ConnectionDetailPane,
  parameters: { layout: "padded" },
  args: {
    backLabel: "Connections",
    composio: null,
    onClose: () => undefined,
    onRefresh: () => undefined,
    onFlash: () => undefined,
  },
  argTypes: {
    card: { control: false },
    composio: { control: false },
    onClose: { control: false },
    onRefresh: { control: false },
    onFlash: { control: false },
  },
  decorators: [
    (Story) => (
      <MemoryRouter>
        <Story />
      </MemoryRouter>
    ),
  ],
} satisfies Meta<typeof ConnectionDetailPane>;

export default meta;
type Story = StoryObj<typeof meta>;

export const NotConnected: Story = { args: { card: notConnected } };

export const Connected: Story = { args: { card: connected } };
