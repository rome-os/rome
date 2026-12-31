// A device named in a message, drawn as a chip (docs/domains/chats.md#device-link):
// an icon and the device's name, in the inline code's tint. It opens nothing.
// The name is the one the device had when it was picked.

import { MonitorSmartphone } from "lucide-react";

export function DeviceLink({ id, text }: { id: string; text: string }) {
  return (
    <span data-device-link={id}>
      <MonitorSmartphone aria-hidden data-device-link-mark />
      <span data-device-link-name>
        {/* Takes no room, and a copy of the message still reads `@name`. */}
        <span data-device-link-at>@</span>
        {text.replace(/^@/, "")}
      </span>
    </span>
  );
}
