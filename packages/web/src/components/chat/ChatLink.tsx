import { isValidElement, useContext, useState, type ReactNode } from "react";
import { useNavigate } from "react-router-dom";
import { MarkdownLink, MARKDOWN_LINK_CLASS, type MarkdownLinkProps } from "@/components/markdown";
import { resolveAppToOpen } from "@/lib/chat-helpers";
import { decodeFileBrowserRoutePath } from "@/lib/file-browser-routing";
import { getInternalRawPath, isApiHref, isInternalHref, toInternalPath } from "@/lib/internal-href";
import { autoPlaceApp } from "@/pages/free/use-free-cells";
import { useWorkspaceEventBus } from "@/pages/free/workspace-event-bus";
import { WorkspaceStoreContext } from "@/pages/free/workspace-store";
import { deviceOfLink } from "@rome/api-types/device-link";
import { taskChatOfLink } from "@rome/api-types/task-link";
import { parseAssetHref } from "@/lib/asset-links";
import { ChatMedia, InsideLinkContext } from "./ChatImage";
import { FileChip } from "./FileChip";
import { LinkWithPreview, leavesRome } from "./link-preview/LinkPreview";
import { MemoryFileSheet } from "./MemoryFileSheet";
import { UnsharedFileLink, useSharedFile } from "./shared-files";
import { type OutputLinks, useOutputLinks } from "./outputs/chat-outputs";
import { DeviceLink } from "./DeviceLink";
import { TaskLink } from "./task-link/TaskLink";

// The link renderer for markdown rendered inside the chat workspace. It keeps
// the generic Markdown component workspace-agnostic: the special-casing for the
// two link shapes the agent emits lives here, and everything else falls through
// to the default react-router link.
//
//   /projects/<project>/<path> or an absolute same-origin form
//                              → open the projects panel + select the file
//                                (reuses the same follow signal ChatWidget
//                                publishes when an agent links a file).
//   /apps/<appId>[/<route>][?q] or an absolute same-origin form
//                              → open that app's workspace tile, preserving
//                                the in-app sub-route and query params so the
//                                tile lands on the exact linked page.
//   /memory/<path>             → open the file or folder in a sheet beside
//                                the chat.
//
// Both reuse the exact mechanisms FreeGrid already drives for agent-linked
// files and installed apps, just triggered by an explicit click.

function isProjectsHref(href: string): boolean {
  return href === "/projects" || href.startsWith("/projects/");
}

// Return the raw path+query+hash of an href that addresses a `/projects` route
// on THIS workspace, or null.
//
// Internal-ness is decided by the shared `isInternalHref`, which is scoped to
// `window.location.origin`. That scoping is deliberate: separate Rome instances
// live at `https://<slug>.romeos.cc`, so a link to a *different* tenant
// (`https://other.romeos.cc/projects/…`) must stay external rather than being
// hijacked into this instance's Projects panel — matching how `isInternalHref`
// already routes every other server-authored link.
//
// We take the path off the RAW href string rather than reusing
// `toInternalPath` (which returns `new URL(href).pathname`). `new URL()`
// canonicalizes dot-segments — including percent-encoded `%2E%2E` — *before*
// the traversal guard (`decodeProjectsHref`/`decodeFileBrowserRoutePath`) can
// reject them, so `.../projects/a/%2E%2E/secret` would silently collapse to a
// different path. Slicing the origin off the raw string keeps the guard looking
// at the same un-canonicalized segments the relative branch validates.
//
// The returned value locates a file on disk (it is decoded and handed to
// `/resolve` via the follow signal), so any `?query`/`#fragment` is stripped
// here — those address the router/new-tab affordance, not the filesystem, and
// `/resolve` would treat `ui.md?tab=1` as a literal (missing) filename. The
// anchor keeps the full `href`, so Cmd/middle-click still opens the exact URL.
// The cut is made on the RAW string so an encoded `%3F`/`%23` stays valid
// filename content, matching the un-canonicalized handling everywhere else here.
function getProjectsRouteHref(href: string): string | null {
  if (!isInternalHref(href)) return null;
  const rawPath = getInternalRawPath(href);
  if (rawPath === null) return null;
  const filePath = stripQueryAndFragment(rawPath);
  return isProjectsHref(filePath) ? filePath : null;
}

