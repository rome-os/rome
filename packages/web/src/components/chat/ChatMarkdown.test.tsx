// @rstest-environment jsdom
import { afterEach, describe, expect, it } from "@rstest/core";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { MemoryRouter } from "react-router-dom";
import Markdown from "@/components/markdown";
import { ThemeProvider } from "@/hooks/use-theme";
import en from "@/i18n/locales/en/chat.json";
import zh from "@/i18n/locales/zh-CN/chat.json";
import { CompactTextBlock } from "./entries/TextBlock";
import { ChatBubble } from "./ChatBubble";
import ChatMarkdown from "./ChatMarkdown";

const i18n = createInstance();
await i18n.init({ lng: "en", resources: { en: { chat: en }, "zh-CN": { chat: zh } } });

afterEach(async () => {
  cleanup();
  await i18n.changeLanguage("en");
});

function Message({ text, chat = true }: { text: string; chat?: boolean }) {
  const MarkdownComponent = chat ? ChatMarkdown : Markdown;
  return (
    <I18nextProvider i18n={i18n}>
      <ThemeProvider>
        <MemoryRouter>
          <MarkdownComponent>{text}</MarkdownComponent>
        </MemoryRouter>
      </ThemeProvider>
    </I18nextProvider>
  );
}

describe("ChatMarkdown file images", () => {
  it("keeps unsafe URL protocols out of rendered images and links", () => {
    const { container } = render(
      <Message text={"![Unsafe](javascript:alert%281%29)\n\n[Unsafe](javascript:alert%281%29)"} />,
    );
    expect(container.querySelector('[src^="javascript:"], [href^="javascript:"]')).toBeNull();
  });

  it.each([true, false])("renders file images through the asset API (chat=%s)", (chat) => {
    const path = "projects/demo/调色版/image one.png";
    render(<Message chat={chat} text={`![Preview](</${path}>)\n\n[Open file](</${path}>)`} />);

    const image = screen.getByRole("img", { name: "Preview" }) as HTMLImageElement;
    const source = new URL(image.src);
    expect(source.pathname).toBe("/api/projects/asset/image%20one.png");
    expect(source.searchParams.get("path")).toBe(path);
    expect(screen.getByRole("link", { name: "Open file" }).getAttribute("href")).toBe(
      "/projects/demo/%E8%B0%83%E8%89%B2%E7%89%88/image%20one.png",
    );
    expect(screen.queryByText("Image not available")).toBeNull();
  });
});

describe("ChatMarkdown hexadecimal color previews", () => {
  it("previews complete three- and six-digit inline-code colors", () => {
    const { container } = render(<Message text={"Colors: `#fdfcf9`, `#abc`, and `#A1b2C3`."} />);

    const previews = Array.from(
      container.querySelectorAll<HTMLElement>("[data-chat-color-preview]"),
    );
    expect(previews.map((preview) => preview.dataset.chatColorPreview)).toEqual([
      "#fdfcf9",
      "#abc",
      "#A1b2C3",
    ]);
    expect(previews.map((preview) => preview.style.backgroundColor)).toEqual([
      "rgb(253, 252, 249)",
      "rgb(170, 187, 204)",
      "rgb(161, 178, 195)",
    ]);
    expect(previews.every((preview) => preview.classList.contains("border-border-strong"))).toBe(
      true,
    );
  });

  it("does not preview prose, longer code, fenced code, or unsupported colors", () => {
    const { container } = render(
      <Message
        text={[
          "Bare #fdfcf9.",
          "`background: #fdfcf9` `#abcd` `#12345` `#12345678` `#ggg` `red` `rgb(1 2 3)`",
          "```css",
          "#abc",
          "```",
        ].join("\n\n")}
      />,
    );

    expect(container.querySelector("[data-chat-color-preview]")).toBeNull();
  });

  it("keeps the literal as the inline code's only accessible and copyable text", () => {
    const { container } = render(<Message text={"Color: `#fdfcf9`."} />);
    const code = container.querySelector('[data-streamdown="inline-code"]');
    const preview = code?.querySelector<HTMLElement>("[data-chat-color-preview]");

    expect(code?.textContent).toBe("#fdfcf9");
    expect(preview?.getAttribute("aria-hidden")).toBe("true");
    expect(preview?.hasAttribute("tabindex")).toBe(false);
    expect(preview?.hasAttribute("title")).toBe(false);
  });

  it("leaves hexadecimal inline code unchanged outside chat Markdown", () => {
    const { container } = render(<Message chat={false} text={"Color: `#fdfcf9`."} />);

    expect(container.querySelector("[data-chat-color-preview]")).toBeNull();
    expect(container.querySelector('[data-streamdown="inline-code"]')?.textContent).toBe("#fdfcf9");
  });
});

