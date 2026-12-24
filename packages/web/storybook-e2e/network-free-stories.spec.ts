import { expect, test } from "@playwright/test";

function watchServiceRequests(page: import("@playwright/test").Page) {
  const origin = new URL(test.info().project.use.baseURL as string).origin;
  const requests: string[] = [];

  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.origin !== origin || url.pathname.startsWith("/api/")) requests.push(url.href);
  });

  return requests;
}

test("network-free stories stay isolated and issue no service requests", async ({ page }) => {
  const requests = watchServiceRequests(page);

  await page.goto("/?path=/story/dev-design-styleguide--default");
  const styleGuide = page.frameLocator("#storybook-preview-iframe");
  await expect(
    styleGuide.getByRole("heading", { name: "Design System — Styleguide" }),
  ).toBeVisible();
  await expect(styleGuide.getByRole("heading", { name: "Semantic tokens" })).toHaveCount(1);
  await page.getByRole("switch", { name: "compareModes" }).press("Space");
  await expect(
    styleGuide.getByText("Light and dark specimens are shown together for comparison."),
  ).toBeVisible();
  await expect(styleGuide.getByRole("heading", { name: "Semantic tokens" })).toHaveCount(2);

  await page.goto("/iframe.html?id=dev-chat-entries--compact-question&viewMode=story");
  const warm = page.getByRole("button", { name: "Warm" });
  await expect(warm).toHaveAttribute("aria-pressed", "false");
  await warm.focus();
  await page.keyboard.press("Enter");
  await expect(warm).toHaveAttribute("aria-pressed", "true");

  await page.goto("/iframe.html?id=dev-chat-entries--resolved-question&viewMode=story");
  await expect(page.getByRole("button", { name: "Send" })).toHaveCount(0);

  const servicePage = "/iframe.html?viewMode=story&id=dev-connections-service-page--";
  await page.goto(`${servicePage}not-connected`);
  await expect(page.getByRole("heading", { name: "Gmail" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Connect Gmail" })).toBeVisible();

  await page.goto(`${servicePage}one-account`);
  await expect(page.getByText("yu.home@example.com", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: /^Disconnect/ })).toBeVisible();

  await page.goto(`${servicePage}several-accounts`);
  await expect(page.getByRole("button", { name: "Reconnect Gmail" })).toBeVisible();
  await expect(page.getByRole("button", { name: /^Disconnect/ })).toHaveCount(2);

  await page.goto("/iframe.html?id=dev-chat-entries--compact-question&viewMode=story");
  await expect(page.getByRole("button", { name: "Warm" })).toHaveAttribute("aria-pressed", "false");

  expect(requests).toEqual([]);
});
