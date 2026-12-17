import { expect, it } from "@rstest/core";
import { enablePromptWords } from "./this-mac-messages";

it("names the computer as its platform does, and leaves app windows out on Windows", () => {
  expect(enablePromptWords("en", "darwin")).toEqual({
    message: "Let Rome use this Mac?",
    detail: "Rome will be able to run programs, read and write files, and use app windows.",
    cancel: "Cancel",
    confirm: "Turn On",
  });
  expect(enablePromptWords("en", "win32").message).toBe("Let Rome use this PC?");
  expect(enablePromptWords("en", "win32").detail).not.toMatch(/window/);
  expect(enablePromptWords("zh-Hans", "win32").message).toBe("让 Rome 使用这台电脑？");
  expect(enablePromptWords("zh-Hant", "win32").message).toBe("讓 Rome 使用這台電腦？");
  expect(enablePromptWords("ja", "win32").message).toBe("Rome にこの PC の使用を許可しますか？");
});
