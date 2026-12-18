import { useState, type FormEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import {
  ArrowLeft,
  ArrowUpRight,
  Bot,
  Box,
  Braces,
  Check,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  Clock3,
  Copy,
  KeyRound,
  Link2,
  LoaderCircle,
  LockKeyholeOpen,
  Play,
  Plus,
  PlugZap,
  Search,
  Server as ServerIcon,
  ShieldCheck,
  Unplug,
  Wrench,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { IconButton } from "@/components/ui/icon-button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { useSettingsBack } from "@/hooks/use-settings-back";
import { fetchJson, FetchJsonError } from "@/lib/fetch-json";
import { isElectronShell } from "@/lib/electron-shell";
import { cn } from "@/lib/utils";

const api = "/api/remote-mcp";
type Server = {
  id: string;
  name: string;
  host: string;
  auth: "oauth" | "bearer" | "none";
  status: "authorizing" | "connecting" | "ready" | "failed";
  authorize?: string;
  tools: string[];
  schemas?: Record<string, unknown>[];
  descriptions?: string[];
};

function CopyValue({ value }: { value: string }) {
  const { t } = useTranslation("settings");
  const [copied, setCopied] = useState(false);
  return (
    <IconButton
      size="sm"
      label={t(copied ? "mcp.copied" : "mcp.copy")}
      icon={copied ? <Check /> : <Copy />}
      type="button"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(value);
          setCopied(true);
          setTimeout(() => setCopied(false), 1800);
        } catch {
          setCopied(false);
        }
      }}
    />
  );
}

function ConnectionArt() {
  return (
    <div aria-hidden className="flex items-center justify-center text-primary-text">
      <div className="grid size-12 place-items-center rounded-12 border border-border bg-app-canvas text-foreground shadow-sm">
        <Bot className="size-6" />
      </div>
      <div className="w-8 border-t border-dashed border-primary/50" />
      <div className="rounded-full bg-primary/10 p-2">
        <PlugZap className="size-4" />
      </div>
      <div className="w-8 border-t border-dashed border-primary/50" />
      <div className="grid size-12 place-items-center rounded-12 border border-primary/20 bg-primary/10">
        <ServerIcon className="size-6" />
      </div>
    </div>
  );
}

function BrowserSetup() {
  const { t } = useTranslation("settings");
  return (
    <div className="flex flex-wrap items-center gap-3">
      <span className="text-muted-foreground">{t("mcp.browserHelp")}</span>
      {window.location.protocol === "https:" && (
        <Button type="button" onClick={() => window.open(window.location.origin + "/settings/mcp")}>
          {t("mcp.browser")}
        </Button>
      )}
    </div>
  );
}

type Invocation = {
  server: Server;
  tool: string;
  args: string;
};
type RunProps = { busy: boolean; run: (invocation: Invocation) => Promise<void> };

