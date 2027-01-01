// A device the guardian names in a message to the Concierge, a plain Markdown
// link: `[@name](#rome-device=DEVICE_ID)` (docs/domains/chats.md#device-link).
// The dashboard and the phone apps draw it as a chip, in the message and in
// the message field. The id is the one the `device:` actions take as their
// account.

/** The start of the href of a link to a device, followed by the device's id. */
export const DEVICE_LINK_HREF = "#rome-device=";

/** The device a link names, or null for any other href and for an id that does not decode. */
export function deviceOfLink(href: string | undefined): string | null {
  if (!href?.startsWith(DEVICE_LINK_HREF)) return null;
  try {
    return decodeURIComponent(href.slice(DEVICE_LINK_HREF.length)) || null;
  } catch {
    return null;
  }
}

/** A device as a link names it. */
export interface LinkedDevice {
  id: string;
  name: string;
}

/** The link to a device. A bracket or a line break in its name would end the link's text early. */
export function deviceLink({ id, name }: LinkedDevice): string {
  const text = name.replace(/[[\]]/g, "").replace(/\s+/g, " ").trim() || "Device";
  return `[@${text}](${DEVICE_LINK_HREF}${encodeURIComponent(id)})`;
}

const LINK = /\[@([^[\]\n]+)\]\((#rome-device=[^()\s]+)\)/g;

/** `text` as its plain pieces and the devices its links name, in order. */
export function splitDeviceLinks(text: string): (string | LinkedDevice)[] {
  const parts: (string | LinkedDevice)[] = [];
  let end = 0;
  for (const match of text.matchAll(LINK)) {
    const id = deviceOfLink(match[2]);
    if (id === null) continue;
    if (match.index > end) parts.push(text.slice(end, match.index));
    parts.push({ id, name: match[1] });
    end = match.index + match[0].length;
  }
  if (end < text.length) parts.push(text.slice(end));
  return parts;
}

/** `text` as it is sent. Markdown reads a `!` right before a link as an image, so a space parts them. */
export function sentDeviceLinks(text: string): string {
  return text.replace(/!(?=\[@[^[\]\n]+\]\(#rome-device=[^()\s]+\))/g, "! ");
}

/** `text` with each device link as `@name`: what a copy holds, and what pasted text becomes. */
export function plainDeviceLinks(text: string): string {
  return splitDeviceLinks(text)
    .map((part) => (typeof part === "string" ? part : `@${part.name}`))
    .join("");
}
