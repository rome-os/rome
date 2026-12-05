import { afterEach, describe, expect, it } from "@rstest/core";
import { ChatOutputChanges } from "./changes.js";

const settle = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("ChatOutputChanges", () => {
  let changes: ChatOutputChanges;

  afterEach(() => changes.dispose());

  it("tells every chat that lists the session, the session's own included", () => {
    changes = new ChatOutputChanges({
      listingChatsOf: (id) => (id === "helper" ? ["helper", "task", "concierge"] : [id]),
    });
    const told: string[] = [];
    for (const chat of ["helper", "task", "concierge", "elsewhere"]) {
      changes.subscribe(chat, (chatId) => told.push(chatId));
    }
    changes.notify("helper");
    expect(told).toEqual(["helper", "task", "concierge"]);
  });

  it("tells the first change at once and the rest of its window as one", async () => {
    changes = new ChatOutputChanges({ listingChatsOf: (id) => [id], windowMs: 30 });
    let told = 0;
    changes.subscribe("chat", () => {
      told += 1;
    });
    changes.notify("chat");
    changes.notify("chat");
    changes.notify("chat");
    expect(told).toBe(1);
    await settle(45);
    expect(told).toBe(2);
    await settle(45);
    expect(told).toBe(2);
  });

  it("tells nobody once unsubscribed, and keeps no window for a chat nobody shows", async () => {
    changes = new ChatOutputChanges({ listingChatsOf: (id) => [id], windowMs: 30 });
    let told = 0;
    const unsubscribe = changes.subscribe("chat", () => {
      told += 1;
    });
    unsubscribe();
    changes.notify("chat");
    expect(told).toBe(0);
    // Subscribed again at once: the change before it held nothing back.
    changes.subscribe("chat", () => {
      told += 1;
    });
    changes.notify("chat");
    expect(told).toBe(1);
  });

  it("still tells the session itself when its listing chats cannot be read", () => {
    changes = new ChatOutputChanges({
      listingChatsOf: () => {
        throw new Error("db closed");
      },
    });
    const told: string[] = [];
    changes.subscribe("chat", (chatId) => told.push(chatId));
    changes.notify("chat");
    expect(told).toEqual(["chat"]);
  });
});
