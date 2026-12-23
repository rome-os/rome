import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Landmark } from "lucide-react";
import { useUiScale } from "@rome-os/ui/ui-scale";
import {
  DropdownMenuPortal,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from "@/components/ui/dropdown-menu";
import { useTheme } from "@/hooks/use-theme";

const LOAD_TIMEOUT_MS = 8000;
const FRAME_WIDTH = 264;
const FRAME_HEIGHT = 360;
// Room the page leaves around its card for the card's shadow.
const FRAME_PADDING_RIGHT = 20;
const FRAME_PADDING_BOTTOM = 24;
const MENU_PADDING = 4;
const SCREEN_MARGIN = 8;

/** Rome Cloud's names for the colors of its card, and the tokens they take here. */
const COLOR_TOKENS = {
  bg: "--popover",
  fg: "--popover-foreground",
  muted: "--muted-foreground",
  accent: "--accent",
};

function frameUrl(cloudOrigin: string, lang: string, scheme: string, scale: string): string {
  const url = new URL("/instances/switcher", cloudOrigin);
  url.search = new URLSearchParams({
    origin: window.location.origin,
    lang,
    scheme,
    scale,
  }).toString();
  // A token may hold any CSS expression, and only a used color computes to a plain one.
  const probe = document.body.appendChild(document.createElement("span"));
  for (const [name, token] of Object.entries(COLOR_TOKENS)) {
    probe.style.color = `var(${token})`;
    url.searchParams.set(name, getComputedStyle(probe).color);
  }
  probe.remove();
  return url.toString();
}

/**
 * Places the frame so that its card stands beside the menu, level with the
 * item's bottom edge, and grows upward. On a phone, too narrow for both, the
 * card moves in over the menu and ends above the item, which stays readable.
 */
function placement(item: HTMLElement | null): { sideOffset: number; alignOffset: number } {
  const { right, height } = item?.getBoundingClientRect() ?? { right: 0, height: 0 };
  const cardRight = right + FRAME_WIDTH - FRAME_PADDING_RIGHT;
  const sideOffset = Math.min(0, window.innerWidth - SCREEN_MARGIN - cardRight);
  const cardBottom = sideOffset < 0 ? 0 : height + MENU_PADDING;
  return { sideOffset, alignOffset: cardBottom + FRAME_PADDING_BOTTOM - FRAME_HEIGHT };
}

/**
 * The Switch Rome submenu. Its card is a page of Rome Cloud in a frame: names
 * of a member's other Romes must not reach this Rome's page, whose code its
 * owner and its apps control. The frame has one size however long the list is,
 * so its length stays there too (docs/concepts/rome-cloud.md#instance-sign-in).
 */
export function SwitchRomeItem({
  cloudOrigin,
  onClose,
}: {
  cloudOrigin: string;
  /** Closes the whole account menu. */
  onClose: () => void;
}) {
  const { t } = useTranslation("common");
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLDivElement>(null);
  const back = useCallback(() => {
    setOpen(false);
    trigger.current?.focus();
  }, []);

  return (
    <DropdownMenuSub open={open} onOpenChange={setOpen}>
      <DropdownMenuSubTrigger ref={trigger}>
        <Landmark aria-hidden />
        {t("profile.switchRome")}
      </DropdownMenuSubTrigger>
      <DropdownMenuPortal>
        <DropdownMenuSubContent
          {...placement(trigger.current)}
          collisionPadding={{ top: SCREEN_MARGIN }}
          className="overflow-visible rounded-none bg-transparent p-0 shadow-none ring-0"
        >
          <RomeSwitcherFrame cloudOrigin={cloudOrigin} onBack={back} onClose={onClose} />
        </DropdownMenuSubContent>
      </DropdownMenuPortal>
    </DropdownMenuSub>
  );
}

function RomeSwitcherFrame({
  cloudOrigin,
  onBack,
  onClose,
}: {
  cloudOrigin: string;
  onBack: () => void;
  onClose: () => void;
}) {
  const { t, i18n } = useTranslation("common");
  const { resolved } = useTheme();
  const scale = useUiScale();
  const frame = useRef<HTMLIFrameElement>(null);
  const [src] = useState(() => frameUrl(cloudOrigin, i18n.language, resolved, scale));
  const [state, setState] = useState<"loading" | "ready" | "failed">("loading");

  useEffect(() => {
    const timer = window.setTimeout(
      () => setState((now) => (now === "loading" ? "failed" : now)),
      LOAD_TIMEOUT_MS,
    );
    const onMessage = (event: MessageEvent) => {
      const page = frame.current?.contentWindow;
      if (!page || event.source !== page || event.origin !== cloudOrigin) return;
      const type = (event.data as { type?: unknown } | null)?.type;
      if (type === "rome-switcher:ready") setState("ready");
      else if (type === "rome-switcher:back") onBack();
      else if (type === "rome-switcher:close") onClose();
    };
    window.addEventListener("message", onMessage);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("message", onMessage);
    };
  }, [cloudOrigin, onBack, onClose]);

  // Opened from the keyboard, the submenu holds focus. A hidden frame cannot take
  // it, so the frame gets it once shown.
  useEffect(() => {
    const page = frame.current;
    if (state !== "ready" || !page?.closest("[role=menu]")?.matches(":focus")) return;
    page.focus();
    page.contentWindow?.postMessage({ type: "rome-switcher:focus" }, cloudOrigin);
  }, [state, cloudOrigin]);

  return (
    <div className="relative">
      <iframe
        ref={frame}
        src={src}
        title={t("profile.switchRome")}
        // A frame stays see-through only while its color scheme matches its page's.
        style={{ width: FRAME_WIDTH, height: FRAME_HEIGHT, colorScheme: resolved }}
        className={`block border-0 bg-transparent ${state === "ready" ? "" : "invisible"}`}
      />
      {state === "ready" ? null : (
        <p
          role="status"
          className="absolute right-5 bottom-6 left-1 rounded-12 bg-popover px-3 py-2 text-ui text-muted-foreground shadow-10 ring-1 ring-foreground/10"
        >
          {t(state === "failed" ? "profile.switchRomeError" : "profile.switchRomeLoading")}
        </p>
      )}
    </div>
  );
}
