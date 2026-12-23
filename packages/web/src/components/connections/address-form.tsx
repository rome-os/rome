import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { Spinner } from "@rome-os/ui/spinner";
import { Button } from "@/components/ui/button";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";

/** Asks for the address of a service to add. Core judges the address, so this
 *  form only needs one to be there. */
export function AddressForm({
  initial,
  busy,
  error,
  onSubmit,
  onCancel,
}: {
  /** The address to start from, such as one to correct. */
  initial: string;
  busy: boolean;
  error: string | null;
  onSubmit: (address: string) => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation("settings");
  const [address, setAddress] = useState(initial);
  const id = useId();
  const entered = address.trim();
  return (
    <form
      noValidate
      className="space-y-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (entered && !busy) onSubmit(entered);
      }}
    >
      <Field>
        <FieldLabel htmlFor={id}>{t("connections.addByUrl.label")}</FieldLabel>
        {/* It can hold a key, so the browser is asked not to remember it. */}
        <Input
          id={id}
          type="url"
          autoFocus
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          placeholder="https://mcp.example.com/mcp"
          value={address}
          aria-describedby={`${id}-help`}
          onChange={(event) => setAddress(event.target.value)}
        />
        <FieldDescription id={`${id}-help`}>{t("connections.addByUrl.help")}</FieldDescription>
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
        <Button type="submit" disabled={busy || !entered}>
          {busy && <Spinner data-icon="inline-start" label={t("common.connecting")} />}
          {t("common.connect")}
        </Button>
      </div>
    </form>
  );
}
