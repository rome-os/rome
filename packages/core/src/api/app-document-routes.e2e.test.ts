/**
 * Black-box regression: `buildApp` mounts the SPA shell (`mountSpa` in
 * `api/index.ts`) with per-app social meta on `/apps/*` and `/full/apps/*`
 * document routes, swapped via `buildAppSocialCard` +
 * `renderSocialMeta` (`api/app-social-card.ts`, `lib/social-meta.ts`).
 * The same routes swap the home-screen manifest, icon and name
 * (`api/app-home-screen.ts`, `renderAppIdentity`). Everything else — unknown
 * apps, non-app SPA routes, static assets — must keep serving the shell/asset
 * unchanged.
 *
 * The fixture drives the real production `buildApp` against a temp
 * `webRoot` so a future regression in the mount order, the social-meta
 * swap, or the static-vs-fallback precedence breaks this test without it
 * needing to mirror that wiring itself.
 */
import { afterAll, describe, expect, it } from "@rstest/core";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildApp } from "./index.js";
import type { ApiConfig, ApiDeps } from "./deps.js";
import type { AppCatalog } from "../apps/catalog.js";
import type { AppView, ResolvedApp } from "../apps/state.js";
import { buildTestDeps, createTestDb } from "../test/helpers.js";

const INDEX_HTML = `<html><head>
<!-- rome:app-identity:start -->
<link rel="manifest" href="/manifest.webmanifest" />
<link rel="apple-touch-icon" href="/apple-touch-icon.png" />
<meta name="apple-mobile-web-app-title" content="Rome" />
<meta name="application-name" content="Rome" />
<!-- rome:app-identity:end -->
<title>Rome</title>
<!-- rome:social:start -->
<meta property="og:title" content="Rome OS - Enjoy your life with Rome" />
<meta property="og:image" content="https://romeos.cc/public-og-20260825.jpg" />
<!-- rome:social:end -->
</head><body></body></html>`;

const webRoot = mkdtempSync(path.join(os.tmpdir(), "rome-app-document-routes-"));
writeFileSync(path.join(webRoot, "index.html"), INDEX_HTML, "utf8");
writeFileSync(path.join(webRoot, "icon.svg"), "<svg></svg>", "utf8");

const testDb = createTestDb();
afterAll(() => {
  testDb.close();
  rmSync(webRoot, { recursive: true, force: true });
});

function buildRedditFixture(): ResolvedApp {
  return {
    appId: "reddit",
    state: "installed",
    enabled: true,
    firstParty: false,
    source: { mode: "bundle", path: "/tmp/unused" },
    installedHash: "0".repeat(64),
    installedVersion: "0.0.1",
    lastError: null,
    updatedAt: new Date(0).toISOString(),
    manifest: {
      id: "reddit",
      version: "0.0.1",
      description: 'Watches <subreddits> & "more"',
      tagline: 'Watches <subreddits> & "more"',
      agents: [],
      actions: [],
      skills: [],
      hooks: [],
    },
    rootPath: "/tmp/unused",
    resolveRoot: "/tmp/unused",
    displayName: "Reddit Radar",
    iconAbsolutePath: undefined,
    artifacts: { agent: [], action: [], skill: [], hook: [] },
    web: {
      assetVersion: "abcdef123456",
      distPath: "/tmp/unused",
      entry: "index.js",
      styles: [],
      displayName: "Reddit Radar",
    } as unknown as ResolvedApp["web"],
    api: null,
    db: null,
  };
}

async function buildTestHost() {
  const map = new Map<string, ResolvedApp>([["reddit", buildRedditFixture()]]);
  const catalog = {
    get: (appId: string): AppView | ResolvedApp | null => map.get(appId) ?? null,
    list: () => Array.from(map.values()),
    subscribe: () => () => {},
  } as unknown as AppCatalog;
  const deps: ApiDeps = { ...(await buildTestDeps(testDb.db)), appCatalog: catalog };
  const config: ApiConfig = { port: 0, host: "127.0.0.1", webRoot };
  return { app: buildApp(deps, config).app, deps };
}

const HEADERS = { host: "jessie.romeos.cc", "x-forwarded-proto": "https" };