describe("ChatMarkdown fenced blocks in the sent bubble", () => {
  // The sent bubble re-maps the ink tokens onto its own foreground
  // (globals.css `.rome-bubble-sent > *`) and a fenced block answers
  // with its own on-surface ink (`.rome-bubble-sent
  // [data-chat-code-block]`), or under a theme whose sent ink is pale its
  // label, its plain fences and its action buttons render near-white on the
  // card's near-white page surface (#1328).
  // The restore only binds while the card stays a descendant of a bubble
  // carrying the class, so the DOM contract is what must hold.
  function SentMessage({ text }: { text: string }) {
    return (
      <I18nextProvider i18n={i18n}>
        <ThemeProvider>
          <MemoryRouter>
            <ChatBubble tone="sent">
              <ChatMarkdown>{text}</ChatMarkdown>
            </ChatBubble>
          </MemoryRouter>
        </ThemeProvider>
      </I18nextProvider>
    );
  }

  it("keeps the fenced card a descendant of the sent bubble the ink restore targets", () => {
    const { container } = render(<SentMessage text={"```js\nconst one = 1;\n```"} />);

    const card = container.querySelector('.rome-bubble-sent [data-chat-code-block="code"]');
    expect(card).not.toBeNull();
    // The label whose ink the remap washed out, and the code body it flows to.
    expect(card?.querySelector("button .text-muted-foreground")).not.toBeNull();
    expect(card?.querySelector('[data-streamdown="code-block-body"] code')).not.toBeNull();
  });

  it("keeps inline code outside the fenced card so the bubble's own ink still covers it", () => {
    const { container } = render(<SentMessage text={"`path` and\n\n```\nplain code\n```"} />);

    const inline = container.querySelector('[data-streamdown="inline-code"]');
    expect(inline).not.toBeNull();
    expect(inline?.closest("[data-chat-code-block]")).toBeNull();
  });
});

