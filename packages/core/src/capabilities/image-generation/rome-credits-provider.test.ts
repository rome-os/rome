import { mkdtemp, open, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, rs } from "@rstest/core";
import { createRomeCreditsImageProvider } from "./rome-credits-provider.js";

const IMAGE = "aGVsbG8=";

function provider(response: Response | Error, caller: "signed-in" | "signed-out" = "signed-in") {
  const fetchImpl = rs.fn(async () => {
    if (response instanceof Error) throw response;
    return response;
  });
  const created = createRomeCreditsImageProvider({
    caller: () =>
      caller === "signed-in"
        ? { origin: "https://cloud.example", bearer: async () => "instance-bearer" }
        : null,
    fetchImpl: fetchImpl as unknown as typeof fetch,
  });
  return { provider: created, fetchImpl };
}

const refused = (status: number, code: string, message: string) =>
  Response.json({ error: { type: "gateway_error", code, message } }, { status });

describe("createRomeCreditsImageProvider", () => {
  it("asks Rome Cloud as the instance and returns the image", async () => {
    const { provider: images, fetchImpl } = provider(
      Response.json({ data: IMAGE, mimeType: "image/png", revisedPrompt: "a red fox, snow" }),
    );

    const result = await images.generate({ prompt: "a red fox" });

    expect(result).toEqual({
      status: "ok",
      image: { data: IMAGE, mimeType: "image/png", revisedPrompt: "a red fox, snow" },
    });
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [URL, RequestInit];
    expect(String(url)).toBe("https://cloud.example/v1/inference/images");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer instance-bearer");
    expect(JSON.parse(init.body as string)).toEqual({ prompt: "a red fox" });
  });

  it("sends the input images with the prompt", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rome-credits-image-"));
    const path = join(dir, "photo.jpg");
    await writeFile(path, "hello");
    const { provider: images, fetchImpl } = provider(Response.json({ data: IMAGE }));

    await images.generate({ prompt: "make it night", inputImagePaths: [path] });

    const [, init] = fetchImpl.mock.calls[0] as unknown as [URL, RequestInit];
    expect(JSON.parse(init.body as string)).toEqual({
      prompt: "make it night",
      images: [{ data: IMAGE, mimeType: "image/jpeg" }],
    });
  });

  it("fails an input image it cannot send, without asking Rome Cloud", async () => {
    const { provider: images, fetchImpl } = provider(Response.json({ data: IMAGE }));

    const result = await images.generate({ prompt: "p", inputImagePaths: ["/tmp/clip.gif"] });

    expect(result.status).toBe("failed");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("fails input images over 20 MB in all, without reading them or asking Rome Cloud", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rome-credits-image-"));
    const path = join(dir, "huge.png");
    // A sparse file: 21 MB in size, no bytes on disk.
    const file = await open(path, "w");
    await file.truncate(21 * 1024 * 1024);
    await file.close();
    const { provider: images, fetchImpl } = provider(Response.json({ data: IMAGE }));

    const result = await images.generate({ prompt: "p", inputImagePaths: [path] });

    expect(result).toEqual({
      status: "failed",
      message: "the input images are larger than 20 MB in all",
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("is unavailable while the instance is not signed in to Rome Cloud", async () => {
    const { provider: images, fetchImpl } = provider(Response.json({}), "signed-out");

    expect(await images.availability()).toMatchObject({ available: false });
    expect((await images.generate({ prompt: "p" })).status).toBe("unavailable");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([
    [402, "insufficient_credits", "Rome credits are used up"],
    [403, "inference_not_enabled", "this account has no Rome credits"],
    [403, "instance_revoked", "Rome Cloud did not accept this Rome's sign-in"],
    [503, "inference_not_configured", "Rome Cloud does not offer image generation right now"],
  ])("is unavailable when Rome Cloud answers %i %s", async (status, code, reason) => {
    const { provider: images } = provider(refused(status, code, "no"));

    expect(await images.generate({ prompt: "p" })).toMatchObject({ status: "unavailable", reason });
  });

  it("is unavailable on a Rome Cloud that does not serve images yet", async () => {
    const { provider: images } = provider(new Response("Not found", { status: 404 }));

    expect((await images.generate({ prompt: "p" })).status).toBe("unavailable");
  });

  it("fails with Rome Cloud's message when it refuses this image", async () => {
    const { provider: images } = provider(
      refused(400, "image_rejected", "The safety system refused this prompt."),
    );

    expect(await images.generate({ prompt: "p" })).toEqual({
      status: "failed",
      message: "The safety system refused this prompt.",
    });
  });

  it("fails when Rome Cloud cannot be reached or answers without an image", async () => {
    expect(
      (await provider(new Error("socket hang up")).provider.generate({ prompt: "p" })).status,
    ).toBe("failed");
    expect((await provider(Response.json({})).provider.generate({ prompt: "p" })).status).toBe(
      "failed",
    );
  });
});