export function RemoteMcpPanel() {
  const { t } = useTranslation("settings");
  const [editing, setEditing] = useState(false);
  const [failure, setFailure] = useState("");
  const [call, setCall] = useState<{
    label: string;
    args: string;
    output?: string;
    err?: boolean;
  }>();
  const busy = !!call && call.output === undefined;
  async function run({ server, tool, args }: Invocation) {
    if (busy) return;
    const submitted = { label: server.name + " · " + server.host + " / " + tool, args };
    setCall(submitted);
    try {
      const response = await fetchJson<{ isError?: boolean; content: { text: string }[] }>(
        api + "/" + encodeURIComponent(server.id) + "/call",
        { method: "POST", json: { tool, args: JSON.parse(args) }, fallback: t("mcp.callError") },
      );
      setCall({
        ...submitted,
        err: !!response.isError,
        output: response.content.map((item) => item.text).join("\n") || "∅",
      });
    } catch {
      setCall({ ...submitted, err: true, output: t("mcp.callError") });
    } finally {
      await refresh();
    }
  }
  const servers = useQuery({
    queryKey: ["remote-mcp"],
    gcTime: 0,
    queryFn: () => fetchJson<Server[]>(api, { fallback: t("mcp.error") }),
    retry: false,
    refetchInterval: (q) =>
      q.state.data?.some((s) => s.status === "connecting" || s.status === "authorizing")
        ? 2500
        : q.state.data?.length
          ? 15000
          : false,
  });
  const refresh = async () => {
    await servers.refetch();
  };
  if (editing)
    return (
      <AddServer
        back={() => setEditing(false)}
        done={async () => {
          await refresh();
          setEditing(false);
        }}
      />
    );
  const add = (
    <Button disabled={busy} onClick={() => setEditing(true)}>
      <Plus data-icon="inline-start" />
      {t("mcp.add")}
    </Button>
  );
  return (
    <div className="flex min-w-0 flex-col gap-6 text-ui">
      <header>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-title">{t("mcp.title")}</h2>
          {!!servers.data?.length && add}
        </div>
        <p className="mt-1 text-ui text-muted-foreground">{t("mcp.hint")}</p>
      </header>
      {failure && (
        <p role="alert" className="text-destructive">
          {failure} · {t("mcp.actionError")}
        </p>
      )}
      {call && !servers.isError && (
        <div className="space-y-2 rounded-12 border border-border bg-surface-muted/60 p-4">
          <div className="flex items-center gap-2 text-aux">
            {busy ? (
              <LoaderCircle className="size-4 animate-spin" />
            ) : call.err ? (
              <CircleAlert className="size-4 text-destructive" />
            ) : (
              <Check className="size-4 text-success-fg" />
            )}
            <span className="break-all">
              {call.label} · {t(busy ? "mcp.running" : "mcp.result")}
            </span>
            {call.output && (
              <span className="ml-auto">
                <CopyValue value={call.output} />
              </span>
            )}
          </div>
          <details>
            <summary className="cursor-pointer text-aux text-muted-foreground">
              {t("mcp.args")}
            </summary>
            <pre className="max-h-40 overflow-auto text-aux">{call.args}</pre>
          </details>
          {call.output && (
            <pre
              role="status"
              className="max-h-52 overflow-auto whitespace-pre-wrap break-all font-mono text-ui"
            >
              {call.output}
            </pre>
          )}
        </div>
      )}
      {servers.isLoading ? (
        <LoaderCircle className="mx-auto size-5 animate-spin text-muted-foreground" />
      ) : servers.isError ? (
        <div role="alert" className="flex items-center justify-between gap-3 text-muted-foreground">
          {servers.error instanceof FetchJsonError && servers.error.status === 403
            ? t("mcp.unavailable")
            : t("page.loadFailedFallback")}
          <Button variant="outline" onClick={refresh}>
            {t("page.retry")}
          </Button>
        </div>
      ) : servers.data?.length ? (
        <div className="flex flex-col gap-4">
          {servers.data.map((s) => (
            <ServerCard
              key={s.id}
              server={s}
              refresh={refresh}
              setFailure={setFailure}
              busy={busy}
              run={run}
            />
          ))}
        </div>
      ) : (
        <div className="flex flex-col items-center rounded-16 border border-dashed border-border bg-surface-muted/30 px-5 py-12 text-center">
          <ConnectionArt />
          <h3 className="mt-6 text-section">{t("mcp.empty")}</h3>
          <p className="mt-1 mb-5 text-muted-foreground">{t("mcp.emptyDetail")}</p>
          {add}
        </div>
      )}
      {!!servers.data?.length && (
        <p className="flex items-start gap-2 text-aux text-muted-foreground">
          <Clock3 className="mt-1 size-3.5 shrink-0" />
          {t("mcp.note")}
        </p>
      )}
    </div>
  );
}

