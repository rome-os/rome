import { expect, it } from "@rstest/core";
import { messagesFor } from "./messages.js";

it.each([
  ["en", "Search commands", "Duration"],
  ["fr", "Search commands", "Duration"],
  ["zh-Hans", "搜索命令", "耗时"],
  ["zh-CN", "搜索命令", "耗时"],
  ["zh-Hant", "搜尋指令", "耗時"],
  ["zh-TW", "搜尋指令", "耗時"],
  ["ja", "コマンドを検索", "所要時間"],
])("localizes the activity list and detail for %s", (locale, search, duration) => {
  const messages = messagesFor(locale);
  expect(messages.detail.search).toBe(search);
  expect(messages.command.duration).toBe(duration);
});

it.each([
  ["en", "Computer Use Log"],
  ["zh-Hans", "Computer Use 日志"],
  ["zh-Hant", "Computer Use 記錄"],
  ["ja", "Computer Use ログ"],
])("names the Computer Use log in %s", (locale, label) => {
  expect(messagesFor(locale).manage.auditLog).toBe(label);
});
