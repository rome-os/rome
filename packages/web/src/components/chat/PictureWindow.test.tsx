// @rstest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { MemoryRouter } from "react-router-dom";
import { ThemeProvider } from "@/hooks/use-theme";
import en from "@/i18n/locales/en/chat.json";
import ChatMarkdown from "./ChatMarkdown";
import { PictureWindow } from "./PictureWindow";

const view = (overrides: Record<string, unknown> = {}) => ({
  pictures: [
    { src: "https://example.com/a.png", alt: "First" },
    { src: "https://example.com/b.png", alt: "" },
  ],
  index: 1,
  dark: true,
  theme: "ember",
  locale: "en",
  ...overrides,
});
const address = (value: unknown) => {
  window.location.hash = encodeURIComponent(JSON.stringify(value));
};

afterEach(() => {
  cleanup();
  rs.restoreAllMocks();
  window.location.hash = "";
  Reflect.deleteProperty(window, "rome");
  document.documentElement.classList.remove("dark");
});

describe("PictureWindow", () => {
  const shown = () => document.querySelector<HTMLImageElement>("img[data-preview-current]")!;

  it("starts at the picture in its address, in the dashboard's look, and names it", () => {
    address(view());
    render(<PictureWindow />);
    expect(shown().src).toBe("https://example.com/b.png");
    expect(document.title).toBe("b.png");
    expect(document.documentElement.classList.contains("dark")).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Previous picture" }));
    expect(shown().src).toBe("https://example.com/a.png");
    expect(document.title).toBe("First");
  });

  it("takes the default look for a theme only a newer Rome has", () => {
    address(view({ theme: "from-the-future" }));
    render(<PictureWindow />);
    expect(document.documentElement.dataset.theme).toBe("ember");
  });

  it("shows the pictures of a new address in place", async () => {
    address(view());
    render(<PictureWindow />);
    address(view({ pictures: [{ src: "https://example.com/c.png", alt: "" }], index: 0 }));
    await act(async () => {
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });
    expect(shown().src).toBe("https://example.com/c.png");
    expect(screen.queryByRole("button", { name: "Next picture" })).toBeNull();
    expect(screen.getByRole("button", { name: "Download" })).toBeTruthy();
  });

  it("leaves closing to the window and Esc, not to a click beside the picture", () => {
    const close = rs.spyOn(window, "close").mockImplementation(() => {});
    address(view());
    const { container } = render(<PictureWindow />);
    expect(screen.queryByRole("button", { name: "Close" })).toBeNull();
    fireEvent.click(container.querySelector("[data-preview-state]")!);
    expect(close).not.toHaveBeenCalled();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(close).toHaveBeenCalledOnce();
  });

  it("speaks the app's language, and says so when a picture does not load", async () => {
    address(view({ locale: "zh-Hans" }));
    render(<PictureWindow />);
    expect(screen.getByLabelText("Loading")).toBeTruthy();
    fireEvent.error(shown());
    expect((await screen.findByRole("alert")).textContent).toBe("图片无法显示");
  });
});

describe("a chat picture in the desktop app", () => {
  const i18n = createInstance();
  void i18n.init({ lng: "en", resources: { en: { chat: en } } });

  beforeEach(() => {
    for (const [name, value] of Object.entries({
      complete: true,
      naturalHeight: 100,
      naturalWidth: 200,
    }))
      Object.defineProperty(HTMLImageElement.prototype, name, {
        configurable: true,
        get: () => value,
      });
    Object.defineProperty(HTMLImageElement.prototype, "currentSrc", {
      configurable: true,
      get(this: HTMLImageElement) {
        return this.src;
      },
    });
    HTMLImageElement.prototype.decode = () => Promise.resolve();
    HTMLDialogElement.prototype.showModal = function showModal() {
      this.setAttribute("open", "");
    };
    HTMLDialogElement.prototype.close = function close() {
      this.removeAttribute("open");
    };
  });
  afterEach(() => {
    for (const name of ["complete", "naturalHeight", "naturalWidth", "currentSrc"])
      delete (HTMLImageElement.prototype as unknown as Record<string, unknown>)[name];
  });

  const openSecond = async () => {
    render(
      <I18nextProvider i18n={i18n}>
        <ThemeProvider>
          <MemoryRouter>
            <ChatMarkdown>
              {"![A](https://example.com/a.jpg)\n\n![B](https://example.com/b.jpg)"}
            </ChatMarkdown>
          </MemoryRouter>
        </ThemeProvider>
      </I18nextProvider>,
    );
    const button = await screen.findByRole("button", { name: "Preview: B" });
    await act(async () => {
      fireEvent.click(button);
    });
  };

  it("opens the message's pictures in the app's window, with no layer over the chat", async () => {
    const open = rs.fn(async () => {});
    window.rome = { pictures: { open } };
    await openSecond();
    expect(open).toHaveBeenCalledExactlyOnceWith({
      pictures: [
        { src: "https://example.com/a.jpg", alt: "A" },
        { src: "https://example.com/b.jpg", alt: "B" },
      ],
      index: 1,
      dark: false,
      theme: expect.any(String),
    });
    expect(document.querySelector("dialog[open]")).toBeNull();
  });

  it("opens over the chat when the app has no such window, or its window refuses", async () => {
    window.rome = {};
    await openSecond();
    expect(document.querySelector("dialog[open]")).toBeTruthy();
    cleanup();
    window.rome = { pictures: { open: async () => Promise.reject(new Error("no")) } };
    await openSecond();
    expect(document.querySelector("dialog[open]")).toBeTruthy();
  });
});
