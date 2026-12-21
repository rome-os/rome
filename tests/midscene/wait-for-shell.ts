import type { Page } from "playwright";

export async function waitForShell(page: Page) {
  // The Account button survives changes to sidebar pins and the Chat link's
  // destination, which can point to a specific conversation after onboarding.
  // Settings marks the sidebar aria-hidden while its dialog is open.
  await page
    .getByRole("button", { name: "Account", exact: true, includeHidden: true })
    .waitFor({ state: "visible", timeout: 60_000 });
}
