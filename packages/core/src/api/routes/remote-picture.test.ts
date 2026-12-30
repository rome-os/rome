import { describe, expect, it, rs } from "@rstest/core";
import { remotePictureRoutes } from "./remote-picture.js";
import { readRemotePicture } from "../../webchat/remote-picture.js";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const addressesOf = async (host: string) => [
  host === "inside.example.com" ? "10.0.0.4" : "93.184.216.34",
];
const answering = (answers: Record<string, () => Response>) =>
  rs.fn(async (url: string | URL | Request) => answers[String(url)]!()) as unknown as typeof fetch;

describe("a picture on another site", () => {
  it("is read, through a redirect, as the type its bytes say", async () => {
    const fetchImpl = answering({
      "https://a.example.com/p": () =>
        new Response(null, { status: 302, headers: { location: "https://b.example.com/p.png" } }),
      "https://b.example.com/p.png": () =>
        new Response(PNG, { headers: { "content-type": "text/html" } }),
    });
    const app = remotePictureRoutes({ fetchImpl, addressesOf });
    const response = await app.request(
      `/picture?url=${encodeURIComponent("https://a.example.com/p")}`,
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("image/png");
    expect(Buffer.from(await response.arrayBuffer())).toEqual(PNG);
  });

  it("is never read from this machine or its network, also after a redirect", async () => {
    const fetchImpl = answering({
      "https://a.example.com/p": () =>
        new Response(null, { status: 302, headers: { location: "http://127.0.0.1:4141/x" } }),
    });
    for (const url of [
      "http://localhost/x.png",
      "http://169.254.169.254/latest",
      "https://inside.example.com/x.png",
      "file:///etc/passwd",
      "https://a.example.com/p",
    ]) {
      expect(await readRemotePicture(url, { fetchImpl, addressesOf })).toBeNull();
    }
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("is refused when it is not a picture or is too large", async () => {
    const fetchImpl = answering({
      "https://a.example.com/page": () => new Response("<html></html>"),
      "https://a.example.com/huge": () =>
        new Response(Buffer.concat([PNG, Buffer.alloc(20 * 1024 * 1024)])),
    });
    for (const url of ["https://a.example.com/page", "https://a.example.com/huge"]) {
      expect(await readRemotePicture(url, { fetchImpl, addressesOf })).toBeNull();
    }
  });
});
