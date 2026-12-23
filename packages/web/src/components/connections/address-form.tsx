import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { Spinner } from "@rome-os/ui/spinner";
import { Button } from "@/components/ui/button";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";

/** Asks for the address of a service to add, or for the new one of a service
 *  reconnected. Core judges the address, so this form only needs one to be
 *  there, and a reconnect not even that. */
export function AddressForm({
  initial,
  host,
  change = false,
  busy,
  error,
  onSubmit,
  onCancel,
}: {
  /** The address to start from, such as one to correct. */
  initial: string;
  /** The host of the service reconnected. */
  host?: string;
  /** Moves the service on `host`, so the new address has to be given. Without
   *  it an empty one keeps the address there is. */
  change?: boolean;
  busy: boolean;
  error: string | null;
  onSubmit: (address: string) => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation("settings");
  const [address, setAddress] = useState(initial);
  const id = useId();
  const entered = address.trim();
  const ready = entered !== "" || (host !== undefined && !change);
  return (
    <form
      noValidate
      className="space-y-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (ready && !busy) onSubmit(entered);
      }}
    >
      <Field>
        <FieldLabel htmlFor={id}>
          {t(
            change
              ? "connections.addByUrl.changeLabel"
              : host
                ? "connections.addByUrl.newLabel"
                : "connections.addByUrl.label",
          )}
        </FieldLabel>
        {/* It can hold a key, so the browser is asked not to remember it. */}
        <Input
          id={id}
          type="url"
          autoFocus
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          placeholder={host ? `https://${host}/…` : "https://mcp.example.com/mcp"}
          value={address}
          aria-describedby={`${id}-help`}
          onChange={(event) => setAddress(event.target.value)}
        />
        <FieldDescription id={`${id}-help`}>
          {host && !change
            ? t("connections.addByUrl.keep", { host })
            : t("connections.addByUrl.help")}
        </FieldDescription>
      </Field>
      {error ? (
        <p role="alert" className="text-aux text-destructive-fg wrap-anywhere">
          {error}
        </p>
      ) : null}
      <div className="flex justify-end gap-2 pt-2">
        <Button type="button" variant="outline" onClick={onCancel} disabled={busy}>
          {t("common.cancel")}
        </Button>
        <Button type="submit" disabled={busy || !ready}>
          {busy && <Spinner data-icon="inline-start" label={t("common.connecting")} />}
          {t(
            change ? "connections.addByUrl.change" : host ? "channels.reconnect" : "common.connect",
          )}
        </Button>
      </div>
    </form>
  );
}
