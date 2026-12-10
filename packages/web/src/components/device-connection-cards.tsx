import { ArrowUpRight, Plus } from "lucide-react";
import type { ComponentType, SVGProps } from "react";
import { useTranslation } from "react-i18next";
import {
  AndroidIcon,
  AppleIcon,
  LinuxIcon,
  WindowsIcon,
} from "@/components/brand-icons/platform-icons";
import { SettingsGroup } from "@/components/settings-group";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";

const DOWNLOAD_URL = "https://romeos.cc/download";
const ROME_NODE_DOCS_URL = "https://romeos.cc/docs/rome/rome-node";

interface Platform {
  /** A brand name, the same in every language. */
  name: string;
  icon: ComponentType<SVGProps<SVGSVGElement>>;
  /** Where linking a device of this platform starts. Null while Rome has no way yet. */
  href: string | null;
}

const platforms: Platform[] = [
  { name: "macOS", icon: AppleIcon, href: DOWNLOAD_URL },
  { name: "iOS", icon: AppleIcon, href: DOWNLOAD_URL },
  { name: "Linux", icon: LinuxIcon, href: ROME_NODE_DOCS_URL },
  { name: "Windows", icon: WindowsIcon, href: null },
  { name: "Android", icon: AndroidIcon, href: null },
];

function PlatformCard({ platform }: { platform: Platform }) {
  const { t } = useTranslation("settings", { keyPrefix: "devices.setup" });
  const Icon = platform.icon;
  const body = (
    <>
      <span
        aria-hidden
        className={cn(
          "inline-flex size-9 shrink-0 items-center justify-center rounded-8 border border-border bg-surface-muted text-foreground",
          !platform.href && "opacity-50",
        )}
      >
        <Icon className="size-4" />
      </span>
      <span
        className={cn(
          "min-w-0 flex-1 truncate text-ui font-medium",
          platform.href ? "text-foreground" : "text-muted-foreground",
        )}
      >
        {platform.name}
      </span>
      {platform.href ? (
        <ArrowUpRight aria-hidden className="size-4 text-muted-foreground" />
      ) : (
        <span className="text-aux text-muted-foreground">{t("comingSoon")}</span>
      )}
    </>
  );
  return (
    <Card className="gap-0 overflow-hidden py-0">
      {platform.href ? (
        <a
          href={platform.href}
          target="_blank"
          rel="noopener noreferrer"
          className="flex items-center gap-3 p-3 outline-none outline-1 -outline-offset-1 outline-transparent transition-colors hover:bg-surface-hover focus-visible:outline-solid focus-visible:outline-ring/50"
        >
          {body}
        </a>
      ) : (
        <div aria-disabled className="flex items-center gap-3 p-3">
          {body}
        </div>
      )}
    </Card>
  );
}

/** One card per platform, in the device cards' grid, while no device is linked. */
export function DeviceConnectionCards() {
  const { t } = useTranslation("settings", { keyPrefix: "devices.setup" });
  return (
    <SettingsGroup title={t("title")} titleId="connect-device-title">
      <ul className="grid gap-2 @xl:grid-cols-2 @6xl:grid-cols-3">
        {platforms.map((platform) => (
          <li key={platform.name} className="grid">
            <PlatformCard platform={platform} />
          </li>
        ))}
      </ul>
    </SettingsGroup>
  );
}

/** Link device opens the platforms. Each one that Rome supports opens its page in a new tab. */
export function LinkDeviceMenu() {
  const { t } = useTranslation("settings", { keyPrefix: "devices.setup" });
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <Button size="sm">
          <Plus data-icon="inline-start" aria-hidden />
          {t("linkDevice")}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-52">
        {platforms.map(({ name, icon: Icon, href }) =>
          href ? (
            <DropdownMenuItem key={name} asChild>
              <a href={href} target="_blank" rel="noopener noreferrer">
                <Icon />
                <span className="flex-1">{name}</span>
                <ArrowUpRight aria-hidden className="text-muted-foreground" />
              </a>
            </DropdownMenuItem>
          ) : (
            <DropdownMenuItem key={name} disabled>
              <Icon />
              <span className="flex-1">{name}</span>
              <span className="text-aux">{t("comingSoon")}</span>
            </DropdownMenuItem>
          ),
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
