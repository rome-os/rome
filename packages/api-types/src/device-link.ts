// A device the guardian names in a message to the Concierge, a plain Markdown
// link: `[@name](#rome-device=DEVICE_ID)` (docs/domains/chats.md#device-link).
// The dashboard and the phone apps draw it as a chip. The id is the one the
// `device:` actions take as their account.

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

/** A device picked in the message field, where it reads `@label`. */
export interface PickedDevice {
  id: string;
  label: string;
}

/**
 * The label a picked device gets in the field, which already names `picked`:
 * its name, or with a number when another device there has that name.
 */
export function deviceLabel(name: string, id: string, picked: readonly PickedDevice[]): string {
  // A bracket or a line break would end the link's text early.
  const base = name.replace(/[[\]]/g, "").replace(/\s+/g, " ").trim() || "Device";
  let label = base;
  for (let n = 2; picked.some((other) => other.id !== id && other.label === label); n++) {
    label = `${base} (${n})`;
  }
  return label;
}

/**
 * `text` with each `@label` of a picked device turned into its link. A label
 * that runs on into another word, such as one edited since, stays as text, and
 * so does an `@` inside a word, as in a mail address.
 */
export function linkPickedDevices(text: string, picked: readonly PickedDevice[]): string {
  if (picked.length === 0) return text;
  const ids = new Map(picked.map(({ id, label }) => [label, id]));
  // The longest label first, so `iPhone 17` is not read as `iPhone`.
  const labels = [...ids.keys()]
    .sort((a, b) => b.length - a.length)
    .map((label) => label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return text.replace(
    new RegExp(`(?<![A-Za-z0-9_])@(${labels.join("|")})(?![A-Za-z0-9_])`, "g"),
    (_match, label: string) =>
      `[@${label}](${DEVICE_LINK_HREF}${encodeURIComponent(ids.get(label)!)})`,
  );
}