function ServerCard({
  server: s,
  refresh,
  setFailure,
  busy,
  run,
}: RunProps & {
  setFailure: (name: string) => void;
  server: Server;
  refresh: () => Promise<void>;
}) {
  const { t } = useTranslation("settings");
  const [confirm, setConfirm] = useState(false);
  const [pending, setPending] = useState(false);

  const [expanded, setExpanded] = useState(true);
  const [filter, setFilter] = useState("");
  const [active, setActive] = useState("");
  const ready = s.status === "ready";
  async function updateConnection(reconnect = false) {
    setPending(true);
    setFailure("");
    try {
      await fetchJson(api + "/" + encodeURIComponent(s.id) + (reconnect ? "/reconnect" : ""), {
        method: reconnect ? "POST" : "DELETE",
        fallback: t("mcp.error"),
      });
    } catch {
      setFailure(s.name);
    } finally {
      await refresh();
      setPending(false);
    }
  }
  const matches = s.tools
    .map((name, index) => ({ name, index }))
    .filter(({ name, index }) =>
      (name + " " + (s.descriptions?.[index] ?? ""))
        .toLowerCase()
        .includes(filter.trim().toLowerCase()),
    );
  return (
    <section
      className="min-w-0 overflow-hidden rounded-16 border border-border"
      aria-label={s.name}
    >
      <div className="flex items-center gap-3 bg-surface-muted/40 p-4 sm:px-5 sm:py-5">
        <div className="grid size-11 shrink-0 place-items-center rounded-12 border border-primary/15 bg-primary/10 text-primary-text">
          <ServerIcon className="size-5" />
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <h3 className="break-all text-section">{s.name}</h3>
            <span
              role="status"
              className={cn(
                "inline-flex items-center gap-2 rounded-full px-2 py-1 text-badge",
                ready
                  ? "bg-success-bg text-success-fg"
                  : s.status === "failed"
                    ? "bg-destructive/10 text-destructive"
                    : "bg-primary/10 text-primary-text",
              )}
            >
              <span className="size-1.5 rounded-full bg-current" />
              {t(`mcp.${s.status}`)}
            </span>
          </div>
          <div className="mt-1 flex min-w-0 items-center gap-2 text-aux text-muted-foreground">
            <span className="truncate" title={s.host}>
              {s.host}
            </span>
            <span>·</span>
            <span className="shrink-0">{t(`mcp.${s.auth}`)}</span>
          </div>
        </div>
        <IconButton
          label={t("mcp.remove")}
          icon={<Unplug />}
          onClick={() => setConfirm(!confirm)}
          aria-expanded={confirm}
        />
      </div>
      {confirm && (
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border p-4 text-aux">
          <span>{t("mcp.warnRemove")}</span>
          <div className="flex gap-2">
            <Button size="sm" variant="outline" onClick={() => setConfirm(false)}>
              {t("mcp.cancel")}
            </Button>
            <Button size="sm" disabled={pending} onClick={() => void updateConnection()}>
              {t("mcp.removeConfirm")}
            </Button>
          </div>
        </div>
      )}
      {s.status === "failed" && (
        <div className="border-t border-border p-4">
          {s.auth === "oauth" && isElectronShell() ? (
            <BrowserSetup />
          ) : (
            <Button disabled={pending} onClick={() => void updateConnection(true)}>
              {t("mcp.reconnect")}
            </Button>
          )}
        </div>
      )}
      {s.status === "authorizing" &&
        s.authorize &&
        (isElectronShell() ? (
          <div className="p-4">
            <BrowserSetup />
          </div>
        ) : (
          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border p-5">
            <span className="text-muted-foreground">{t("mcp.oauthHelp")}</span>
            <Button asChild>
              <a href={s.authorize} referrerPolicy="no-referrer">
                {t("mcp.signIn")}
                <ArrowUpRight />
              </a>
            </Button>
          </div>
        ))}
      {ready && (
        <div className="border-t border-border px-4 sm:px-5">
          <button
            type="button"
            aria-expanded={expanded}
            onClick={() => setExpanded(!expanded)}
            className="flex w-full items-center gap-2 py-4 text-aux text-muted-foreground hover:text-foreground"
          >
            <Wrench className="size-3.5" />
            {t("mcp.tools", { total: s.tools.length })}
            <ChevronDown
              className={cn("ml-auto size-4 transition-transform", !expanded && "-rotate-90")}
            />
          </button>
          {expanded && (
            <>
              {s.tools.length > 6 && (
                <div className="relative mb-2">
                  <Search className="absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
                  <Input
                    aria-label={t("mcp.search")}
                    className="pl-9"
                    placeholder={t("mcp.search")}
                    value={filter}
                    onChange={(e) => setFilter(e.target.value)}
                  />
                </div>
              )}
              {!matches.length && (
                <p className="pb-4 text-muted-foreground">
                  {t(s.tools.length ? "mcp.noMatch" : "mcp.noTools")}
                </p>
              )}
              <div className="divide-y divide-border pb-1">
                {matches.map(({ name, index }) => {
                  const description = s.descriptions?.[index];
                  return (
                    <div key={name}>
                      <button
                        type="button"
                        className="group flex w-full items-center gap-3 py-3 text-left"
                        onClick={() => setActive(active === name ? "" : name)}
                        aria-expanded={active === name}
                      >
                        <span className="grid size-9 shrink-0 place-items-center rounded-8 bg-surface-muted text-muted-foreground group-hover:text-primary-text">
                          <Box className="size-4" />
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="block break-all font-mono text-ui">{name}</span>
                          {description && (
                            <span
                              className={cn(
                                "mt-1 block break-words text-aux text-muted-foreground",
                                active !== name && "line-clamp-2",
                              )}
                            >
                              {description}
                            </span>
                          )}
                        </span>
                        <span className="flex items-center gap-1 text-aux text-muted-foreground group-hover:text-primary-text">
                          {active !== name && t("mcp.test")}
                          <ChevronRight
                            className={cn(
                              "size-4 transition-transform",
                              active === name && "rotate-90",
                            )}
                          />
                        </span>
                      </button>
                      {active === name && (
                        <ToolCall
                          server={s}
                          busy={busy}
                          run={run}
                          tool={name}
                          schema={s.schemas?.[index]}
                          close={() => setActive("")}
                        />
                      )}
                    </div>
                  );
                })}
              </div>
            </>
          )}
        </div>
      )}
    </section>
  );
}

