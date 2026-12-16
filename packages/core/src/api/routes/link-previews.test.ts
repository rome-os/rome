import { describe, expect, it } from "@rstest/core";
import { Hono } from "hono";
import type { LinkPreview } from "@rome/api-types/link-preview";
import { linkPreviewRoutes } from "./link-previews.js";

const PREVIEW: LinkPreview = {
  kind: "github_repo",
  repo: "rome-os/rome",
  description: null,
  private: false,
  stars: 1,
  language: null,
  ownerAvatarUrl: null,
};

describe("GET /link-preview", () => {
  it("answers the card core reads for the link", async () => {
    const asked: string[] = [];
    const app = new Hono().route(
      "/",
      linkPreviewRoutes({
        linkPreviews: {
          read: async (url) => {
            asked.push(url);
            return PREVIEW;
          },
        },
      }),
    );
    const url = "https://github.com/rome-os/rome";
    const res = await app.request(`/link-preview?url=${encodeURIComponent(url)}`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ preview: PREVIEW });
    expect(asked).toEqual([url]);
  });

  it("answers null without reading for a missing or overlong link", async () => {
    const asked: string[] = [];
    const app = new Hono().route(
      "/",
      linkPreviewRoutes({
        linkPreviews: {
          read: async (url) => {
            asked.push(url);
            return PREVIEW;
          },
        },
      }),
    );
    expect(await (await app.request("/link-preview")).json()).toEqual({ preview: null });
    const long = `https://github.com/${"a".repeat(3000)}`;
    expect(
      await (await app.request(`/link-preview?url=${encodeURIComponent(long)}`)).json(),
    ).toEqual({ preview: null });
    expect(asked).toEqual([]);
  });
});
