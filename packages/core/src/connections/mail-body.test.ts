import { describe, expect, it } from "@rstest/core";
import { gmailBody, mailHtmlToText } from "./mail-body.js";

describe("mail body", () => {
  it("never downloads attachments and converts HTML into untrusted text", () => {
    const parsed = gmailBody({
      parts: [
        {
          mimeType: "text/html",
          body: {
            data: Buffer.from("<p>Hello <b>friend</b></p><script>bad()</script>").toString(
              "base64url",
            ),
          },
        },
        { filename: "secret.pdf", body: { size: 123, data: "ignored" } },
      ],
    });
    expect(parsed.text).toContain("Hello friend");
    expect(parsed.text).not.toContain("bad()");
    expect(parsed.attachments).toEqual([{ name: "secret.pdf", size: 123 }]);
    expect(mailHtmlToText("<a href='https://evil.test'>label</a>")).toBe("label");
    expect(mailHtmlToText("<p>foo_bar *sale* 1. item</p>")).toBe("foo_bar *sale* 1. item");
  });
});
