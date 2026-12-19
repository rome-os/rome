// @rstest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, describe, expect, it, rs } from "@rstest/core";
import i18n from "@/i18n";
import OnboardPage from "./OnboardPage";

rs.mock("@/lib/auth-state", () => ({
  AUTH_QUERY_KEY: ["auth-state"],
  useAuthStateSnapshot: () => ({ bootstrap: { phase: "needs-account" } }),
}));

beforeAll(async () => {
  await i18n.changeLanguage("en");
});

afterEach(async () => {
  cleanup();
  rs.restoreAllMocks();
  await act(() => i18n.changeLanguage("en"));
});

function renderOnboard() {
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <OnboardPage />
    </QueryClientProvider>,
  );
}

describe("OnboardPage errors after a language change", () => {
  it("translates a failed request again without sending it again", async () => {
    const fetchMock = rs.spyOn(globalThis, "fetch").mockRejectedValue(new Error("offline"));
    renderOnboard();
    const user = userEvent.setup();
    await user.type(screen.getByLabelText("Username"), "ray");
    await user.type(screen.getByLabelText("Password"), "correct horse");
    await user.click(screen.getByRole("button", { name: "Create account" }));
    expect(await screen.findByText("Network error. Please try again.")).toBeTruthy();
    expect(screen.getByLabelText("Password").getAttribute("aria-invalid")).toBeNull();
    const calls = fetchMock.mock.calls.length;

    await act(() => i18n.changeLanguage("zh-CN"));

    expect(await screen.findByText("网络错误,请重试。")).toBeTruthy();
    expect(fetchMock.mock.calls.length).toBe(calls);
  });

  it("translates a field's validation message again", async () => {
    rs.spyOn(globalThis, "fetch");
    renderOnboard();
    const user = userEvent.setup();
    const username = screen.getByLabelText("Username");
    await user.type(username, "r");
    await user.clear(username);
    await user.tab();
    expect(await screen.findByText("Username is required.")).toBeTruthy();

    await act(() => i18n.changeLanguage("zh-CN"));

    expect(await screen.findByText("请填写用户名。")).toBeTruthy();
  });
});