describe("ChatMarkdown collapsible blocks", () => {
  it("re-measures compact text when an inner block collapses", () => {
    const OriginalResizeObserver = globalThis.ResizeObserver;
    const observers: TestResizeObserver[] = [];

    class TestResizeObserver implements ResizeObserver {
      readonly targets = new Set<Element>();

      constructor(private readonly callback: ResizeObserverCallback) {
        observers.push(this);
      }

      observe(target: Element) {
        this.targets.add(target);
      }

      unobserve(target: Element) {
        this.targets.delete(target);
      }

      disconnect() {
        this.targets.clear();
      }

      resize(target: Element, width: number) {
        if (!this.targets.has(target)) return;
        this.callback([{ target, contentRect: { width } } as ResizeObserverEntry], this);
      }
    }

    globalThis.ResizeObserver = TestResizeObserver;
    try {
      const { container } = render(
        <I18nextProvider i18n={i18n}>
          <ThemeProvider>
            <MemoryRouter>
              <CompactTextBlock content={"```\nlong code\n```"} />
            </MemoryRouter>
          </ThemeProvider>
        </I18nextProvider>,
      );
      const compact = container.querySelector(".overflow-hidden") as HTMLDivElement;
      const markdown = compact.querySelector(".rome-markdown") as HTMLDivElement;
      Object.defineProperty(compact, "scrollHeight", {
        configurable: true,
        get: () => (compact.querySelector('[data-streamdown="code-block"]') ? 400 : 100),
      });

      act(() => observers.forEach((observer) => observer.resize(compact, 100)));
      expect(screen.getByRole("button", { name: "Show more" })).toBeTruthy();

      fireEvent.click(screen.getByRole("button", { name: "Code" }));
      act(() => observers.forEach((observer) => observer.resize(markdown, 100)));
      expect(screen.queryByRole("button", { name: "Show more" })).toBeNull();
    } finally {
      globalThis.ResizeObserver = OriginalResizeObserver;
    }
  });

  it("includes the visible language in the toggle's accessible name", () => {
    render(<Message text={"```js\nconst one = 1;\n```"} />);

    expect(screen.getByRole("button", { name: "js" }).getAttribute("aria-expanded")).toBe("true");
  });

  it("expands code by default, collapses independently, and restores code and controls", () => {
    const { container } = render(
      <Message text={"```js\nconst one = 1;\n```\n\n```\nplain code\n```\n\n`inline`"} />,
    );
    const toggles = [
      screen.getByRole("button", { name: "js" }),
      screen.getByRole("button", { name: "Code" }),
    ];
    expect(container.querySelectorAll('[data-streamdown="code-block"]')).toHaveLength(2);
    expect(container.querySelectorAll('[data-streamdown="inline-code"]')).toHaveLength(1);
    const bodyId = toggles[0].getAttribute("aria-controls")!;
    expect(toggles[0].getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(toggles[0]);
    expect(document.getElementById(bodyId)?.hidden).toBe(true);
    expect(container.querySelectorAll('[data-streamdown="code-block"]')).toHaveLength(1);
    expect(toggles[1].getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(toggles[0]);
    expect(document.getElementById(bodyId)?.hidden).toBe(false);
    expect(container.querySelectorAll('[data-streamdown="code-block"]')).toHaveLength(2);
    expect(container.querySelectorAll('[data-streamdown="code-block-actions"]')).toHaveLength(2);
  });

  it("keeps a collapsed block closed during streaming and expands the latest content", () => {
    const { container, rerender } = render(<Message text={"```text\nfirst"} />);
    const toggle = screen.getByRole("button", { name: "text" });
    const bodyId = toggle.getAttribute("aria-controls");
    fireEvent.click(toggle);
    rerender(<Message text={"```text\nfirst\nsecond\n```\n\nDone."} />);
    expect(screen.getByRole("button", { name: "text" }).getAttribute("aria-controls")).toBe(bodyId);
    expect(container.querySelector('[data-streamdown="code-block"]')).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "text" }));
    expect(container.querySelector('[data-streamdown="code-block"]')?.textContent).toContain(
      "second",
    );
  });

  it("collapses Mermaid without routing it to the code highlighter", () => {
    const { container } = render(<Message text={"```mermaid\ngraph TD; A-->B;\n```"} />);
    const toggle = screen.getByRole("button", { name: "Mermaid diagram" });
    expect(toggle.textContent).toContain("Mermaid diagram");
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(screen.getByRole("button", { name: "Mermaid diagram" }));
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(container.querySelector('[data-streamdown="code-block"]')).toBeNull();
    expect(container.querySelector('[data-streamdown="inline-code"]')).toBeNull();
  });

  it("translates the toggle labels", async () => {
    await i18n.changeLanguage("zh-CN");
    render(<Message text={"```\nplain code\n```"} />);
    const toggle = screen.getByRole("button", { name: "代码" });
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
  });
});

describe("ChatMarkdown task conclusion markers", () => {
  // A task chat ends its final answer with a conclusion between two HTML
  // comments, which the Concierge reads (core: concierge/conclusion.ts).
  const answer =
    "The full report.\n\n<!-- rome:conclusion -->\nFound 3 flights. Which one?\n<!-- /rome:conclusion -->";

  it("hides the markers and shows the conclusion as a paragraph of its own", () => {
    const { container } = render(<Message text={answer} />);
    expect(container.textContent).not.toContain("rome:conclusion");
    expect(container.textContent).not.toContain("<!--");
    const paragraphs = [...container.querySelectorAll("p")].map((p) => p.textContent);
    expect(paragraphs).toEqual(["The full report.", "Found 3 flights. Which one?"]);
  });

  it("hides them when the model puts the section on one line", () => {
    const { container } = render(
      <Message text={"Details.\n\n<!-- rome:conclusion -->Done.<!-- /rome:conclusion -->"} />,
    );
    expect(container.textContent).not.toContain("rome:conclusion");
    expect(container.textContent).toContain("Done.");
  });
});
