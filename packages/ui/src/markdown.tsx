"use client";

import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
  type ComponentPropsWithoutRef,
  type ReactNode,
} from "react";
import {
  defaultRehypePlugins,
  defaultRemarkPlugins,
  Streamdown,
  type Components,
  type MermaidOptions,
  type PluginConfig,
  type StreamdownProps,
} from "streamdown";
import { cn } from "./cn.js";
import {
  getMarkdownPlugins,
  requestMarkdownPlugins,
  subscribeToMarkdownPlugins,
} from "./markdown-plugins.js";
import { MermaidDownloadMenuLayer } from "./mermaid-download-menu.js";

/** Mermaid config as Streamdown passes it to the diagram renderer. */
export type MermaidConfig = NonNullable<MermaidOptions["config"]>;
export type { Components, MermaidOptions, StreamdownProps };
export { defaultUrlTransform } from "streamdown";

/**
 * A prose link keeps a faint underline at rest, because on a theme whose
 * `--primary` is near-black the color alone does not mark it, and touch has no
 * hover. The underline goes to full strength on hover and on keyboard focus,
 * which also keeps the browser's focus outline.
 */
export const MARKDOWN_LINK_CLASS =
  "wrap-anywhere text-primary-text underline decoration-1 decoration-primary/40 underline-offset-2 hover:decoration-primary focus-visible:decoration-primary";

// A commit SHA or a similar digest: hex, with both a letter and a digit.
const HASH_LABEL = /^(?=.*[a-f])(?=.*\d)[0-9a-f]{12,64}$/i;

/** How many characters of a hash a link shows, as `git log --oneline` does. */
const SHORT_HASH_LENGTH = 7;

/**
 * The text a link shows for `children`: a link whose whole text is a long hash
 * shows its first {@link SHORT_HASH_LENGTH} characters, and `full` is the whole
 * hash for the link's tooltip. Any other text shows as it is.
 */
export function markdownLinkLabel(children: ReactNode): { label: ReactNode; full?: string } {
  const text = typeof children === "string" ? children : null;
  if (text === null || !HASH_LABEL.test(text)) return { label: children };
  return { label: text.slice(0, SHORT_HASH_LENGTH), full: text };
}

export type MarkdownLinkProps = ComponentPropsWithoutRef<"a"> & {
  node?: unknown;
  ref?: unknown;
};

export function MarkdownLink({
  children,
  href,
  node: _node,
  target: _target,
  rel: _rel,
  className: _className,
  ref: _ref,
  ...rest
}: MarkdownLinkProps) {
  const external = shouldOpenInNewTab(href);
  const { label, full } = markdownLinkLabel(children);
  return (
    <a
      href={href}
      target={external ? "_blank" : undefined}
      rel={external ? "noopener noreferrer" : undefined}
      className={MARKDOWN_LINK_CLASS}
      title={full}
      {...rest}
    >
      {label}
    </a>
  );
}

type MarkdownHeadingProps = ComponentPropsWithoutRef<"h1"> & { node?: unknown };

function MarkdownHeading1({ node: _node, ...props }: MarkdownHeadingProps) {
  return <h1 {...props} data-streamdown="heading-1" />;
}

function MarkdownHeading2({ node: _node, ...props }: MarkdownHeadingProps) {
  return <h2 {...props} data-streamdown="heading-2" />;
}

function MarkdownHeading3({ node: _node, ...props }: MarkdownHeadingProps) {
  return <h3 {...props} data-streamdown="heading-3" />;
}

function MarkdownHeading4({ node: _node, ...props }: MarkdownHeadingProps) {
  return <h4 {...props} data-streamdown="heading-4" />;
}

function MarkdownHeading5({ node: _node, ...props }: MarkdownHeadingProps) {
  return <h5 {...props} data-streamdown="heading-5" />;
}

function MarkdownHeading6({ node: _node, ...props }: MarkdownHeadingProps) {
  return <h6 {...props} data-streamdown="heading-6" />;
}

function shouldOpenInNewTab(href: string | undefined): boolean {
  if (!href) return false;

  const explicitHttp = /^https?:\/\//i.test(href);
  const protocolRelative = href.startsWith("//");
  if (!explicitHttp && !protocolRelative) return false;

  if (typeof window === "undefined") return true;

  try {
    return new URL(href, window.location.href).origin !== window.location.origin;
  } catch {
    return false;
  }
}