// Drop everything from the first literal `?` or `#`. Operates on the raw
// (still-percent-encoded) path, so an encoded `%3F`/`%23` inside a filename is
// preserved rather than mistaken for a query/fragment delimiter.
function stripQueryAndFragment(path: string): string {
  const cut = path.search(/[?#]/);
  return cut === -1 ? path : path.slice(0, cut);
}

// The markdown pipeline percent-encodes hrefs (micromark's normalizeUri), so a
// non-ASCII or spaced filename arrives as `/projects/default/%E9%A2%9E….docx`.
// The follow signal carries *logical* file paths — the resolve endpoint would
// look up the percent-encoded name verbatim, miss, and leave the panel on the
// bare tree. Delegate to the full-page route's decoder so a chat click and the
// same URL in a new tab always land on the same target; null means the encoded
// form is invalid under the route's rules (bad %, %2F, %2E%2E) and the caller
// falls back to the verbatim href, which /resolve then misses — the same bare
// tree the full page shows for that URL.
function decodeProjectsHref(href: string): string | null {
  if (href === "/projects") return href;
  const decoded = decodeFileBrowserRoutePath(href.slice("/projects/".length));
  return decoded === null ? null : `/projects/${decoded}`;
}

// The logical path (`memory/<path>`, or `memory` for the root) of an href
// that addresses a `/memory` route on this workspace, or null. Decoded and
// guarded the way the full Memory page decodes its URL.
function memoryLogicalPath(href: string): string | null {
  if (!isInternalHref(href)) return null;
  const rawPath = getInternalRawPath(href);
  if (rawPath === null) return null;
  const path = stripQueryAndFragment(rawPath).replace(/\/+$/, "");
  if (path === "/memory") return "memory";
  if (!path.startsWith("/memory/")) return null;
  const decoded = decodeFileBrowserRoutePath(path.slice("/memory/".length));
  return decoded === null ? null : `memory/${decoded}`;
}

// A same-origin link whose path names a file by its extension, such as an
// absolute path an agent wrote (`/home/…/projects/demo/report.md`): decoded,
// or null for anything else. The dashboard's own routes name no extension.
function localFileHref(href: string): string | null {
  if (!isInternalHref(href) || isApiHref(href)) return null;
  const rawPath = getInternalRawPath(href);
  if (rawPath === null) return null;
  const path = stripQueryAndFragment(rawPath);
  if (!/\.[A-Za-z0-9]{1,8}$/.test(path)) return null;
  try {
    return decodeURI(path);
  } catch {
    return null;
  }
}

// /apps/<appId>[/<route...>][?query]. `route` rides the iframe src path
// (`/full/apps/<id>/<route>`) and `params` the query — see use-free-cells. The
// AppsIndex page (`/apps` with no segment) is left to react-router.
function parseAppHref(
  href: string,
): { appId: string; route?: string; params?: Record<string, string> } | null {
  const match = /^\/apps\/([^/?#]+)(?:\/([^?#]*))?(?:\?([^#]*))?/.exec(href);
  if (!match) return null;
  const appId = decodeURIComponent(match[1]);
  const route = match[2] ? match[2] : undefined;
  let params: Record<string, string> | undefined;
  if (match[3]) {
    const entries = [...new URLSearchParams(match[3])];
    if (entries.length > 0) params = Object.fromEntries(entries);
  }
  return { appId, route, params };
}

// Renders the workspace link as a real anchor (so Cmd/Ctrl/middle-click still
// open the full page in a new tab) but intercepts a plain left-click to run the
// workspace action. Drops Streamdown's injected target/rel so a plain click
// doesn't also navigate.
function WorkspaceLink({
  children,
  href,
  node: _node,
  target: _target,
  rel: _rel,
  className: _className,
  ref: _ref,
  onActivate,
  ...rest
}: MarkdownLinkProps & { onActivate: () => void }) {
  return (
    <a
      href={href}
      className={MARKDOWN_LINK_CLASS}
      onClick={(e) => {
        if (
          e.defaultPrevented ||
          e.metaKey ||
          e.ctrlKey ||
          e.shiftKey ||
          e.altKey ||
          e.button !== 0
        )
          return;
        e.preventDefault();
        onActivate();
      }}
      {...rest}
    >
      {children}
    </a>
  );
}

// A link to a stored file (`/api/assets/<id>.<ext>`, relative or same-origin)
// is the file itself, never a route: a react-router `<Link>` would navigate the
// SPA to it. A video or audio file plays in place, anything else is a chip.
function AssetLink({ children, href }: MarkdownLinkProps) {
  const outputs = useOutputLinks();
  const asset = parseAssetHref(href);
  if (!href || !asset) return null;
  const label = linkText(children) || href.split("/").at(-1) || href;
  if (asset.kind === "video" || asset.kind === "audio") {
    return <ChatMedia src={asset.path} kind={asset.kind} label={label} />;
  }
  // A file the chat's agent showed opens in its Outputs tab; any other one saves.
  return (
    <FileChip
      href={href}
      label={label}
      onOpen={outputs ? () => outputs.open(asset.path) : undefined}
    />
  );
}

/** Whether Markdown node `node` is a picture or holds one. */
function hasPicture(node: unknown): boolean {
  const { tagName, children } = (node ?? {}) as { tagName?: string; children?: unknown[] };
  return tagName === "img" || (children?.some(hasPicture) ?? false);
}

function linkText(children: ReactNode): string {
  if (typeof children === "string" || typeof children === "number") return String(children);
  if (Array.isArray(children)) return children.map(linkText).join("");
  if (isValidElement<{ children?: ReactNode }>(children)) return linkText(children.props.children);
  return "";
}

// A link to a local file by its path opens the file in the chat's Outputs
// tab when it is one of them; anything else follows the link as before.
function LocalFileLink({ path, ...props }: MarkdownLinkProps & { path: string }) {
  const outputs = useOutputLinks();
  const navigate = useNavigate();
  const href = props.href ?? "";
  return (
    <WorkspaceLink
      {...props}
      onActivate={() => {
        void outputs?.open(path).then((opened) => {
          if (!opened) navigate(toInternalPath(href));
        });
      }}
    />
  );
}

// A link to a memory file or folder: one of the chat's outputs opens in its
// Outputs tab, anything else in a sheet beside the chat.
function MemoryLink({
  path,
  outputs,
  ...props
}: MarkdownLinkProps & { path: string; outputs: OutputLinks }) {
  const [open, setOpen] = useState(false);
  const href = props.href ?? "";
  return (
    <>
      <WorkspaceLink
        {...props}
        onActivate={() => {
          void outputs.open(`/${path}`).then((opened) => {
            if (!opened) setOpen(true);
          });
        }}
      />
      <MemoryFileSheet
        path={open ? path : null}
        href={toInternalPath(href)}
        onClose={() => setOpen(false)}
      />
    </>
  );
}

// A new tab, so the reader keeps their place in the shared chat.
function SharedFileLink({ page, children, title }: MarkdownLinkProps & { page: string }) {
  return (
    <a href={page} target="_blank" rel="noopener" title={title} className={MARKDOWN_LINK_CLASS}>
      {children}
    </a>
  );
}

// A picture inside the link leaves the tap to the link.
export function ChatLink(props: MarkdownLinkProps) {
  return (
    <InsideLinkContext.Provider value={true}>
      <ChatLinkTarget {...props} />
    </InsideLinkContext.Provider>
  );
}

function ChatLinkTarget(props: MarkdownLinkProps) {
  // Defensive: read the store via context (not the throwing hook) so ChatLink
  // is safe even if a chat block is ever rendered outside the workspace — it
  // just degrades to the default react-router link.
  const store = useContext(WorkspaceStoreContext);
  const eventBus = useWorkspaceEventBus();
  const outputs = useOutputLinks();
  const href = props.href;
  const shared = useSharedFile(href);

  const taskChat = taskChatOfLink(href);
  if (taskChat !== null) return <TaskLink id={taskChat} fallback={linkText(props.children)} />;
  const device = deviceOfLink(href);
  if (device !== null) return <DeviceLink id={device} text={linkText(props.children)} />;
  // On a share page a picture that links a file stays, and opens it only if the link carries it.
  if (shared !== undefined && hasPicture(props.node)) {
    return shared ? <SharedFileLink {...props} page={shared.page} /> : <>{props.children}</>;
  }
  if (parseAssetHref(href)) return <AssetLink {...props} />;
  // On a share page a file opens the copy the link carries, or says it has none.
  if (shared === null) return <UnsharedFileLink label={linkText(props.children) || href || ""} />;
  if (shared) return <SharedFileLink {...props} page={shared.page} />;

  if (store && href) {
    const projectsHref = getProjectsRouteHref(href);
    if (projectsHref) {
      return (
        <WorkspaceLink
          {...props}
          onActivate={() => {
            const path = decodeProjectsHref(projectsHref) ?? projectsHref;
            const follow = () => {
              // `force` bypasses the user's manual close of the panel — an
              // explicit click is an explicit request to see the file.
              eventBus?.emit("projects:opened", { paths: [path], force: true });
              store.set("followTargetPath", path);
            };
            // A file the chat's agent wrote opens in its Outputs tab. A folder
            // and any other file follow in the Projects panel.
            if (!outputs) return follow();
            void outputs.open(path).then((opened) => {
              if (!opened) follow();
            });
          }}
        />
      );
    }
    // A same-origin absolute URL names the same app as its `/apps/...` path.
    const appPath = isInternalHref(href) ? getInternalRawPath(href) : null;
    const app = appPath ? parseAppHref(appPath) : null;
    if (app) {
      return (
        <WorkspaceLink
          {...props}
          onActivate={() => autoPlaceApp(resolveAppToOpen(app.appId), app.route, app.params, true)}
        />
      );
    }
  }

  // Outside a chat, a memory link opens the Memory page as before.
  const memoryPath = outputs && href ? memoryLogicalPath(href) : null;
  if (outputs && memoryPath) return <MemoryLink {...props} path={memoryPath} outputs={outputs} />;

  const localFile = outputs && href ? localFileHref(href) : null;
  if (localFile) return <LocalFileLink {...props} path={localFile} />;

  if (leavesRome(href)) return <LinkWithPreview {...props} href={href} />;
  return <MarkdownLink {...props} />;
}
