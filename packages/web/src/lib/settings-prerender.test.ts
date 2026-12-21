// @rstest-environment jsdom
import { expect, it, rs } from "@rstest/core";

it("defers page visits until the native host opens the prepared document", async () => {
  rs.resetModules();
  const analytics = await import("./analytics");
  const prerender = await import("./settings-prerender");
  const agent = rs.spyOn(navigator, "userAgent", "get").mockReturnValue("WebView RomeAndroid/1");
  const original = window.location.href;
  try {
    window.history.replaceState(null, "", "/settings/general?romePrerender=1&hideSidebar=1");
    window.__ROME_RUNTIME_CONFIG__ = { gaMeasurementId: "G-TEST" };
    prerender.prepareSettingsPrerender();
    prerender.afterSettingsPrerender(analytics.initAnalytics);
    expect(window.location.search).toBe("?hideSidebar=1");
    expect(document.documentElement.dataset.romeSettingsPrerender).toBe("waiting");
    expect(document.documentElement.dataset.romeSettingsPrerenderRouting).toBe("1");
    expect(window.gtag).toBeUndefined();

    window.dispatchEvent(new Event("rome:settings-open"));
    window.dispatchEvent(new Event("rome:settings-open"));
    expect(document.documentElement.dataset.romeSettingsPrerender).toBe("open");
    expect(document.querySelectorAll('script[src*="googletagmanager"]')).toHaveLength(1);
  } finally {
    agent.mockRestore();
    window.history.replaceState(null, "", original);
    window.__ROME_ANALYTICS_IDLE_ABORT__?.abort();
    window.__ROME_RUNTIME_CONFIG__ = undefined;
    window.dataLayer = undefined;
    window.gtag = undefined;
    delete document.documentElement.dataset.romeSettingsPrerender;
    delete document.documentElement.dataset.romeSettingsPrerenderRouting;
    document.querySelector('script[src*="googletagmanager"]')?.remove();
  }
});