export interface MarkdownThemeTokens {
  fontFamily: string | readonly string[];
  foreground: string | readonly string[];
  surface: string | readonly string[];
  surfaceMuted: string | readonly string[];
  primary: string | readonly string[];
  line: string | readonly string[];
}

export interface MarkdownTheme {
  /**
   * Element whose CSS custom properties should seed the generated Mermaid
   * theme. Defaults to document.documentElement. Mounted instances re-resolve
   * the theme when the root's `class`, `data-theme`, or `style` attribute
   * changes. Changes elsewhere, such as on an ancestor or in a stylesheet, do
   * not reach them.
   */
  root?: Element | null;
  /**
   * CSS variables or literal CSS values used to derive the default Mermaid
   * theme. CSS variable names may be passed as "--foreground" or "var(...)";
   * literal colors and font stacks are accepted too.
   */
  tokens?: Partial<MarkdownThemeTokens>;
  /**
   * Final Mermaid config overrides. These are merged over the generated base
   * theme, including themeVariables.
   */
  mermaid?: MermaidConfig;
}

export interface MarkdownProps {
  children: string;
  className?: string;
  /** Rebind Markdown typography and rhythm tokens to their dense values. */
  compact?: boolean;
  preserveSoftBreaks?: boolean;
  inlineCodeComponent?: Components["inlineCode"];
  linkComponent?: Components["a"];
  imageComponent?: Components["img"];
  preComponent?: Components["pre"];
  theme?: MarkdownTheme;
  controls?: StreamdownProps["controls"];
  lineNumbers?: StreamdownProps["lineNumbers"];
  urlTransform?: StreamdownProps["urlTransform"];
  /**
   * Draws only what never opens or loads anything: text, lists, quotes,
   * tables and code. A link shows as its text and an image as its alt text,
   * raw HTML shows as its source, math and diagram fences stay code, and tables and
   * code get no copy, download or fullscreen buttons. Overrides
   * `linkComponent`, `imageComponent` and `controls`.
   */
  inert?: boolean;
  /** Parse the whole document at once without completing unfinished Markdown. */
  complete?: boolean;
  /**
   * Marks each block, such as a paragraph, a list item, a heading or a table
   * row, with the lines of `children` it was written on, as
   * `data-source-start` and `data-source-end` (1-based). For a whole file
   * shown at once rather than a message as it streams: the text is read as it
   * is, not mended as an unfinished stream. Not with `inert`.
   */
  sourceLines?: boolean;
}

interface MdastNode {
  type: string;
  value?: string;
  children?: MdastNode[];
  position?: {
    start: { line?: number; offset?: number };
    end: { line?: number; offset?: number };
  };
  data?: { hProperties?: Record<string, unknown> };
}

/**
 * CommonMark reads a closing bare marker (`-`, `* `, `3. `) as an empty list
 * item, which renders as a lone bullet under the list. Nobody means that, so
 * trailing empty items are dropped. Empty items between filled ones are
 * kept. A list whose items are all empty was never a list: a message that is
 * only "391." or "-" shows as that text.
 */
function dropTrailingEmptyListItems(node: MdastNode, source: string): void {
  if (!node.children) return;
  for (const child of node.children) dropTrailingEmptyListItems(child, source);
  node.children = node.children.map((child) =>
    child.type === "list" && child.children?.every((item) => !item.children?.length)
      ? sourceText(child, source)
      : child,
  );
  if (node.type === "list") {
    while (node.children.at(-1)?.children?.length === 0) node.children.pop();
  }
  node.children = node.children.filter(
    (child) => child.type !== "list" || (child.children?.length ?? 0) > 0,
  );
}

/** A paragraph holding `node`'s Markdown source as plain text. */
function sourceText(node: MdastNode, source: string): MdastNode {
  const start = node.position?.start.offset;
  const end = node.position?.end.offset;
  const value = start === undefined || end === undefined ? "" : source.slice(start, end).trim();
  return { type: "paragraph", children: value ? [{ type: "text", value }] : [] };
}

// Named, since Streamdown keys its shared processor cache by plugin name.
function remarkDropTrailingEmptyListItems() {
  return (tree: MdastNode, file: { value?: unknown }) =>
    dropTrailingEmptyListItems(
      tree,
      typeof file.value === "string" ? file.value : String(file.value ?? ""),
    );
}

const REMARK_PLUGINS: NonNullable<StreamdownProps["remarkPlugins"]> = [
  ...Object.values(defaultRemarkPlugins),
  remarkDropTrailingEmptyListItems,
];

