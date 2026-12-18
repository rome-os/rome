import { createHmac } from "node:crypto";
import { expect, it, rs } from "@rstest/core";
import { GithubAppSecret } from "../../db/repositories/github-app-watches.js";
import { EventCatalog } from "../../event-catalog.js";
import { EventService } from "../../events/event-service.js";
import { Events } from "../../events/events.js";
import { createTestDb } from "../../test/db.js";
import { githubAppReceiver } from "./receiver.js";

function request(key: string, text = '{"action":"opened"}') {
  const body = Buffer.from(text);
  return {
    method: "POST",
    path: [],
    query: new URLSearchParams(),
    body,
    headers: {
      "X-GitHub-Event": "Issues",
      "X-GitHub-Delivery": "delivery-1",
      "X-Hub-Signature-256": "sha256=" + createHmac("sha256", key).update(body).digest("hex"),
    },
  };
}

it("keeps one delivery across a Connector retry, reusing the signing key after restart", async () => {
  const test = createTestDb();
  const bus = new Events(test.db);
  try {
    const key = new GithubAppSecret(test.db).ensure();
    const restarted = new GithubAppSecret(test.db);
    expect(restarted.ensure()).toBe(key);
    const service = new EventService(bus, new EventCatalog());
    let ready = false;
    const receiver = githubAppReceiver(
      () => restarted.read(),
      service,
      () => ready,
    );
    expect(await receiver.receive(request(key), new AbortController().signal)).toBe("not_yet");
    ready = true;
    const invalid = request(key);
    invalid.headers["X-GitHub-Delivery"] = "x".repeat(4097);
    expect(await receiver.receive(invalid, new AbortController().signal)).toBe("rejected");
    const heard = rs.fn();
    const topic = "provider:event:github.issues";
    bus.listen(topic, heard);
    expect(await receiver.receive(request(key), new AbortController().signal)).toBe("taken");
    await service.publish({
      name: topic,
      source: "connector",
      id: "delivery-1",
      payload: { action: "opened" },
    });
    await rs.waitFor(() =>
      expect(heard).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          id: "delivery-1",
          publisher: "connector",
          data: { action: "opened" },
        }),
      ),
    );
  } finally {
    bus.stop();
    test.close();
  }
});

it("checks the signature over the raw body and rejects malformed deposits", async () => {
  const publish = rs.fn();
  const receiver = githubAppReceiver(() => "key", { publish });
  const signal = new AbortController().signal;
  const bad = request("key");
  bad.body = Buffer.from("{}");
  for (const input of [
    bad,
    request("other"),
    request("key", "{"),
    request("key", "[]"),
    { ...request("key"), path: ["extra"] },
  ]) {
    expect(await receiver.receive(input, signal)).toBe("rejected");
  }
  const ping = request("key");
  ping.headers["X-GitHub-Event"] = "ping";
  expect(await receiver.receive(ping, signal)).toBe("taken");
  expect(await receiver.receive(request("key"), AbortSignal.abort())).toBe("not_yet");
  expect(publish).not.toHaveBeenCalled();
});

it("does not acknowledge a failed publish", async () => {
  const receiver = githubAppReceiver(() => "key", {
    publish: async () => {
      throw Error("write failed");
    },
  });
  await expect(receiver.receive(request("key"), new AbortController().signal)).rejects.toThrow(
    "write failed",
  );
});
