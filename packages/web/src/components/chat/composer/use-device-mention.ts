import {
  type KeyboardEvent,
  type RefObject,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { inDeviceOrder, type NodeDevice } from "@rome-os/node-ui";
import { deviceLabel, type PickedDevice } from "@rome/api-types/device-link";
import { useTranslation } from "react-i18next";
import { useDevicesQuery } from "@/hooks/use-devices-query";
import { useThisDevice } from "@/hooks/use-this-device";
import type { PickerToken } from "./use-token-picker";

/**
 * The `@` the cursor is typing a device's name after: on the cursor's line,
 * not inside a word, as in a mail address. A name can hold spaces, and text
 * around it needs none, as in Chinese. Null in and after a name already picked,
 * so text typed on after `@Mac` never reads as the start of `Mac mini`.
 */
export function findDeviceToken(
  value: string,
  cursor: number,
  picked: readonly PickedDevice[],
): PickerToken | null {
  const line = value.lastIndexOf("\n", cursor - 1) + 1;
  const start = value.lastIndexOf("@", cursor - 1);
  if (cursor === 0 || start < line) return null;
  if (start > 0 && /[A-Za-z0-9_]/.test(value[start - 1])) return null;
  const query = value.slice(start + 1, cursor);
  const named = ({ label }: PickedDevice) =>
    query.startsWith(label) && !/[A-Za-z0-9_]/.test(query[label.length] ?? "");
  if (/^\s/.test(query) || picked.some(named)) return null;
  return { start, query };
}

/**
 * The `@` menu of the guardian's devices, read as the Devices page reads them.
 * It opens only while a device's name holds what follows the `@`, so any other
 * `@` types on as text and Enter still sends. A picked device reads `@name`
 * in the field, and `linkPickedDevices` turns it into its link on send.
 */
export function useDeviceMention({
  textareaRef,
  value,
  setValue,
  picked,
  setPicked,
  enabled,
}: {
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  value: string;
  setValue: (value: string) => void;
  picked: PickedDevice[];
  setPicked: (picked: PickedDevice[]) => void;
  /** While false, the menu stays closed. */
  enabled: boolean;
}) {
  const { i18n } = useTranslation();
  const [found, setToken] = useState<PickerToken | null>(null);
  // Where Escape or a click outside closed the menu: that `@` stays text.
  const [dismissed, setDismissed] = useState<number | null>(null);
  const token = enabled && found?.start !== dismissed ? found : null;
  const { devices } = useDevicesQuery({ enabled: token !== null });
  const thisDevice = useThisDevice();

  // The order stays while the menu is open, so a device that connects
  // meanwhile never moves another under the finger.
  const order = useRef<string[] | null>(null);
  if (token === null) order.current = null;
  else if (devices && thisDevice !== undefined) {
    order.current ??= inDeviceOrder(devices, thisDevice, i18n.language).map(({ id }) => id);
  }
  const place = (id: string) => {
    const index = order.current?.indexOf(id) ?? -1;
    return index === -1 ? Number.POSITIVE_INFINITY : index;
  };
  const query = token?.query.toLowerCase() ?? "";
  const shown: NodeDevice[] =
    order.current && devices
      ? devices
          .filter(({ name }) => name.toLowerCase().includes(query))
          .sort((a, b) => (place(a.id) === place(b.id) ? 0 : place(a.id) - place(b.id)))
      : [];
  const open = shown.length > 0;

  const [highlighted, setHighlighted] = useState(0);
  useEffect(() => setHighlighted(0), [query, open]);
  const index = Math.min(highlighted, shown.length - 1);

  /** Call after every change of the value or the cursor. */
  const update = useCallback(
    (text: string, cursor: number) => {
      const next = findDeviceToken(text, cursor, picked);
      setToken((current) =>
        current?.start === next?.start && current?.query === next?.query ? current : next,
      );
      if (next === null) setDismissed(null);
    },
    [picked],
  );
  const close = useCallback(() => setDismissed(found?.start ?? null), [found]);

  const accept = (device: NodeDevice) => {
    if (!token) return;
    // Devices whose names are gone from the text free theirs.
    const kept = picked.filter(({ label }) => value.includes(`@${label}`));
    const label = deviceLabel(device.name, device.id, kept);
    setPicked([...kept.filter((other) => other.label !== label), { id: device.id, label }]);
    const after = value.slice(token.start + 1 + token.query.length);
    const before = `${value.slice(0, token.start)}@${label}${/^\s/.test(after) ? "" : " "}`;
    setValue(before + after);
    setToken(null);
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(before.length, before.length);
    });
  };

  /** Returns true when the menu handled the key, so the caller stops. */
  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): boolean => {
    if (!open) return false;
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
    devices: shown,
    index,
    setHighlighted,
    thisDeviceId: thisDevice?.id ?? null,
    update,
    close,
    accept,
    handleKeyDown,
  };
}