/** The blocks `sourceLines` marks with the lines they were written on. */
const SOURCE_LINE_BLOCKS = new Set([
  "heading",
  "paragraph",
  "listItem",
  "blockquote",
  "code",
  "table",
  "tableRow",
  "thematicBreak",
]);

function markSourceLines(node: MdastNode): void {
  const start = node.position?.start.line;
  const end = node.position?.end.line;
  if (SOURCE_LINE_BLOCKS.has(node.type) && start !== undefined && end !== undefined) {
    node.data = {
      ...node.data,
      hProperties: { ...node.data?.hProperties, dataSourceStart: start, dataSourceEnd: end },
    };
  }
  for (const child of node.children ?? []) markSourceLines(child);
}

// Named, since Streamdown keys its shared processor cache by plugin name.
function remarkSourceLines() {
  return markSourceLines;
}

const SOURCE_LINE_REMARK_PLUGINS: NonNullable<StreamdownProps["remarkPlugins"]> = [
  ...REMARK_PLUGINS,
  remarkSourceLines,
];

interface HastNode {
  type: string;
  tagName?: string;
  properties?: Record<string, unknown>;
  value?: string;
  children?: HastNode[];
}

function deferImages(node: HastNode): void {
  if (node.type === "element" && node.tagName === "img") {
    node.properties = { ...node.properties, loading: "lazy", decoding: "async" };
  }
  for (const child of node.children ?? []) deferImages(child);
}

// A message with many images would otherwise fetch every one when it mounts,
// including those far below the viewport. Named, since Streamdown keys its
// shared processor cache by plugin name.
function rehypeDeferImages() {
  return deferImages;
}

const LIST_ITEM_BLOCKS = new Set(["ul", "ol", "p", "pre", "blockquote", "table", "div"]);

const isBlock = (node: HastNode | undefined) =>
  node?.type === "element" && LIST_ITEM_BLOCKS.has(node.tagName ?? "");

function trimListItemWhitespace(node: HastNode): void {
  if (node.type === "element" && node.tagName === "li" && node.children) {
    const children = node.children;
    node.children = children.filter(
      (child, index) =>
        !(
          child.type === "text" &&
          !child.value?.trim() &&
          (isBlock(children[index - 1]) || isBlock(children[index + 1]))
        ),
    );
  }
  for (const child of node.children ?? []) trimListItemWhitespace(child);
}

// The newlines Markdown leaves between a list item's text and a nested list
// carry nothing, but prose that keeps soft breaks sets list items to
// pre-wrap, where each one draws an empty line under the nested list. Named,
// since Streamdown keys its shared processor cache by plugin name.
function rehypeTrimListItemWhitespace() {
  return trimListItemWhitespace;
}

// Last, so the sanitizer that runs before them cannot strip what they change.
const REHYPE_PLUGINS: NonNullable<StreamdownProps["rehypePlugins"]> = [
  ...Object.values(defaultRehypePlugins),
  rehypeDeferImages,
  rehypeTrimListItemWhitespace,
];

type RehypePlugins = NonNullable<StreamdownProps["rehypePlugins"]>;
type SanitizeSchema = { attributes?: Record<string, unknown[]> };

/** The sanitizer as Streamdown sets it up, letting through the attributes `sourceLines` adds. */
function keepSourceLines(plugin: RehypePlugins[number]): RehypePlugins[number] {
  if (!Array.isArray(plugin)) return plugin;
  const [sanitize, schema] = plugin as [unknown, SanitizeSchema | undefined];
  const attributes = schema?.attributes ?? {};
  return [
    sanitize,
    {
      ...schema,
      attributes: {
        ...attributes,
        "*": [...(attributes["*"] ?? []), "dataSourceStart", "dataSourceEnd"],
      },
    },
  ] as RehypePlugins[number];
}

const SOURCE_LINE_REHYPE_PLUGINS: RehypePlugins = [
  ...Object.entries(defaultRehypePlugins).map(([name, plugin]) =>
    name === "sanitize" ? keepSourceLines(plugin) : plugin,
  ),
  rehypeDeferImages,
  rehypeTrimListItemWhitespace,
];

// Inert Markdown shows raw HTML as its source rather than trusting the
// sanitizer with it, so the only elements that could load or open something are the `a`
// and `img` that Markdown itself makes.
const INERT_REHYPE_PLUGINS: NonNullable<StreamdownProps["rehypePlugins"]> = [
  ...Object.entries(defaultRehypePlugins)
    .filter(([name]) => name !== "raw")
    .map(([, plugin]) => plugin),
  rehypeTrimListItemWhitespace,
];