function AddServer({ back, done }: { back: () => void; done: () => Promise<void> }) {
  const { t } = useTranslation("settings");
  const [mode, setMode] = useState<Server["auth"]>("oauth");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [advanced, setAdvanced] = useState(false);
  const browserOnly = mode === "oauth" && isElectronShell();
  const callback = window.location.origin + api + "/callback";
  useSettingsBack(() => {
    if (!pending) back();
  });
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (browserOnly) return;
    const fields = new FormData(e.currentTarget);
    setPending(true);
    setError("");
    try {
      await fetchJson(api, {
        method: "POST",
        fallback: t("mcp.error"),
        json: {
          name: fields.get("name"),
          url: fields.get("url"),
          auth: {
            kind: mode,
            token: fields.get("token") || undefined,
            clientId: fields.get("clientId") || undefined,
          },
        },
      });
      await done();
    } catch (cause) {
      setError(
        t(
          cause instanceof FetchJsonError && cause.code === "issuer_required"
            ? "mcp.issuerRequired"
            : "mcp.error",
        ),
      );
    } finally {
      setPending(false);
    }
  }
  return (
    <form onSubmit={submit} className="flex min-w-0 flex-col gap-5 text-ui">
      <div className="flex items-center gap-2">
        <IconButton
          type="button"
          disabled={pending}
          label={t("mcp.back")}
          icon={<ArrowLeft />}
          onClick={back}
        />
        <h2 className="text-title">{t("mcp.add")}</h2>
      </div>
      <label className="flex flex-col gap-2">
        {t("mcp.name")}
        <Input
          name="name"
          required
          maxLength={20}
          pattern="[a-zA-Z][a-zA-Z0-9_\-]{0,19}"
          title={t("mcp.nameHint")}
          placeholder="docs"
          autoComplete="off"
        />
      </label>
      <div className="space-y-2">
        <div className="flex items-center justify-between gap-2">
          <label htmlFor="mcp-url">{t("mcp.url")}</label>
          <span className="text-aux text-muted-foreground">Streamable HTTP</span>
        </div>
        <div className="relative">
          <Link2 className="absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            id="mcp-url"
            className="pl-9"
            name="url"
            type="url"
            required
            pattern="https://.+"
            placeholder="https://example.com/mcp"
            autoComplete="off"
          />
        </div>
      </div>
      <fieldset className="min-w-0 space-y-3">
        <legend className="mb-2">{t("mcp.auth")}</legend>
        <div className="grid grid-cols-3 gap-2">
          {(["oauth", "bearer", "none"] as const).map((kind) => {
            const Icon =
              kind === "oauth" ? ShieldCheck : kind === "bearer" ? KeyRound : LockKeyholeOpen;
            return (
              <label
                key={kind}
                className={cn(
                  "flex min-h-12 cursor-pointer flex-col items-center justify-center gap-2 rounded-12 border px-1 py-2 text-aux transition-colors focus-within:outline-2 focus-within:outline-ring sm:flex-row sm:text-ui",
                  mode === kind
                    ? "border-primary bg-primary/5 text-primary-text"
                    : "border-border hover:bg-surface-muted",
                )}
              >
                <input
                  type="radio"
                  name="mode"
                  className="sr-only"
                  checked={mode === kind}
                  onChange={() => {
                    setMode(kind);
                    setError("");
                  }}
                />
                <Icon className="size-4" />
                {t(`mcp.${kind}`)}
              </label>
            );
          })}
        </div>
        {mode === "oauth" &&
          (browserOnly ? (
            <BrowserSetup />
          ) : (
            <div className="space-y-3">
              <p className="text-aux text-muted-foreground">{t("mcp.oauthHelp")}</p>
              <button
                type="button"
                onClick={() => setAdvanced(!advanced)}
                aria-expanded={advanced}
                className="flex items-center gap-1 text-aux text-primary-text"
              >
                <ChevronRight className={cn("size-4", advanced && "rotate-90")} />
                {t("mcp.advanced")}
              </button>
              <div hidden={!advanced} className="space-y-3 rounded-12 bg-surface-muted/60 p-4">
                <label className="flex flex-col gap-2">
                  {t("mcp.client")}
                  <Input name="clientId" autoComplete="off" />
                </label>
                <div className="text-aux text-muted-foreground">
                  {t("mcp.callback")}
                  <div className="mt-1 flex items-center justify-between gap-2">
                    <code className="break-all text-foreground">{callback}</code>
                    <CopyValue value={callback} />
                  </div>
                </div>
              </div>
            </div>
          ))}
        {mode === "bearer" && (
          <label className="flex flex-col gap-2">
            {t("mcp.token")}
            <Input name="token" type="password" autoComplete="off" required />
          </label>
        )}
      </fieldset>
      {error && (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}
      <div className="flex flex-wrap items-center justify-between gap-4 border-t border-border pt-5">
        <p className="flex items-center gap-2 text-aux text-muted-foreground">
          <ShieldCheck className="size-4" />
          {t("mcp.trust")}
        </p>
        <div className="ml-auto flex gap-2">
          <Button type="button" disabled={pending} variant="outline" onClick={back}>
            {t("mcp.cancel")}
          </Button>
          <Button type="submit" disabled={pending || browserOnly}>
            {pending ? <LoaderCircle className="animate-spin" /> : <PlugZap />}
            {t(pending ? "mcp.connecting" : "mcp.connect")}
          </Button>
        </div>
      </div>
    </form>
  );
}

