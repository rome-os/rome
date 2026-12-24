import type { Meta, StoryObj } from "storybook-react-rsbuild";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import "../src/i18n";
import { ServicePane } from "../src/components/connections/service-page";
import { accountOf, kindOf } from "../src/test/kinds";

const meta = {
  title: "Dev/Connections/Service page",
  component: ServicePane,
  parameters: { layout: "padded" },
  args: {
    connections: [],
    onClose: () => undefined,
    onOpen: () => undefined,
    onOpenAccount: () => undefined,
    onRefresh: () => undefined,
    onFlash: () => undefined,
  },
  argTypes: {
    view: { control: false },
    connections: { control: false },
    notice: { control: false },
    onClose: { control: false },
    onOpen: { control: false },
    onOpenAccount: { control: false },
    onRefresh: { control: false },
    onFlash: { control: false },
  },
  decorators: [
    (Story) => (
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <Story />
        </MemoryRouter>
      </QueryClientProvider>
    ),
  ],
} satisfies Meta<typeof ServicePane>;

export default meta;
type Story = StoryObj<typeof meta>;

const expired = accountOf("work", {
  handle: "yu@acme.example",
  status: { state: "broken", reason: "access-refused" },
  reconnect: { start: "/api/connections/work/start" },
});
const working = accountOf("home", { handle: "yu.home@example.com" });

export const NotConnected: Story = {
  args: { view: { kind: kindOf("google"), account: null } },
};

export const OneAccount: Story = {
  args: { view: { kind: kindOf("google", { accounts: [working] }), account: null } },
};

export const SeveralAccounts: Story = {
  args: { view: { kind: kindOf("google", { accounts: [working, expired] }), account: null } },
};