function InertLink({ children }: ComponentPropsWithoutRef<"a"> & { node?: unknown }) {
  return <span>{children}</span>;
}

function InertImage({ alt }: ComponentPropsWithoutRef<"img"> & { node?: unknown }) {
  return alt ? <span>{alt}</span> : null;
}

// Diagrams draw their own SVG, links and images included, out of reach of the
// `a` and `img` overrides, and math can link too, so inert Markdown keeps
// neither plugin.
function inertPlugins(plugins: PluginConfig): PluginConfig {
  const { mermaid: _mermaid, math: _math, ...rest } = plugins;
  return rest;
}

const DEFAULT_TOKENS: MarkdownThemeTokens = {
  fontFamily: ["--font-sans"],
  foreground: ["--foreground"],
  surface: ["--surface", "--card", "--background"],
  surfaceMuted: ["--surface-muted", "--muted", "--card", "--background"],
  primary: ["--primary"],
  line: ["--muted-foreground", "--border", "--foreground"],
};

interface MermaidTheme {
  fontFamily: string;
  themeVariables: Record<string, string>;
}

function cssVar(value: string): string {
  return value.startsWith("--") ? `var(${value})` : value;
}

function firstTokenValue(root: Element, token: string | readonly string[]): string {
  const values = Array.isArray(token) ? token : [token];
  for (const value of values) {
    if (!value.startsWith("--")) return value;
    const resolved = getComputedStyle(root).getPropertyValue(value).trim();
    if (resolved) return `var(${value})`;
  }
  return values[0] ?? "";
}

function rgbToHex(color: string): string {
  const parts = color.match(/[\d.]+/g)?.map(Number);
  if (!parts || parts.length < 3) return color;
  const hex = (n: number) => Math.round(n).toString(16).padStart(2, "0");
  const [r, g, b, a] = parts;
  const base = `#${hex(r)}${hex(g)}${hex(b)}`;
  return a === undefined || a >= 1 ? base : `${base}${hex(a * 255)}`;
}

function resolveColor(root: Element, value: string | readonly string[]): string {
  if (typeof document === "undefined") {
    return typeof value === "string" ? value : (value[0] ?? "");
  }
  const raw = firstTokenValue(root, value);
  const probe = document.createElement("span");
  probe.style.display = "none";
  probe.style.color = cssVar(raw);
  root.appendChild(probe);
  try {
    return rgbToHex(getComputedStyle(probe).color);
  } finally {
    probe.remove();
  }
}

function resolveFontFamily(root: Element, value: string | readonly string[]): string {
  const raw = firstTokenValue(root, value);
  if (!raw.startsWith("var(")) return raw;
  const varName = raw.slice(4, -1).trim();
  return getComputedStyle(root).getPropertyValue(varName).trim();
}

function getThemeRoot(theme?: MarkdownTheme): Element | null {
  if (theme?.root !== undefined) return theme.root;
  if (typeof document === "undefined") return null;
  return document.documentElement;
}

export function readMarkdownMermaidTheme(theme?: MarkdownTheme): MermaidTheme {
  const root = getThemeRoot(theme);
  if (!root) return { fontFamily: "", themeVariables: {} };

  const tokens = { ...DEFAULT_TOKENS, ...theme?.tokens };
  const fontFamily = resolveFontFamily(root, tokens.fontFamily);
  const foreground = resolveColor(root, tokens.foreground);
  const surface = resolveColor(root, tokens.surface);
  const surfaceMuted = resolveColor(root, tokens.surfaceMuted);
  const primary = resolveColor(root, tokens.primary);
  const line = resolveColor(root, tokens.line);

  return {
    fontFamily,
    themeVariables: {
      fontFamily,
      mainBkg: surface,
      primaryColor: surface,
      primaryTextColor: foreground,
      primaryBorderColor: line,
      secondaryColor: surfaceMuted,
      secondaryTextColor: foreground,
      secondaryBorderColor: line,
      tertiaryColor: surfaceMuted,
      tertiaryTextColor: foreground,
      tertiaryBorderColor: line,
      lineColor: line,
      textColor: foreground,
      titleColor: foreground,
      actorLineColor: line,
      edgeLabelBackground: surface,
      clusterBkg: surfaceMuted,
      clusterBorder: line,
      noteBkgColor: surfaceMuted,
      noteTextColor: foreground,
      noteBorderColor: line,
      activationBkgColor: primary,
      activationBorderColor: primary,
    },
  };
}