describe("shared chat pages through buildApp", () => {
  it("serves a share page with noindex, and the dashboard without it", async () => {
    const { app } = await buildTestHost();
    const share = await app.request("/share/some-token", { headers: HEADERS });
    expect(share.status).toBe(200);
    expect(share.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    const read = await app.request("/api/share/missing-token", { headers: HEADERS });
    expect(read.status).toBe(404);
    expect(read.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    const dashboard = await app.request("/dashboard", { headers: HEADERS });
    expect(dashboard.headers.get("x-robots-tag")).toBeNull();
  });
});

describe("shared chat cards through buildApp", () => {
  const share = async (deps: ApiDeps, id: string, title: string) => {
    const chat = `chat-${id}`;
    await deps.webchatRepo.createSession(chat, "Lisbon");
    return deps.webchatRepo.createSharedChat({
      id,
      sessionId: chat,
      title,
      snapshot: JSON.stringify({ mainSessionId: chat, messages: [], traces: {} }),
      layout: "[]",
    });
  };

  it("titles a live share's card by the share, with the fixed line and the shell's image", async () => {
    const { app, deps } = await buildTestHost();
    await share(deps, "live-token", "Lisbon in three days <for two>");
    const res = await app.request("/share/live-token", { headers: HEADERS });
    expect(res.status).toBe(200);
    expect(res.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    const body = await res.text();
    expect(body).toContain("<title>Lisbon in three days &lt;for two&gt; · Rome</title>");
    expect(body).toContain(
      '<meta property="og:title" content="Lisbon in three days &lt;for two&gt;" />',
    );
    expect(body).toContain(
      '<meta property="og:description" content="From Rome · Your personal assistant" />',
    );
    expect(body).toContain(
      '<meta property="og:url" content="https://jessie.romeos.cc/share/live-token" />',
    );
    expect(body).toContain('<meta name="twitter:card" content="summary_large_image" />');
    expect(body).toContain(
      '<meta property="og:image" content="https://romeos.cc/public-og-20260825.jpg" />',
    );
  });

  it("cuts a long share title short", async () => {
    const { app, deps } = await buildTestHost();
    await share(deps, "long-token", `A ${"very ".repeat(30)}long plan`);
    const body = await (await app.request("/share/long-token", { headers: HEADERS })).text();
    const title = body.match(/<meta property="og:title" content="([^"]*)"/)?.[1] ?? "";
    expect(title.length).toBe(70);
    expect(title.endsWith("…")).toBe(true);
  });

  it("serves the generic card for a revoked or unknown share", async () => {
    const { app, deps } = await buildTestHost();
    await share(deps, "gone-token", "Private plan");
    await deps.webchatRepo.revokeSharedChat("gone-token");
    for (const path of ["/share/gone-token", "/share/no-such-token"]) {
      const res = await app.request(path, { headers: HEADERS });
      expect(res.status).toBe(200);
      expect(res.headers.get("x-robots-tag")).toBe("noindex, nofollow");
      const body = await res.text();
      expect(body).toBe(INDEX_HTML);
      expect(body).not.toContain("Private plan");
    }
  });
});

describe("app document routes through buildApp", () => {
  it("swaps the shell's social meta for a routed app on /full/apps/:id", async () => {
    const { app } = await buildTestHost();
    const res = await app.request("/full/apps/reddit", { headers: HEADERS });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-cache");
    const body = await res.text();
    // The document title carries the site name; og:title does not, because every
    // platform renders the site beside the card.
    expect(body).toContain("<title>Reddit Radar · Rome</title>");
    expect(body).toContain('<meta property="og:title" content="Reddit Radar" />');
    expect(body).toContain(
      '<meta property="og:description" content="Watches &lt;subreddits&gt; &amp; &quot;more&quot;" />',
    );
    expect(body).toContain(
      '<meta property="og:url" content="https://jessie.romeos.cc/full/apps/reddit" />',
    );
    expect(body).not.toContain("Rome OS - Enjoy your life with Rome");
  });

  it("swaps meta for embedded /apps/:id sub-paths too", async () => {
    const { app } = await buildTestHost();
    const res = await app.request("/apps/reddit/posts/1", { headers: HEADERS });
    const body = await res.text();
    expect(body).toContain(
      '<meta property="og:url" content="https://jessie.romeos.cc/apps/reddit/posts/1" />',
    );
  });

  it("keeps the static shell for an unknown app and for non-app SPA routes", async () => {
    const { app } = await buildTestHost();
    for (const routePath of ["/full/apps/nope", "/dashboard"]) {
      const res = await app.request(routePath, { headers: HEADERS });
      expect(res.status).toBe(200);
      const body = await res.text();
      expect(body).toContain("<title>Rome</title>");
      expect(body).toContain(
        '<meta property="og:title" content="Rome OS - Enjoy your life with Rome" />',
      );
    }
  });

  it("swaps the home-screen manifest and name for a routed app", async () => {
    const { app } = await buildTestHost();
    for (const routePath of ["/full/apps/reddit", "/apps/reddit/posts/1"]) {
      const body = await (await app.request(routePath, { headers: HEADERS })).text();
      expect(body).toContain('<link rel="manifest" href="/app-manifest/reddit.webmanifest" />');
      expect(body).toContain('<meta name="apple-mobile-web-app-title" content="Reddit Radar" />');
      expect(body).not.toContain('<meta name="apple-mobile-web-app-title" content="Rome" />');
      // The fixture has no icon, so Rome's own touch icon stays.
      expect(body).toContain('<link rel="apple-touch-icon" href="/apple-touch-icon.png" />');
    }
  });

  it("keeps Rome's home-screen identity for unknown apps and non-app routes", async () => {
    const { app } = await buildTestHost();
    for (const routePath of ["/full/apps/nope", "/dashboard"]) {
      const body = await (await app.request(routePath, { headers: HEADERS })).text();
      expect(body).toContain('<link rel="manifest" href="/manifest.webmanifest" />');
      expect(body).toContain('<meta name="apple-mobile-web-app-title" content="Rome" />');
    }
  });

  it("serves the app's manifest without a session", async () => {
    const { app } = await buildTestHost();
    const res = await app.request("/app-manifest/reddit.webmanifest", { headers: HEADERS });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      start_url: "/full/apps/reddit",
      name: "Reddit Radar",
    });
  });

  it("still serves static assets ahead of the SPA fallback", async () => {
    const { app } = await buildTestHost();
    const res = await app.request("/icon.svg", { headers: HEADERS });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("<svg></svg>");
  });

  it("points the social meta at the generated card once one has been rendered", async () => {
    const { app, deps } = await buildTestHost();
    await deps.ogImageStore.write("reddit", Buffer.from("png"));
    const res = await app.request("/full/apps/reddit", { headers: HEADERS });
    const body = await res.text();
    expect(body).toContain(
      '<meta property="og:image" content="https://jessie.romeos.cc/app-og/reddit.png?v=',
    );
    expect(body).toContain(
      '<meta name="twitter:image" content="https://jessie.romeos.cc/app-og/reddit.png?v=',
    );
  });
});
