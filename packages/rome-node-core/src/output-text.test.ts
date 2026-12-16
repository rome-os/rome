import { describe, expect, it } from "@rstest/core";
import { codePageDecoder, decodeOutput, outputText } from "./output-text.js";

// "超大海景房" as cmd on Chinese Windows writes it: GBK, code page 936.
const gbk = Buffer.from("b3acb4f3baa3beb0b7bf0d0a", "hex");

describe("exec output text", () => {
  it("reads the code page from chcp in any system language", () => {
    expect(codePageDecoder("Active code page: 936\r\n")?.encoding).toBe("gbk");
    // chcp on Chinese Windows prints its label in GBK. latin1 keeps the digits intact.
    const chinese = Buffer.concat([
      Buffer.from("bbeeb6afb4fac2ebd2b3", "hex"),
      Buffer.from(": 936\r\n"),
    ]);
    expect(codePageDecoder(chinese.toString("latin1"))?.encoding).toBe("gbk");
    expect(codePageDecoder("Página de códigos activa: 1252")?.encoding).toBe("windows-1252");
    expect(codePageDecoder("Active code page: 932")?.encoding).toBe("shift_jis");
  });

  it("has no decoder for code pages TextDecoder cannot read or for no code page", () => {
    expect(codePageDecoder("Active code page: 437")).toBeNull();
    expect(codePageDecoder("Active code page: 65001")).toBeNull();
    expect(codePageDecoder("")).toBeNull();
  });

  it("decodes output that is not UTF-8 with the console code page", () => {
    expect(decodeOutput(gbk, codePageDecoder("Active code page: 936"))).toBe("超大海景房\r\n");
  });

  it("keeps valid UTF-8 as UTF-8 even when the console code page differs", () => {
    const utf8 = Buffer.from("超大海景房\n");
    expect(decodeOutput(utf8, codePageDecoder("Active code page: 936"))).toBe("超大海景房\n");
  });

  it("falls back to UTF-8 with replacement characters without a code page", () => {
    expect(decodeOutput(gbk, null)).toBe(gbk.toString("utf8"));
  });

  it.skipIf(process.platform === "win32")("reads output as UTF-8 off Windows", async () => {
    expect(await outputText(gbk)).toBe(gbk.toString("utf8"));
    expect(await outputText(Buffer.from("超大海景房"))).toBe("超大海景房");
  });
});
