import { afterEach, describe, expect, it } from "@rstest/core";
import { createTestDb } from "../test/db.js";
import { WebChatRepository } from "./repository.js";
import { ChatsWebChatRepository } from "./chats-webchat-repository.js";

const closes: (() => void)[] = [];
afterEach(() => {
  for (const close of closes.splice(0)) close();
});

for (const Repository of [WebChatRepository, ChatsWebChatRepository]) {
  describe(`${Repository.name} deterministic backend message ids`, () => {
    it("records concurrent retries once and preserves the same message after restart", async () => {
      const test = createTestDb();
      closes.push(test.close);
      const repo = new Repository(test.db);
      await repo.createSession("brief-main", "Brief main", "core:concierge");
      const parts = [{ type: "text" as const, content: "One brief" }];
      const [first, repeated] = await Promise.all([
        repo.addBackendMessage("brief-main", "turn-1", parts, { id: "brief-1" }),
        repo.addBackendMessage("brief-main", "turn-1", parts, { id: "brief-1" }),
      ]);
      expect(first.id).toBe("brief-1");
      expect(repeated.id).toBe(first.id);
      const reopened = new Repository(test.db);
      expect(
        (await reopened.addBackendMessage("brief-main", "turn-2", parts, { id: "brief-1" })).id,
      ).toBe(first.id);
      expect((await reopened.getReplyTarget("brief-main", "brief-1"))?.content).toBe(
        JSON.stringify(parts),
      );
    });
    it("refuses reusing an id for different content", async () => {
      const test = createTestDb();
      closes.push(test.close);
      const repo = new Repository(test.db);
      await repo.createSession("brief-main", "Brief main", "core:concierge");
      await repo.addBackendMessage("brief-main", "turn-1", [{ type: "text", content: "First" }], {
        id: "brief-1",
      });
      await expect(
        repo.addBackendMessage("brief-main", "turn-2", [{ type: "text", content: "Different" }], {
          id: "brief-1",
        }),
      ).rejects.toThrow("different content");
    });
  });
}
