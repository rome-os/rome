// @rstest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";
import { VIEWER_ORIGINAL_MAX_BYTES } from "@rome/api-types/image-thumbnails";
import {
  resetViewerSources,
  resolveViewerSource,
  showViewerOriginal,
  viewerSourceOf,
} from "./viewer-sources";

const SMALL = "/api/assets/0123456789abcdef0123456789abcdef.png";
const LARGE = "/api/assets/fedcba9876543210fedcba9876543210.jpg";

describe("viewer sources", () => {
  let fetchMock: ReturnType<typeof rs.fn>;

  beforeEach(() => {
    resetViewerSources();
    fetchMock = rs.fn(async (src: string) => {
      const size = src === LARGE ? VIEWER_ORIGINAL_MAX_BYTES + 1 : 1000;
      return new Response(null, { status: 200, headers: { "Content-Length": String(size) } });
    });
    rs.stubGlobal("fetch", fetchMock);
    HTMLImageElement.prototype.decode = () => Promise.resolve();
  });

  afterEach(() => {
    rs.unstubAllGlobals();
  });

  it("shows a small original as it is, once its size is known", async () => {
    expect(viewerSourceOf(SMALL)).toMatchObject({ known: false, shown: `${SMALL}?w=900` });
    await resolveViewerSource(SMALL);
    expect(viewerSourceOf(SMALL)).toEqual({ shown: SMALL, large: false, size: 1000, known: true });
    expect(fetchMock).toHaveBeenCalledWith(SMALL, { method: "HEAD", credentials: "same-origin" });
  });

  it("shows a large original at 2048 until it is asked for", async () => {
    await resolveViewerSource(LARGE);
    expect(viewerSourceOf(LARGE)).toMatchObject({ shown: `${LARGE}?w=2048`, large: true });
    await showViewerOriginal(LARGE);
    expect(viewerSourceOf(LARGE)).toMatchObject({ shown: LARGE, large: false });
  });

  it("shows a share page's large picture at 2048 too", async () => {
    const shared = "/api/share/tok/files/1.jpg";
    fetchMock.mockImplementation(
      async () =>
        new Response(null, {
          headers: { "Content-Length": String(VIEWER_ORIGINAL_MAX_BYTES + 1) },
        }),
    );
    await resolveViewerSource(shared);
    expect(viewerSourceOf(shared)).toMatchObject({ shown: `${shared}?w=2048`, large: true });
  });

  it("shows a GIF or WebP as it is however large, so it still moves", async () => {
    const gif = "/api/assets/0123456789abcdef0123456789abcdef.gif";
    fetchMock.mockImplementation(
      async () =>
        new Response(null, {
          headers: {
            "Content-Length": String(VIEWER_ORIGINAL_MAX_BYTES * 2),
            "Content-Type": "image/gif",
          },
        }),
    );
    await resolveViewerSource(gif);
    expect(viewerSourceOf(gif)).toMatchObject({ shown: gif, large: false, known: true });
  });

  it("asks once per picture", async () => {
    await Promise.all([resolveViewerSource(SMALL), resolveViewerSource(SMALL)]);
    await resolveViewerSource(SMALL);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("never asks about a picture from another site, and shows it as it is", async () => {
    const outside = "https://example.com/sky.jpg";
    await resolveViewerSource(outside);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(viewerSourceOf(outside)).toMatchObject({ shown: outside, known: true });
  });

  it("shows the original when the server does not say its size", async () => {
    fetchMock.mockImplementation(async () => new Response(null, { status: 404 }));
    await resolveViewerSource(SMALL);
    expect(viewerSourceOf(SMALL)).toMatchObject({ shown: SMALL, large: false, known: true });
  });

  it("stops waiting after the time given, still asking", async () => {
    let answer: (response: Response) => void = () => {};
    fetchMock.mockImplementation(() => new Promise<Response>((done) => (answer = done)));
    await resolveViewerSource(LARGE, 10);
    expect(viewerSourceOf(LARGE).known).toBe(false);
    answer(new Response(null, { headers: { "Content-Length": "1" } }));
    await resolveViewerSource(LARGE);
    expect(viewerSourceOf(LARGE)).toMatchObject({ shown: LARGE, known: true });
  });
});