const EMPTY_MERMAID_THEME: MermaidTheme = { fontFamily: "", themeVariables: {} };

// What re-themes the page: a class ("dark") or a data-theme name on <html>. Its
// inline style is not one of them, and the page writes to it often (see
// lib/visual-viewport.ts in the dashboard), each time invalidating every
// resolved theme. A custom root has no such stylesheet, so there the inline
// style may carry the tokens.
const DOCUMENT_THEME_ATTRIBUTES = ["class", "data-theme"];
const CUSTOM_ROOT_THEME_ATTRIBUTES = [...DOCUMENT_THEME_ATTRIBUTES, "style"];

interface ResolvedMermaidTheme {
  theme: MermaidTheme;
  stale: boolean;
}

interface ThemeRootStore {
  byTokens: Map<string, ResolvedMermaidTheme>;
  listeners: Set<() => void>;
  observer: MutationObserver | null;
}

// Resolving a theme reads computed style, which forces a document-wide style
// recalc. Every mounted Markdown shares one resolution per root and token set,
// so a transcript with N messages pays one recalc on mount instead of 2N, each
// over a DOM that grows with every message rendered before it.
const themeRootStores = new WeakMap<Element, ThemeRootStore>();

function themeRootStore(root: Element): ThemeRootStore {
  let store = themeRootStores.get(root);
  if (!store) {
    store = { byTokens: new Map(), listeners: new Set(), observer: null };
    themeRootStores.set(root, store);
  }
  return store;
}

function subscribeToThemeRoot(root: Element, listener: () => void): () => void {
  const store = themeRootStore(root);
  store.listeners.add(listener);
  if (!store.observer && typeof MutationObserver !== "undefined") {
    // Entries resolved during render went unwatched until now, and a render
    // that never committed can leave one behind, so re-validate them once.
    for (const entry of store.byTokens.values()) entry.stale = true;
    const observer = new MutationObserver(() => {
      for (const entry of store.byTokens.values()) entry.stale = true;
      for (const notify of store.listeners) notify();
    });
    observer.observe(root, {
      attributes: true,
      attributeFilter:
        root === root.ownerDocument.documentElement
          ? DOCUMENT_THEME_ATTRIBUTES
          : CUSTOM_ROOT_THEME_ATTRIBUTES,
    });
    store.observer = observer;
  }
  return () => {
    store.listeners.delete(listener);
    if (store.listeners.size > 0) return;
    // With nothing mounted, nothing watches the root, so the next mount
    // re-validates. Marking entries stale rather than dropping them keeps the
    // object for sameMermaidTheme, so instances that replace these in the same
    // commit are not re-rendered.
    store.observer?.disconnect();
    store.observer = null;
    for (const entry of store.byTokens.values()) entry.stale = true;
  };
}

function sameMermaidTheme(a: MermaidTheme, b: MermaidTheme): boolean {
  if (a.fontFamily !== b.fontFamily) return false;
  const keys = Object.keys(a.themeVariables);
  return (
    keys.length === Object.keys(b.themeVariables).length &&
    keys.every((key) => a.themeVariables[key] === b.themeVariables[key])
  );
}

function readSharedMermaidTheme(
  root: Element,
  tokensKey: string,
  theme: MarkdownTheme | undefined,
): MermaidTheme {
  const { byTokens } = themeRootStore(root);
  const cached = byTokens.get(tokensKey);
  if (cached && !cached.stale) return cached.theme;
  const next = readMarkdownMermaidTheme(theme);
  // A root mutation that leaves the resolved values unchanged keeps the old
  // object, so Streamdown sees equal props and every mounted block skips a
  // re-render.
  const resolved = cached && sameMermaidTheme(cached.theme, next) ? cached.theme : next;
  byTokens.set(tokensKey, { theme: resolved, stale: false });
  return resolved;
}

// Only Markdown with a Mermaid fence needs the theme. Resolving it reads
// computed style (a document-wide style recalc) and subscribing churns the
// shared root observer, so a disabled instance does neither.
function useMarkdownMermaidTheme(theme: MarkdownTheme | undefined, enabled: boolean): MermaidTheme {
  const root = enabled ? getThemeRoot(theme) : null;
  const tokensKey = JSON.stringify({ ...DEFAULT_TOKENS, ...theme?.tokens });
  const subscribe = useCallback(
    (listener: () => void) => (root ? subscribeToThemeRoot(root, listener) : () => {}),
    [root],
  );
  const getSnapshot = () =>
    root ? readSharedMermaidTheme(root, tokensKey, theme) : EMPTY_MERMAID_THEME;
  return useSyncExternalStore(subscribe, getSnapshot, () => EMPTY_MERMAID_THEME);
}

