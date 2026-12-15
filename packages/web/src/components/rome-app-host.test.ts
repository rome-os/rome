// @rstest-environment jsdom

import { afterEach, describe, expect, it, rs } from "@rstest/core";
import {
  appendScopedStyles,
  loadAppModule,
  prepareShadowMount,
  type RomeAppBootstrap,
} from "./rome-app-host";

afterEach(() => {
  document.body.replaceChildren();
  rs.restoreAllMocks();
});

describe("prepareShadowMount", () => {
  it("maps the app's background compatibility token onto the app canvas", () => {
    const host = document.createElement("div");
    document.body.append(host);

    prepareShadowMount(host);

    const shellCss = host.shadowRoot?.querySelector("style")?.textContent ?? "";
    expect(shellCss).toContain("--background: var(--app-canvas)");
    expect(shellCss).toContain("background-color: var(--background)");
  });

  it("inherits the surrounding canvas for inline chat components", () => {
    const host = document.createElement("div");
    document.body.append(host);

    prepareShadowMount(host, { canvas: "chat" });

    const shellCss = host.shadowRoot?.querySelector("style")?.textContent ?? "";
    expect(shellCss).not.toContain("--background: var(--app-canvas)");
    expect(shellCss).toContain("--background: var(--chat-canvas)");
    expect(shellCss).toContain("--app-canvas: var(--chat-canvas)");
    expect(shellCss).toContain("background-color: transparent");
  });
});

describe("appendScopedStyles", () => {
  it("resolves relative asset URLs against the root-relative stylesheet URL", async () => {
    rs.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        [
          '@import "theme.css";',
          ".a{background:url(images/marker.png)}",
          ".b{background:url('../shared/icon.svg')}",
          '.c{background:url("data:image/png;base64,AAAA")}',
          ".d{background:url(/fonts/x.woff2)}",
          ".e{fill:url(#grad)}",
        ].join("\n"),
      ),
    );
    const host = document.createElement("div");
    document.body.append(host);
    const shadowRoot = host.attachShadow({ mode: "open" });

    await appendScopedStyles(shadowRoot, ["/app-assets/demo/0123456789ab/index.css"]);

    const css = shadowRoot.querySelector("style")?.textContent ?? "";
    const base = `${location.origin}/app-assets/demo`;
    expect(css).toContain(`@import "${base}/0123456789ab/theme.css"`);
    expect(css).toContain(`url("${base}/0123456789ab/images/marker.png")`);
    expect(css).toContain(`url("${base}/shared/icon.svg")`);
    expect(css).toContain('url("data:image/png;base64,AAAA")');
    expect(css).toContain("url(/fonts/x.woff2)");
    expect(css).toContain("url(#grad)");
  });
});

describe("loadAppModule", () => {
  const bootstrap = { appId: "demo" } as RomeAppBootstrap;

  it("downloads the bundle while the stylesheets still download", async () => {
    let finishStyles: (response: Response) => void = () => {};
    rs.spyOn(globalThis, "fetch").mockReturnValue(
      new Promise<Response>((resolve) => {
        finishStyles = resolve;
      }),
    );
    const app = { mount: () => {} };
    const imported: string[] = [];
    const host = document.createElement("div");
    document.body.append(host);
    const shadowRoot = host.attachShadow({ mode: "open" });

    const loading = loadAppModule(
      shadowRoot,
      {
        entryUrl: "/app-assets/demo/1/index.js",
        styleUrls: ["/app-assets/demo/1/index.css"],
        bootstrap,
      },
      async (url) => {
        imported.push(url);
        // The bundle may read its bootstrap as it loads.
        expect(window.__ROME_APP_BOOTSTRAP__).toBe(bootstrap);
        return app;
      },
    );

    await Promise.resolve();
    expect(imported).toEqual(["/app-assets/demo/1/index.js"]);
    expect(shadowRoot.querySelector("style")).toBeNull();

    finishStyles(new Response(".a{color:red}"));
    expect(await loading).toBe(app);
    expect(shadowRoot.querySelector("style")?.textContent).toContain(".a{color:red}");
  });
});
