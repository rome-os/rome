import { useTranslation } from "react-i18next";
import type { Account, Setting } from "@/lib/connections-api";

const LINK_CLASS = "text-foreground underline underline-offset-2";

/** A setting's text, with the page it names linked where the text says it,
 *  or all of it linked when core names no page. */
export function SettingText({ setting }: { setting: Setting }) {
  const { text, page, url } = setting;
  if (!url) return <>{text}</>;
  const at = page ? text.indexOf(page) : -1;
  if (!page || at < 0) {
    return (
      <a href={url} target="_blank" rel="noreferrer" className={LINK_CLASS}>
        {text}
      </a>
    );
  }
  return (
    <>
      {text.slice(0, at)}
      <a href={url} target="_blank" rel="noreferrer" className={LINK_CLASS}>
        {page}
      </a>
      {text.slice(at + page.length)}
    </>
  );
}

/**
 * What core says the guardian can still do for an account on its platform:
 * the settings Rome cannot read there, and a QR code that opens a chat with
 * the account. Nothing when core says neither.
 */
export function AccountGuide({ account, kindName }: { account: Account; kindName: string }) {
  const { t } = useTranslation("settings");
  const settings = account.settingsToCheck ?? [];
  const chatLink = account.chatLink;
  if (settings.length === 0 && !chatLink) return null;
  return (
    <section className="space-y-4">
      {settings.length > 0 && (
        <div className="space-y-2">
          <h3 className="font-medium text-ui">
            {t("connections.accountGuide.settingsTitle", { kind: kindName })}
          </h3>
          <ul className="list-disc space-y-1 pl-5 text-ui">
            {settings.map((setting) => (
              <li key={setting.id} className="wrap-anywhere">
                <SettingText setting={setting} />
              </li>
            ))}
          </ul>
        </div>
      )}
      {chatLink?.qr ? (
        <div className="flex items-center gap-4 rounded-8 bg-muted p-3">
          {/* The code is also the link, for a guardian on the phone that has
              the app, who cannot scan their own screen. */}
          <a href={chatLink.url} target="_blank" rel="noreferrer" className="shrink-0">
            <img
              src={chatLink.qr}
              alt={t("connections.accountGuide.chatLinkOpen")}
              className="size-24 rounded-4 bg-white p-1"
            />
          </a>
          <p className="text-ui">{t("connections.accountGuide.chatLinkScan")}</p>
        </div>
      ) : chatLink ? (
        <a href={chatLink.url} target="_blank" rel="noreferrer" className={`${LINK_CLASS} text-ui`}>
          {t("connections.accountGuide.chatLinkOpen")}
        </a>
      ) : null}
    </section>
  );
}
