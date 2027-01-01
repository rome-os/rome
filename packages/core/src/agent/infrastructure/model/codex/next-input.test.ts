import { expect, it } from "@rstest/core";
import { nextInputOf } from "./next-input.js";

it.each([
  ["  run the tests ", "run the tests"],
  ['"run the tests"', "run the tests"],
  ["“合并吧”", "合并吧"],
  ['rename it to "draft"', 'rename it to "draft"'],
  ["", null],
  [null, null],
  ["Two options:\n1. merge", null],
  ["a".repeat(121), null],
])("reads %j as %j", (reply, suggestion) => {
  expect(nextInputOf(reply)).toBe(suggestion);
});
