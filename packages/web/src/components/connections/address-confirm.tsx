import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { KeyRound, TriangleAlert } from "lucide-react";
import { Spinner } from "@rome-os/ui/spinner";
import { Button } from "@/components/ui/button";

/** Asks whether to connect the service at an address nobody vouches for, before
 *  Rome reaches it. The dialog's title names its host. */
export function AddressConfirm({
  busy,
  error,
  onConfirm,
  onCancel,
}: {
  busy: boolean;
  error: string | null;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation("settings");
  return (
    <div className="space-y-4">
      <ul className="space-y-3">
        <Fact icon={<KeyRound />}>{t("connections.addByUrl.access")}</Fact>
        <Fact icon={<TriangleAlert />}>{t("connections.addByUrl.trust")}</Fact>
      </ul>
      {error ? (
        <p role="alert" className="text-aux text-destructive-fg wrap-anywhere">
          {error}
        </p>
      ) : null}
      <div className="flex justify-end gap-2">
        <Button type="button" variant="outline" onClick={onCancel} disabled={busy}>
          {t("common.cancel")}
        </Button>
        <Button type="button" onClick={onConfirm} disabled={busy}>
          {busy && <Spinner data-icon="inline-start" label={t("common.connecting")} />}
          {t("common.connect")}
        </Button>
      </div>
    </div>
  );
}

function Fact({ icon, children }: { icon: ReactNode; children: ReactNode }) {
  return (
    <li className="flex items-start gap-3 text-ui text-foreground">
      <span className="mt-1 shrink-0 text-muted-foreground [&_svg]:size-4" aria-hidden>
        {icon}
      </span>
      {children}
    </li>
  );
}
