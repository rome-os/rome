import type { Meta, StoryObj } from "storybook-react-rsbuild";
import "../src/i18n";
import { ConnectionBrandBadge } from "../src/components/brand-icons/connection-badges";
import { Button } from "../src/components/ui/button";
import { AvailableToAddLabel, ConnectionSlotCard } from "../src/components/connection-slot-card";
import type { ConnectionSlot } from "../src/lib/connection-cards";
import { accountAbout, kindAbout } from "@rome/api-types/connection-about";

const telegramBot: ConnectionSlot = {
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
  about: kindAbout("telegram", "en"),
};

const telegramSession: ConnectionSlot = {
  key: "bot",
  connectionId: null,
  grant: "session",
  state: null,
  status: null,
  display: null,
  identity: null,
  activeSetupCid: null,
  link: "delegate",
  about: kindAbout("telegram_user", "en"),
};

const meta = {
  title: "Dev/Connections/Slot card",
  component: ConnectionSlotCard,
  parameters: { layout: "padded" },
  argTypes: {
    service: { control: false },
    slot: { control: false },
    state: { control: false },
    role: { control: false },
    icon: { control: false },
    identityTitle: { control: false },
    connectedSubtitle: { control: false },
    action: { control: false },
    children: { control: false },
  },
} satisfies Meta<typeof ConnectionSlotCard>;

export default meta;
type Story = StoryObj<typeof meta>;

export const UnconnectedBot: Story = {
  args: {
    service: "telegram",
    slot: telegramBot,
    state: "unconnected",
    role: "primary",
    icon: <ConnectionBrandBadge connection="telegram" />,
    children: <Button>Connect</Button>,
  },
};

export const ConnectedBot: Story = {
  args: {
    service: "telegram",
    slot: {
      ...telegramBot,
      connectionId: "storybook-telegram",
      state: "working",
      status: { state: "working" },
      identity: "@rome_bot",
      about: accountAbout("telegram", { name: "@rome_bot", handle: null }, "en"),
    },
    state: "connected",
    role: "primary",
    icon: <ConnectionBrandBadge connection="telegram" />,
    identityTitle: "@rome_bot",
    action: (
      <Button variant="destructive" size="sm">
        Disconnect
      </Button>
    ),
  },
};

export const AddSession: Story = {
  render: (args) => (
    <div className="space-y-2">
      <AvailableToAddLabel />
      <ConnectionSlotCard {...args} />
    </div>
  ),
  args: {
    service: "telegram_user",
    slot: telegramSession,
    state: "unconnected",
    role: "secondary",
    icon: <ConnectionBrandBadge connection="telegram" />,
    children: (
      <Button variant="outline" size="sm">
        Add session
      </Button>
    ),
  },
};