function ToolCall({
  server,
  busy,
  run,
  tool,
  schema,
  close,
}: RunProps & {
  server: Server;
  tool: string;
  schema?: Record<string, unknown>;
  close: () => void;
}) {
  const { t } = useTranslation("settings");
  const [args, setArgs] = useState("{}");
  const [invalid, setInvalid] = useState(false);
  const [showSchema, setShowSchema] = useState(false);
  useSettingsBack(close);
  const noArgs =
    schema?.additionalProperties === false &&
    !schema.patternProperties &&
    Object.keys(schema.properties ?? {}).length === 0;
  function call() {
    try {
      const input = JSON.parse(args);
      if (!input || Array.isArray(input) || typeof input !== "object") throw new Error();
    } catch {
      setInvalid(true);
      return;
    }
    void run({ server, tool, args });
  }
  return (
    <div className="mb-4 space-y-3 rounded-12 bg-surface-muted/60 p-4">
      <div className="flex items-center justify-between gap-2 text-aux">
        <span>{t(noArgs ? "mcp.noArgs" : "mcp.args")}</span>
        {schema && (
          <button
            type="button"
            aria-expanded={showSchema}
            onClick={() => setShowSchema(!showSchema)}
            className="flex items-center gap-1 text-muted-foreground hover:text-foreground"
          >
            <Braces className="size-4" />
            {t("mcp.schema")}
          </button>
        )}
      </div>
      {showSchema && (
        <pre className="max-h-40 overflow-auto text-aux">{JSON.stringify(schema, null, 2)}</pre>
      )}
      {!noArgs && (
        <Textarea
          className="max-h-48 bg-app-canvas font-mono"
          aria-label={t("mcp.args")}
          spellCheck={false}
          readOnly={busy}
          value={args}
          onChange={(e) => {
            setArgs(e.target.value);
            setInvalid(false);
          }}
        />
      )}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-aux text-muted-foreground">{t("mcp.warning")}</p>
        <Button type="button" size="sm" disabled={busy} onClick={() => void call()}>
          {busy ? <LoaderCircle className="animate-spin" /> : <Play />}
          {t(busy ? "mcp.running" : "mcp.run")}
        </Button>
      </div>
      {invalid && (
        <p role="alert" className="text-destructive">
          {t("mcp.invalid")}
        </p>
      )}
    </div>
  );
}
