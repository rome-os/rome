import {
  type KeyboardEvent,
  type RefObject,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { flushSync } from "react-dom";
import { inDeviceOrder, type NodeDevice, withThisDevice } from "@rome-os/node-ui";
import { deviceLink } from "@rome/api-types/device-link";
import { useTranslation } from "react-i18next";
import { useDevicesQuery } from "@/hooks/use-devices-query";
import { useMediaQuery } from "@/hooks/use-media-query";
import { useThisDevice } from "@/hooks/use-this-device";
import { type DeviceBlocks, holdsDeviceRun } from "@/lib/device-blocks";
import { PHONE_WIDE } from "@/lib/media-query";
import { replaceAsTyped } from "./composer-field";
import type { PickerToken } from "./use-token-picker";

/**
 * The `@` the cursor is typing a device's name after: on the cursor's line,
 * not inside a word, as in a mail address, or after a slash, as in a scoped
 * skill or a web address. A name can hold spaces, and text around it needs
 * none, as in Chinese. Null after a device already picked.
 */
export function findDeviceToken(value: string, cursor: number): PickerToken | null {
  const line = value.lastIndexOf("\n", cursor - 1) + 1;
  const start = value.lastIndexOf("@", cursor - 1);
  if (cursor === 0 || start < line) return null;
  if (start > 0 && /[A-Za-z0-9_/]/.test(value[start - 1])) return null;
  const query = value.slice(start + 1, cursor);
  if (/^\s/.test(query) || holdsDeviceRun(query)) return null;
  return { start, query };
}

/**
 * The guardian's devices an `@` offers, read as the Devices page reads them.
 * Picking one puts it in the field as a block (`useDeviceBlocks`), in place of
 * the `@` and what follows it.
 *
 * A wide screen shows a menu above the field, which keeps the focus. It opens
 * only while a device's name holds what follows the `@`, so any other `@`
 * types on as text and Enter still sends. A phone shows a page over the chat,
 * which only a just typed `@` opens.
 */
export function useDeviceMention({
  textareaRef,
  blocks,
  value,
  enabled,
}: {
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  blocks: DeviceBlocks;
  /** What the field holds. */
  value: string;
  /** While false, nothing opens. */
  enabled: boolean;
}) {
  const { i18n } = useTranslation();
  const page = useMediaQuery(PHONE_WIDE);
  const [found, setToken] = useState<PickerToken | null>(null);
  // Where Escape or a click outside closed the menu: that `@` stays text.
  const [dismissed, setDismissed] = useState<number | null>(null);
  const token = enabled && found?.start !== dismissed ? found : null;
  const { devices } = useDevicesQuery({ enabled: token !== null });
  const thisDevice = useThisDevice();

  // The order stays while the devices show, so one that connects meanwhile
  // never moves another under the finger.
  const order = useRef<string[] | null>(null);
  const listed =
    token && devices && thisDevice !== undefined ? withThisDevice(devices, thisDevice) : null;
  if (token === null) order.current = null;
  else if (listed) {
    order.current ??= inDeviceOrder(listed, thisDevice, i18n.language).map(({ id }) => id);
  }
  const place = (id: string) => {
    const index = order.current?.indexOf(id) ?? -1;
    return index === -1 ? Number.POSITIVE_INFINITY : index;
  };
  const query = token?.query.toLowerCase() ?? "";
  const shown = (listed ?? [])
    .filter(({ name }) => name.toLowerCase().includes(query))
    .sort((a, b) => (place(a.id) === place(b.id) ? 0 : place(a.id) - place(b.id)));
  const open = shown.length > 0;

  const [highlighted, setHighlighted] = useState(0);
  useEffect(() => setHighlighted(0), [query, open]);
  const index = Math.min(highlighted, shown.length - 1);

  /** Call after every change of the value, with `typed`, or of the cursor. */
  const update = useCallback(
    (text: string, cursor: number, typed = false) => {
      let next = findDeviceToken(text, cursor);
      if (page && next?.query) next = null;
      setToken((current) => {
        if (current?.start === next?.start && current?.query === next?.query) return current;
        return page && !typed ? null : next;
      });
      if (next === null || page) setDismissed(null);
    },
    [page],
  );
  // A send empties the field without an edit: devices still being read must not open for its `@`.
  useEffect(() => {
    if (!value) setToken(null);
  }, [value]);
  const close = useCallback(() => setDismissed(found?.start ?? null), [found]);

  // Closes the devices and gives the field the focus back. In one step with the
  // tap, or a phone would not show its keyboard.
  const leave = () => {
    flushSync(() => setToken(null));
    textareaRef.current?.focus();
  };

  const accept = (device: NodeDevice) => {
    const el = textareaRef.current;
    if (!token || !el) return;
    leave();
    const end = token.start + 1 + token.query.length;
    const space = /^\s/.test(el.value.slice(end)) ? "" : " ";
    replaceAsTyped(el, token.start, end, blocks.show(deviceLink(device)) + space);
  };

  /** Returns true when the menu handled the key, so the caller stops. */
  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): boolean => {
    if (!open || page) return false;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      const step = event.key === "ArrowDown" ? 1 : shown.length - 1;
      setHighlighted((index + step) % shown.length);
    } else if ((event.key === "Enter" && !event.shiftKey) || event.key === "Tab") {
      accept(shown[index]);
    } else if (event.key === "Escape") {
      close();
    } else {
      return false;
    }
    event.preventDefault();
    return true;
  };

  return {
    open,
    page,
    devices: shown,
    index,
    setHighlighted,
    thisDeviceId: thisDevice?.id ?? null,
    update,
    close,
    leave,
    accept,
    handleKeyDown,
  };
}
