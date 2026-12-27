// @rstest-environment jsdom
import { IDBFactory, IDBObjectStore } from "fake-indexeddb";
import { waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";
import {
  chatDraftsRead,
  clearAllChatDrafts,
  clearChatDraft,
  clearSentChatDraft,
  clearUnchangedChatDraft,
  currentAuthEpoch,
  forgetChatDraftsForTests,
  holdsUnsavedDrafts,
  invalidateChatDrafts,
  loadChatDraft,
  loadChatDrafts,
  MAX_STORED_ATTACHMENT_BYTES,
  MAX_STORED_ATTACHMENTS,
  NEW_CHAT_DRAFT,
  NEW_TOPIC_DRAFT,
  reloadChatDraftsForTests,
  settleChatDraftWritesForTests,
  restoreUnsentChatDraft,
  saveChatDraft,
} from "./chat-draft-storage";

const reply = { messageId: "m1", author: "agent", preview: "the plan" } as const;
const comment = {
  id: "c1",
  note: "check this",
  quotes: [{ messageId: "m1", author: "agent" as const, quote: "42" }],
};

beforeEach(async () => {
  localStorage.clear();
  sessionStorage.clear();
  rs.stubGlobal("indexedDB", new IDBFactory());
  await reloadChatDraftsForTests();
});

afterEach(() => {
  rs.restoreAllMocks();
  rs.unstubAllGlobals();
});

/** `factory`, answering each open only after `ms`. */
function slowIndexedDB(factory: IDBFactory, ms: number): IDBFactory {
  return {
    open: (name: string, version?: number) => {
      const slow = {} as {
        result?: IDBDatabase;
        error?: DOMException | null;
        onupgradeneeded?: () => void;
        onsuccess?: () => void;
        onerror?: () => void;
      };
      setTimeout(() => {
        const req = factory.open(name, version);
        req.onupgradeneeded = () => {
          slow.result = req.result;
          slow.onupgradeneeded?.();
        };
        req.onsuccess = () => {
          slow.result = req.result;
          slow.onsuccess?.();
        };
        req.onerror = () => {
          slow.error = req.error;
          slow.onerror?.();
        };
      }, ms);
      return slow;
    },
  } as unknown as IDBFactory;
}

function save(key: string, patch: Parameters<typeof saveChatDraft>[1]) {
  saveChatDraft(key, patch, currentAuthEpoch());
}

describe("a chat draft in IndexedDB", () => {
  it("comes back after a reload with its text, files, reply and skill", async () => {
    const file = new File(["fixture"], "plan.txt", { type: "text/plain", lastModified: 1 });
    save("chat-a", {
      text: "half a thought",
      uploads: [{ id: "u1", file }],
      reply,
      comments: [comment],
      skill: { name: "pdf" },
    });

    await reloadChatDraftsForTests();

    const draft = loadChatDraft("chat-a");
    expect(draft).toMatchObject({
      text: "half a thought",
      reply,
      comments: [comment],
      skill: { name: "pdf" },
    });
    expect(draft?.uploads.map(({ id, file }) => [id, file.name, file.type])).toEqual([
      ["u1", "plan.txt", "text/plain"],
    ]);
    expect(await draft?.uploads[0].file.text()).toBe("fixture");
  });

  it("drops the composer folder an older release saved, and keeps the rest", async () => {
    save("chat-a", { text: "run it there", skill: { name: "pdf" } });
    await settleChatDraftWritesForTests();
    const opened = await new Promise<IDBDatabase>((resolve) => {
      const req = indexedDB.open("rome-chat-drafts");
      req.onsuccess = () => resolve(req.result);
    });
    await new Promise<void>((resolve) => {
      const store = opened.transaction("drafts", "readwrite").objectStore("drafts");
      const get = store.get("chat-a");
      get.onsuccess = () => {
        store.put({ ...get.result, folder: { kind: "project", name: "Rome", path: "/p/Rome" } });
        store.transaction.oncomplete = () => resolve();
      };
    });
    opened.close();

    await reloadChatDraftsForTests();

    const draft = loadChatDraft("chat-a");
    expect(draft).toMatchObject({ text: "run it there", skill: { name: "pdf" } });
    expect(draft).not.toHaveProperty("folder");
  });

  it("is gone after a reload once it is cleared", async () => {
    save("chat-a", { text: "about to go", uploads: [{ id: "u1", file: new File(["x"], "a") }] });
    clearChatDraft("chat-a");

    await reloadChatDraftsForTests();

    expect(loadChatDraft("chat-a")).toBeNull();
  });

  it("keeps a file the guardian removed out of the next reload", async () => {
    const kept = { id: "u1", file: new File(["x"], "kept.txt") };
    save("chat-a", { uploads: [kept, { id: "u2", file: new File(["y"], "gone.txt") }] });
    save("chat-a", { uploads: [kept] });

    await reloadChatDraftsForTests();

    expect(loadChatDraft("chat-a")?.uploads.map((upload) => upload.file.name)).toEqual([
      "kept.txt",
    ]);
  });

  it("keeps files past the limit only until a reload, and the drafts edited last keep theirs", async () => {
    const upload = (i: number) => ({ id: `u${i}`, file: new File(["x"], `f${i}.txt`) });
    save("old", { uploads: [upload(0)] });
    const many = Array.from({ length: MAX_STORED_ATTACHMENTS + 1 }, (_, i) => upload(i + 1));
    save("chat-a", { uploads: many });
    expect(loadChatDraft("chat-a")?.uploads).toHaveLength(MAX_STORED_ATTACHMENTS + 1);

    await reloadChatDraftsForTests();

    expect(loadChatDraft("chat-a")?.uploads).toHaveLength(MAX_STORED_ATTACHMENTS);
    expect(loadChatDraft("old")).toBeNull();
  });

  it("moves to the chat it became with its files, which a reload keeps", async () => {
    save(NEW_TOPIC_DRAFT, {
      text: "half a thought",
      uploads: [{ id: "u1", file: new File(["fixture"], "plan.txt") }],
    });
    await settleChatDraftWritesForTests();
    const seen = loadChatDraft(NEW_TOPIC_DRAFT)!;
    save(NEW_TOPIC_DRAFT, { text: "newer" });

    save("chat-a", clearUnchangedChatDraft(NEW_TOPIC_DRAFT, seen));
    await reloadChatDraftsForTests();

    expect(loadChatDraft(NEW_TOPIC_DRAFT)).toMatchObject({ text: "newer", uploads: [] });
    const moved = loadChatDraft("chat-a");
    expect(moved?.text).toBe("");
    expect(await moved?.uploads[0].file.text()).toBe("fixture");
  });

  it("is gone after a logout, in this tab and after a reload", async () => {
    save("chat-a", { text: "private" });
    invalidateChatDrafts();
    clearAllChatDrafts();
    expect(loadChatDraft("chat-a")).toBeNull();

    await reloadChatDraftsForTests();

    expect(loadChatDraft("chat-a")).toBeNull();
  });

  it("is dropped by a tab that sees another tab log out", () => {
    save("chat-a", { text: "private" });
    invalidateChatDrafts();

    expect(loadChatDraft("chat-a")).toBeNull();
  });

  it("is not saved by a tab still open from before a logout", () => {
    const before = currentAuthEpoch();
    invalidateChatDrafts();
    save("chat-a", { text: "after logging in again" });

    saveChatDraft("chat-a", { text: "" }, before);

    expect(loadChatDraft("chat-a")?.text).toBe("after logging in again");
  });
});

describe("a send from a draft", () => {
  it("once accepted, takes out what went and leaves what came after", () => {
    const sent = { id: "u1", file: new File(["x"], "sent.txt") };
    const later = { id: "u2", file: new File(["y"], "later.txt") };
    const added = { ...comment, id: "c2" };
    save("chat-a", {
      text: "typed later",
      uploads: [sent, later],
      reply,
      comments: [comment, added],
    });

    clearSentChatDraft("chat-a", {
      text: "the message",
      uploads: [sent],
      reply,
      comments: [comment],
    });

    expect(loadChatDraft("chat-a")).toMatchObject({
      text: "typed later",
      uploads: [later],
      reply: null,
      comments: [added],
    });
  });

  it("once failed, comes back beside a saved reason, and never over newer parts", () => {
    const stop = { reason: "left-chat" } as const;
    save("chat-a", { stop, skill: { name: "newer" } });

    restoreUnsentChatDraft(
      "chat-a",
      { text: "send me", reply, skill: { name: "older" } },
      currentAuthEpoch(),
    );

    expect(loadChatDraft("chat-a")).toMatchObject({
      text: "send me",
      stop,
      reply,
      skill: { name: "newer" },
    });
  });
});

describe("the drafts kept before IndexedDB", () => {
  it("move into IndexedDB as the page starts, and their old records go", async () => {
    localStorage.setItem(
      "rome:chat-draft:chat-a",
      JSON.stringify({ version: 1, text: "half a thought", stop: null, authEpoch: "" }),
    );
    sessionStorage.setItem(
      "rome:new-chat-draft",
      JSON.stringify({
        version: 1,
        text: "new chat words",
        projectPath: "research",
        agentMention: null,
        skill: { name: "pdf" },
        authEpoch: "",
      }),
    );

    await reloadChatDraftsForTests();

    expect(loadChatDraft("chat-a")?.text).toBe("half a thought");
    expect(loadChatDraft(NEW_CHAT_DRAFT)).toMatchObject({
      text: "new chat words",
      skill: { name: "pdf" },
      context: { projectPath: "research", agentMention: null },
    });
    expect(localStorage.getItem("rome:chat-draft:chat-a")).toBeNull();
    expect(sessionStorage.getItem("rome:new-chat-draft")).toBeNull();

    await reloadChatDraftsForTests();
    expect(loadChatDraft("chat-a")?.text).toBe("half a thought");
  });

  it("keep their text when the listening reason is one this release does not know", async () => {
    localStorage.setItem(
      "rome:chat-draft:chat-a",
      JSON.stringify({
        version: 1,
        text: "half a thought",
        stop: { reason: "a-reason-from-elsewhere" },
        authEpoch: "",
      }),
    );

    await reloadChatDraftsForTests();

    expect(loadChatDraft("chat-a")).toMatchObject({ text: "half a thought", stop: null });
  });

  it("are not moved when saved before a logout", async () => {
    localStorage.setItem(
      "rome:chat-draft:chat-a",
      JSON.stringify({ version: 1, text: "private", authEpoch: "an-old-login" }),
    );

    await reloadChatDraftsForTests();

    expect(loadChatDraft("chat-a")).toBeNull();
  });

  it("go once their draft is sent, without IndexedDB too", async () => {
    rs.stubGlobal("indexedDB", undefined);
    localStorage.setItem(
      "rome:chat-draft:chat-a",
      JSON.stringify({ version: 1, text: "already sent", authEpoch: "" }),
    );
    await reloadChatDraftsForTests();
    clearSentChatDraft("chat-a", { text: "already sent" });

    await reloadChatDraftsForTests();

    expect(loadChatDraft("chat-a")).toBeNull();
  });

  it("stay where they are without IndexedDB, and still load", async () => {
    rs.stubGlobal("indexedDB", undefined);
    localStorage.setItem(
      "rome:chat-draft:chat-a",
      JSON.stringify({ version: 1, text: "half a thought", authEpoch: "" }),
    );

    await reloadChatDraftsForTests();

    expect(loadChatDraft("chat-a")?.text).toBe("half a thought");
    expect(localStorage.getItem("rome:chat-draft:chat-a")).not.toBeNull();
  });
});

describe("loading drafts as the page starts", () => {
  it("reads each draft once", async () => {
    save("chat-a", { text: "once" });
    await reloadChatDraftsForTests();
    save("chat-a", { text: "edited" });

    await loadChatDrafts();

    expect(loadChatDraft("chat-a")?.text).toBe("edited");
  });
});

describe("the store's limits", () => {
  it("does not let one file too large to keep push out other drafts' files", async () => {
    save("old", { uploads: [{ id: "u0", file: new File(["x"], "old.txt") }] });
    const huge = new File([new Uint8Array(MAX_STORED_ATTACHMENT_BYTES + 1)], "huge.bin");
    save("chat-a", { uploads: [{ id: "u1", file: huge }] });

    await reloadChatDraftsForTests();

    expect(loadChatDraft("old")?.uploads.map((upload) => upload.file.name)).toEqual(["old.txt"]);
    expect(loadChatDraft("chat-a")).toBeNull();
  });

  it("holds a reload off while a draft would not survive it", async () => {
    save("chat-a", { uploads: [{ id: "u1", file: new File(["x"], "a.txt") }] });
    // Queued, not landed yet.
    expect(holdsUnsavedDrafts()).toBe(true);
    await settleChatDraftWritesForTests();
    expect(holdsUnsavedDrafts()).toBe(false);

    const huge = new File([new Uint8Array(MAX_STORED_ATTACHMENT_BYTES + 1)], "huge.bin");
    save("chat-b", { uploads: [{ id: "u2", file: huge }] });
    await settleChatDraftWritesForTests();
    expect(holdsUnsavedDrafts()).toBe(true);
    clearChatDraft("chat-b");
    await settleChatDraftWritesForTests();
    expect(holdsUnsavedDrafts()).toBe(false);
  });

  it("holds a reload off over any draft when IndexedDB does not open", async () => {
    rs.stubGlobal("indexedDB", undefined);
    forgetChatDraftsForTests();
    await loadChatDrafts();
    save("chat-a", { text: "half a thought" });
    await settleChatDraftWritesForTests();
    expect(holdsUnsavedDrafts()).toBe(true);
  });

  it("holds a reload off over edits made before the first read finishes", async () => {
    rs.stubGlobal("indexedDB", { open: () => ({}) });
    forgetChatDraftsForTests();
    await loadChatDrafts();
    expect(holdsUnsavedDrafts()).toBe(false);
    save("chat-a", { text: "typed while the store said nothing" });
    expect(holdsUnsavedDrafts()).toBe(true);
  });

  it("holds a reload off over a text draft whose write failed, until a write lands", async () => {
    const put = IDBObjectStore.prototype.put;
    const failing = rs.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (
      this: IDBObjectStore,
      ...args: Parameters<IDBObjectStore["put"]>
    ) {
      if (this.name === "drafts") throw new Error("quota");
      return put.apply(this, args);
    });
    save("chat-a", { text: "the words" });
    await settleChatDraftWritesForTests();
    expect(holdsUnsavedDrafts()).toBe(true);

    failing.mockRestore();
    save("chat-a", { text: "the words, saved" });
    await settleChatDraftWritesForTests();
    expect(holdsUnsavedDrafts()).toBe(false);
  });

  it("starts the page after a second when IndexedDB does not answer", async () => {
    rs.stubGlobal("indexedDB", { open: () => ({}) });
    forgetChatDraftsForTests();
    const started = Date.now();

    await loadChatDrafts();

    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("tells a change built on a draft once a first read slower than a second finishes", async () => {
    save("chat-a", { comments: [comment] });
    await settleChatDraftWritesForTests();
    rs.stubGlobal("indexedDB", slowIndexedDB(indexedDB, 1_500));
    forgetChatDraftsForTests();

    // The page starts after a second without the drafts, and the read goes on.
    await loadChatDrafts();
    expect(loadChatDraft("chat-a")).toBeNull();

    expect(await chatDraftsRead()).toBe(true);
    expect(loadChatDraft("chat-a")?.comments).toEqual([comment]);
  });

  it("tells a change built on a draft that the drafts are not read when IndexedDB does not answer", async () => {
    rs.useFakeTimers();
    try {
      rs.stubGlobal("indexedDB", { open: () => ({}) });
      forgetChatDraftsForTests();

      const read = chatDraftsRead();
      await rs.advanceTimersByTimeAsync(10_000);

      expect(await read).toBe(false);
    } finally {
      rs.useRealTimers();
    }
  });

  it("keeps the old records when moving them into IndexedDB fails", async () => {
    localStorage.setItem(
      "rome:chat-draft:chat-a",
      JSON.stringify({ version: 1, text: "half a thought", authEpoch: "" }),
    );
    rs.spyOn(IDBObjectStore.prototype, "put").mockImplementation(() => {
      throw new Error("quota");
    });

    await reloadChatDraftsForTests();

    expect(loadChatDraft("chat-a")?.text).toBe("half a thought");
    expect(localStorage.getItem("rome:chat-draft:chat-a")).not.toBeNull();
  });
});

describe("writes that fail or come late", () => {
  it("saves the text when storing its files fails", async () => {
    const put = IDBObjectStore.prototype.put;
    rs.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (
      this: IDBObjectStore,
      ...args: Parameters<IDBObjectStore["put"]>
    ) {
      if (this.name === "files") throw new Error("quota");
      return put.apply(this, args);
    });
    save("chat-a", { text: "the words", uploads: [{ id: "u1", file: new File(["x"], "a.txt") }] });

    await reloadChatDraftsForTests();

    expect(loadChatDraft("chat-a")).toMatchObject({ text: "the words", uploads: [] });
  });

  it("saves the rest of a draft when one of its files cannot be read", async () => {
    const unreadable = new File(["x"], "gone.txt");
    unreadable.arrayBuffer = () => Promise.reject(new Error("changed on disk"));
    save("chat-a", { text: "the words", uploads: [{ id: "u1", file: unreadable }] });

    await reloadChatDraftsForTests();

    expect(loadChatDraft("chat-a")).toMatchObject({ text: "the words", uploads: [] });
  });

  it("keeps the stored parts a composer mounting during a slow first read leaves empty", async () => {
    const file = new File(["x"], "plan.txt");
    save("chat-a", {
      text: "stored words",
      reply,
      comments: [comment],
      uploads: [{ id: "u1", file }],
    });

    await reloadChatDraftsForTests(() => {
      // What a composer saves as it mounts with nothing loaded yet, then a keystroke.
      save("chat-a", { uploads: [], comments: [], reply: null, skill: null });
      save("chat-a", { text: "typed while it read" });
    });

    expect(loadChatDraft("chat-a")).toMatchObject({
      text: "typed while it read",
      reply,
      comments: [comment],
      uploads: [{ id: "u1" }],
    });
  });

  it("keeps a draft emptied during a slow first read empty", async () => {
    save("chat-a", { text: "stored words" });

    await reloadChatDraftsForTests(() => {
      save("chat-a", { text: "typed" });
      save("chat-a", { text: "" });
    });

    expect(loadChatDraft("chat-a")).toBeNull();
    await reloadChatDraftsForTests();
    expect(loadChatDraft("chat-a")).toBeNull();
  });

  it("lays edits made during a slow first read over what it finds", async () => {
    save("chat-a", { text: "stored words", reply });

    await reloadChatDraftsForTests(() => save("chat-a", { text: "typed while it read" }));

    expect(loadChatDraft("chat-a")).toMatchObject({ text: "typed while it read", reply });
  });

  it("writes a file again with the next save when its first write failed", async () => {
    rs.spyOn(IDBObjectStore.prototype, "put").mockImplementationOnce(() => {
      throw new Error("quota");
    });
    save("chat-a", { uploads: [{ id: "u1", file: new File(["x"], "plan.txt") }] });
    await settleChatDraftWritesForTests();
    save("chat-a", { text: "and some words" });
    await settleChatDraftWritesForTests();

    await reloadChatDraftsForTests();

    expect(loadChatDraft("chat-a")?.uploads.map((upload) => upload.file.name)).toEqual([
      "plan.txt",
    ]);
  });

  it("forgets an old record once its draft is sent, even when moving it failed", async () => {
    localStorage.setItem(
      "rome:chat-draft:chat-a",
      JSON.stringify({ version: 1, text: "already sent", authEpoch: "" }),
    );
    rs.spyOn(IDBObjectStore.prototype, "put").mockImplementationOnce(() => {
      throw new Error("quota");
    });
    await reloadChatDraftsForTests();
    clearSentChatDraft("chat-a", { text: "already sent" });

    await reloadChatDraftsForTests();

    expect(loadChatDraft("chat-a")).toBeNull();
    expect(localStorage.getItem("rome:chat-draft:chat-a")).toBeNull();
  });

  it("drops what the first read found when a logout came during it", async () => {
    save("chat-a", { text: "the old account's" });
    const getAll = IDBObjectStore.prototype.getAll;
    rs.spyOn(IDBObjectStore.prototype, "getAll").mockImplementationOnce(function (
      this: IDBObjectStore,
      ...args: Parameters<IDBObjectStore["getAll"]>
    ) {
      invalidateChatDrafts();
      clearAllChatDrafts();
      return getAll.apply(this, args);
    });

    await reloadChatDraftsForTests();

    expect(loadChatDraft("chat-a")).toBeNull();
  });
});

describe("drafts in another tab", () => {
  async function otherTabSets(text: string) {
    const opened = await new Promise<IDBDatabase>((resolve) => {
      const req = indexedDB.open("rome-chat-drafts");
      req.onsuccess = () => resolve(req.result);
    });
    await new Promise<void>((resolve) => {
      const store = opened.transaction("drafts", "readwrite").objectStore("drafts");
      const get = store.get("chat-a");
      get.onsuccess = () => {
        store.put({ ...get.result, text });
        store.transaction.oncomplete = () => resolve();
      };
    });
    opened.close();
    const other = new BroadcastChannel("rome-chat-drafts");
    other.postMessage({ keys: ["chat-a"] });
    other.close();
  }

  /** Runs `during` once, as this tab reads the other tab's change. */
  function whileRefreshReads(during: () => void) {
    const get = IDBObjectStore.prototype.get;
    rs.spyOn(IDBObjectStore.prototype, "get").mockImplementationOnce(function (
      this: IDBObjectStore,
      ...args: Parameters<IDBObjectStore["get"]>
    ) {
      during();
      return get.apply(this, args);
    });
  }

  it("does not bring a draft back when a logout lands while reading the other tab's change", async () => {
    save("chat-a", { text: "first" });
    await reloadChatDraftsForTests();
    whileRefreshReads(() => {
      invalidateChatDrafts();
      clearAllChatDrafts();
    });

    await otherTabSets("the old account's");
    await new Promise((resolve) => setTimeout(resolve, 100));
    await settleChatDraftWritesForTests();

    expect(loadChatDraft("chat-a")).toBeNull();
  });

  it("keeps a draft cleared here while reading the other tab's change", async () => {
    save("chat-a", { text: "first" });
    await reloadChatDraftsForTests();
    whileRefreshReads(() => clearChatDraft("chat-a"));

    await otherTabSets("older there");
    await new Promise((resolve) => setTimeout(resolve, 100));
    await settleChatDraftWritesForTests();

    expect(loadChatDraft("chat-a")).toBeNull();
  });

  it("keeps an edit made here while reading the other tab's change", async () => {
    save("chat-a", { text: "first" });
    await reloadChatDraftsForTests();
    whileRefreshReads(() => save("chat-a", { text: "newer here" }));

    await otherTabSets("older there");
    await new Promise((resolve) => setTimeout(resolve, 100));
    await settleChatDraftWritesForTests();

    expect(loadChatDraft("chat-a")?.text).toBe("newer here");
  });

  it("take the other tab's change and keep the files this tab holds", async () => {
    save("chat-a", { text: "first", uploads: [{ id: "u1", file: new File(["x"], "plan.txt") }] });
    await reloadChatDraftsForTests();
    const held = loadChatDraft("chat-a")?.uploads[0].file;
    // The other tab changes the text and says so.
    const opened = await new Promise<IDBDatabase>((resolve) => {
      const req = indexedDB.open("rome-chat-drafts");
      req.onsuccess = () => resolve(req.result);
    });
    await new Promise<void>((resolve) => {
      const store = opened.transaction("drafts", "readwrite").objectStore("drafts");
      const get = store.get("chat-a");
      get.onsuccess = () => {
        store.put({ ...get.result, text: "edited in the other tab" });
        store.transaction.oncomplete = () => resolve();
      };
    });
    opened.close();
    const other = new BroadcastChannel("rome-chat-drafts");
    other.postMessage({ keys: ["chat-a"] });
    other.close();

    await waitFor(() => expect(loadChatDraft("chat-a")?.text).toBe("edited in the other tab"));
    expect(loadChatDraft("chat-a")?.uploads[0].file).toBe(held);
  });

  it("follow a draft another tab sent or deleted", async () => {
    save("chat-a", { text: "sent in the other tab" });
    await reloadChatDraftsForTests();
    // The other tab removes the row and says so.
    const opened = await new Promise<IDBDatabase>((resolve) => {
      const req = indexedDB.open("rome-chat-drafts");
      req.onsuccess = () => resolve(req.result);
    });
    await new Promise<void>((resolve) => {
      const tx = opened.transaction("drafts", "readwrite");
      tx.objectStore("drafts").delete("chat-a");
      tx.oncomplete = () => resolve();
    });
    opened.close();
    const other = new BroadcastChannel("rome-chat-drafts");
    other.postMessage({ keys: ["chat-a"] });
    other.close();

    await waitFor(() => expect(loadChatDraft("chat-a")).toBeNull());
  });
});