function mergeMermaidConfig(
  base: MermaidConfig,
  override: MermaidConfig | undefined,
): MermaidConfig {
  if (!override) return base;
  return {
    ...base,
    ...override,
    themeVariables: {
      ...base.themeVariables,
      ...override.themeVariables,
    },
    sequence: {
      ...base.sequence,
      ...override.sequence,
    },
  };
}

function MarkdownImpl({
  children,
  className = "",
  compact = false,
  preserveSoftBreaks = false,
  inlineCodeComponent,
  linkComponent,
  imageComponent,
  preComponent,
  theme,
  controls,
  lineNumbers,
  urlTransform,
  inert = false,
  complete = false,
  sourceLines = false,
}: MarkdownProps) {
  const markLines = sourceLines && !inert;
  // Keep the check conservative so nested and still-streaming fences are included.
  const hasMermaidFence = !inert && /(?:```|~~~)[ \t]*mermaid\b/.test(children);
  const [root, setRoot] = useState<HTMLDivElement | null>(null);
  const setRootFromMarker = useCallback((marker: HTMLSpanElement | null) => {
    setRoot(marker?.previousElementSibling as HTMLDivElement | null);
  }, []);
  useEffect(() => requestMarkdownPlugins(children), [children]);
  const allPlugins = useSyncExternalStore(
    subscribeToMarkdownPlugins,
    getMarkdownPlugins,
    getMarkdownPlugins,
  );
  const plugins = useMemo(
    () => (inert ? inertPlugins(allPlugins) : allPlugins),
    [allPlugins, inert],
  );
  const { fontFamily, themeVariables } = useMarkdownMermaidTheme(theme, hasMermaidFence);
  const mermaidOptions = useMemo<MermaidOptions>(() => {
    const baseConfig: MermaidConfig = {
      theme: "base",
      fontFamily,
      themeVariables,
      sequence: {
        actorFontFamily: fontFamily,
        messageFontFamily: fontFamily,
        noteFontFamily: fontFamily,
      },
    };
    return { config: mergeMermaidConfig(baseConfig, theme?.mermaid) };
  }, [fontFamily, themeVariables, theme?.mermaid]);

  const components = useMemo<Components>(
    () => ({
      a: inert ? InertLink : (linkComponent ?? MarkdownLink),
      h1: MarkdownHeading1,
      h2: MarkdownHeading2,
      h3: MarkdownHeading3,
      h4: MarkdownHeading4,
      h5: MarkdownHeading5,
      h6: MarkdownHeading6,
      ...(inlineCodeComponent ? { inlineCode: inlineCodeComponent } : {}),
      ...(inert ? { img: InertImage } : imageComponent ? { img: imageComponent } : {}),
      ...(preComponent ? { pre: preComponent } : {}),
    }),
    [imageComponent, inert, inlineCodeComponent, linkComponent, preComponent],
  );

  const wrapperClass = cn(
    "rome-markdown",
    compact && "rome-markdown-compact",
    "break-words",
    preserveSoftBreaks && "[&_p]:whitespace-pre-wrap [&_li]:whitespace-pre-wrap",
    className,
  );

  return (
    <>
      <Streamdown
        className={wrapperClass}
        components={components}
        controls={inert ? false : controls}
        lineNumbers={lineNumbers}
        mermaid={mermaidOptions}
        plugins={plugins}
        mode={complete || markLines ? "static" : undefined}
        rehypePlugins={
          inert ? INERT_REHYPE_PLUGINS : markLines ? SOURCE_LINE_REHYPE_PLUGINS : REHYPE_PLUGINS
        }
        remarkPlugins={markLines ? SOURCE_LINE_REMARK_PLUGINS : REMARK_PLUGINS}
        // Streamdown caps a table at 300px by default and scrolls the rest
        // inside the table. Rome sets a table as text in the column, so it
        // grows to its full height like a paragraph.
        tableMaxHeight={0}
        urlTransform={urlTransform}
      >
        {children}
      </Streamdown>
      {hasMermaidFence && (
        <>
          <span hidden ref={setRootFromMarker} />
          <MermaidDownloadMenuLayer root={root} />
        </>
      )}
    </>
  );
}

export const Markdown = memo(MarkdownImpl);
export default Markdown;
