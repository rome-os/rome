import { type RefObject, useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { Spinner } from "@rome-os/ui/spinner";
import { Button } from "@/components/ui/button";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";

/** What the guardian says of a service that Rome does not list. */
export interface GivenService {
  name: string;
  /** It can hold a key. */
  address: string;
}

/** Asks for the new address of a service that moved, or with `adds` for the name and
 *  the address of a new one. Core judges both, so this form only needs them to be
 *  there. */
export function AddressForm({
  inputRef,
  adds,
  initial = { name: "", address: "" },
  host,
  busy,
  error,
  onSubmit,
  onCancel,
}: {
  /** The first field. */
  inputRef: RefObject<HTMLInputElement | null>;
  adds: boolean;
  /** What to start from, such as an address to correct. */
  initial?: GivenService;
  /** The host the service moves from. */
  host?: string;
  busy: boolean;
  error: string | null;
  onSubmit: (given: GivenService) => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation("settings");
  const [name, setName] = useState(initial.name);
  const [address, setAddress] = useState(initial.address);
  const id = useId();
  const given = { name: name.trim(), address: address.trim() };
  const complete = given.address !== "" && (!adds || given.name !== "");
  return (
    <form
      noValidate
      className="space-y-4"
      onSubmit={(event) => {
        event.preventDefault();
        if (complete && !busy) onSubmit(given);
      }}
    >
      {adds ? (
        <Field>
          <FieldLabel htmlFor={`${id}-name`}>{t("connections.addByUrl.nameLabel")}</FieldLabel>
          <Input
            ref={inputRef}
            id={`${id}-name`}
            autoFocus
            autoComplete="off"
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
        </Field>
      ) : null}
      <Field>
        <FieldLabel htmlFor={id}>
          {t(adds ? "connections.addByUrl.urlLabel" : "connections.addByUrl.changeLabel")}
        </FieldLabel>
        {/* It can hold a key, so the browser is asked not to remember it. */}
        <Input
          ref={adds ? undefined : inputRef}
          id={id}
          type="url"
          autoFocus={!adds}
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          placeholder={host ? `https://${host}/…` : "https://mcp.example.com/mcp"}
          value={address}
          aria-describedby={`${id}-help ${id}-trust`}
          onChange={(event) => setAddress(event.target.value)}
        />
        <FieldDescription id={`${id}-help`}>{t("connections.addByUrl.help")}</FieldDescription>
        <FieldDescription id={`${id}-trust`}>{t("connections.addByUrl.trust")}</FieldDescription>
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
        <Button type="submit" disabled={busy || !complete}>
          {busy && <Spinner data-icon="inline-start" label={t("common.connecting")} />}
          {t(adds ? "common.connect" : "connections.addByUrl.change")}
        </Button>
      </div>
    </form>
  );
}
