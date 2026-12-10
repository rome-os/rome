// @rstest-environment jsdom
import { afterEach, describe, expect, it, rs } from "@rstest/core";
import {
  claimFrontendReload,
  FRONTEND_RELOAD_KEY,
  fetchServedPage,
  fetchServedVersion,
  newerFrontend,
} from "./newer-frontend";

function page(...scripts: string[]): Document {
  const tags = scripts.map((src) => `<script defer src="${src}"></script>`).join("");
  return new DOMParser().parseFromString(`<html><head>${tags}</head></html>`, "text/html");
}

afterEach(() => {
  window.sessionStorage.clear();
  rs.unstubAllGlobals();
  rs.restoreAllMocks();
});

describe("newerFrontend", () => {
  it("is null while the page loaded every served script", () => {
    const loaded = page(
      "/runtime-config.js",
      "/static/js/lib-react.1a.js",
      "/static/js/index.2b.js",
    );
    // A chunk loaded since does not count, nor a script from another origin.
    loaded.head.append(Object.assign(loaded.createElement("script"), { src: "/static/js/9.c.js" }));
    const served = page(
      "/static/js/index.2b.js",
      "/static/js/lib-react.1a.js",
      "/runtime-config.js",
      "https://www.googletagmanager.com/gtag/js",
    );
    expect(newerFrontend(served, loaded)).toBeNull();
  });

  it("names the served scripts once one of them is new to the page", () => {
    const loaded = page("/runtime-config.js", "/static/js/index.2b.js");
    const served = page("/static/js/index.3c.js", "/runtime-config.js");
    expect(newerFrontend(served, loaded)).toBe("/runtime-config.js /static/js/index.3c.js");
  });

  it("is null for a served page with no scripts, as an error page", () => {
    expect(newerFrontend(page(), page("/static/js/index.2b.js"))).toBeNull();
  });
});

describe("fetchServedPage", () => {
  it("reads the served HTML page", async () => {
    const fetch = rs.fn(
      async () =>
        new Response('<script src="/static/js/index.3c.js"></script>', {
          headers: { "content-type": "text/html; charset=utf-8" },
        }),
    );
    rs.stubGlobal("fetch", fetch);
    const served = await fetchServedPage();
    expect(served?.querySelector("script")?.getAttribute("src")).toBe("/static/js/index.3c.js");
    expect(fetch).toHaveBeenCalledWith("/", expect.objectContaining({ cache: "no-store" }));
  });

  it("is null when the server answers with an error or no page", async () => {
    rs.stubGlobal("fetch", async () => new Response("bad gateway", { status: 502 }));
    expect(await fetchServedPage()).toBeNull();
    rs.stubGlobal("fetch", async () => {
      throw new TypeError("Failed to fetch");
    });
    expect(await fetchServedPage()).toBeNull();
  });
});

describe("fetchServedVersion", () => {
  it("reads the release the server runs, and null without one", async () => {
    rs.stubGlobal("fetch", async () => Response.json({ version: "1.1.257", sha: "abc" }));
    expect(await fetchServedVersion()).toBe("1.1.257");
    rs.stubGlobal("fetch", async () => Response.json({ version: null }));
    expect(await fetchServedVersion()).toBeNull();
    rs.stubGlobal("fetch", async () => new Response("", { status: 503 }));
    expect(await fetchServedVersion()).toBeNull();
  });
});

describe("claimFrontendReload", () => {
  it("reloads once per frontend, and again for a later one", () => {
    expect(claimFrontendReload("/static/js/index.3c.js")).toBe(true);
    expect(claimFrontendReload("/static/js/index.3c.js")).toBe(false);
    expect(claimFrontendReload("/static/js/index.4d.js")).toBe(true);
    expect(window.sessionStorage.getItem(FRONTEND_RELOAD_KEY)).toBe("/static/js/index.4d.js");
  });

  it("does not reload when storage is blocked", () => {
    rs.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError");
    });
    expect(claimFrontendReload("/static/js/index.3c.js")).toBe(false);
  });
});
