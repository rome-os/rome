import { describe, expect, it, rs } from "@rstest/core";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { SlackMemberChannels } from "./channels.js";
import type { SlackChannel } from "./web-api.js";
import { type SlackAppWebApi, SlackWebApi } from "./web-api.js";

const NEWS = { id: "C_NEWS", name: "news", isPrivate: false };
const OPS = { id: "C_OPS", name: "ops", isPrivate: false };

/** Runs `test` on a test clock, with Slack answering `memberChannels`. */
function withSlack<A, E>(
  memberChannels: SlackAppWebApi["memberChannels"],
  test: Effect.Effect<A, E, SlackWebApi>,
): Promise<A> {
  const api = { memberChannels } as unknown as SlackAppWebApi;
  return Effect.runPromise(
    test.pipe(Effect.provideService(SlackWebApi, api), Effect.provide(TestClock.layer())),
  );
}

/** Slack listing `channels()` in one page. */
const listing = (channels: () => SlackChannel[]) =>
  rs.fn<SlackAppWebApi["memberChannels"]>(() => Effect.sync(() => ({ channels: channels() })));

describe("SlackMemberChannels", () => {
  it("asks Slack again for a name its listing lacks once the listing is 10 seconds old", async () => {
    let channels = [NEWS];
    const memberChannels = listing(() => channels);
    const named = new SlackMemberChannels("T_A");
    await withSlack(
      memberChannels,
      Effect.gen(function* () {
        yield* named.list();
        // Someone adds the app to #ops with /invite.
        channels = [NEWS, OPS];
        yield* TestClock.adjust(5_000);
        const early = yield* Effect.flip(named.resolve("#ops"));
        expect(early.message).toMatch(/not a member of a channel named #ops/);
        yield* TestClock.adjust(5_000);
        expect(yield* named.resolve("#ops")).toBe("C_OPS");
        // A name the listing holds asks Slack nothing.
        yield* named.resolve("#news");
      }),
    );
    expect(memberChannels).toHaveBeenCalledTimes(2);
  });

  it("resolves a name a renamed channel gave to another by the new listing", async () => {
    let channels = [NEWS, OPS];
    const memberChannels = listing(() => channels);
    const named = new SlackMemberChannels("T_A");
    await withSlack(
      memberChannels,
      Effect.gen(function* () {
        expect(yield* named.resolve("#news")).toBe("C_NEWS");
        // #news is renamed #general, and #ops takes the name #news.
        channels = [
          { ...NEWS, name: "general" },
          { ...OPS, name: "news" },
        ];
        yield* TestClock.adjust(1_000);
        // A send reads the listing again, however new it is.
        expect(yield* named.resolve("#news", { fresh: true })).toBe("C_OPS");
        channels = [NEWS, OPS];
        yield* TestClock.adjust(1_000);
        // A read takes a listing up to 10 seconds old, then reads it again.
        expect(yield* named.resolve("#news")).toBe("C_OPS");
        yield* TestClock.adjust(9_000);
        expect(yield* named.resolve("#news")).toBe("C_NEWS");
      }),
    );
    expect(memberChannels).toHaveBeenCalledTimes(3);
  });

  it("refuses a listing longer than it reads, rather than taking a part of it as whole", async () => {
    const named = new SlackMemberChannels("T_A");
    await withSlack(
      () => Effect.succeed({ channels: [NEWS], nextCursor: "more" }),
      Effect.gen(function* () {
        expect((yield* Effect.flip(named.list())).message).toMatch(
          /too many to list: name a channel by its id/,
        );
        expect((yield* Effect.flip(named.resolve("#ops"))).message).toMatch(/too many to list/);
        // A channel named by its id needs no listing.
        expect(yield* named.resolve("C_OPS")).toBe("C_OPS");
      }),
    );
  });

  it("lists 10,000 channels whole, as far as a directory page's cursor reaches, and refuses one more page", async () => {
    const pageOf = (page: number) =>
      Array.from({ length: 200 }, (_, i) => ({
        id: `C${page * 200 + i}`,
        name: `c${page * 200 + i}`,
        isPrivate: false,
      }));
    const listed =
      (pages: number): SlackAppWebApi["memberChannels"] =>
      (_teamId, read) => {
        const page = read.cursor ? Number(read.cursor) : 0;
        return Effect.succeed({
          channels: pageOf(page),
          ...(page + 1 < pages ? { nextCursor: String(page + 1) } : {}),
        });
      };

    expect(await withSlack(listed(50), new SlackMemberChannels("T_A").list())).toHaveLength(10_000);
    const over = await withSlack(listed(51), Effect.flip(new SlackMemberChannels("T_A").list()));
    expect(over.message).toMatch(/more than 10000 channels/);
  });
});
