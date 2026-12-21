import { describe, expect, it } from "@rstest/core";
import { mentionsDateOrTime } from "./brief-spoken-dates.js";

describe("mentionsDateOrTime", () => {
  it.each([
    "We review on 2026-12-16.",
    "Ship it by Friday",
    "Wednesday standup",
    "Saturday works",
    "Dinner tomorrow?",
    "call at 3pm",
    "明早 9 a.m. 出发",
    "meeting 10:30",
    "dentist on Dec 18",
    "the 18th of December",
    "launch next week",
    "back in 2 days",
    "due by end of month",
    "12/18 收尾",
    "明天提醒我",
    "下周三开会",
    "周五之前发出去",
    "3月15号交",
    "十二月底",
    "下午三点半",
    "8点碰一下",
    "三天后再看",
    "过两天再说",
    "月底前截止",
    "下週三開會",
    "禮拜五",
    "今日要交",
    "明日再說",
    "下午三點半",
    "三天後再看",
    "see you tmr",
    "八点开会",
    "三點見",
    "两点前发给我",
    "十二点吃饭",
    "一点钟出发",
  ])("keeps %s", (text) => {
    expect(mentionsDateOrTime(text)).toBe(true);
  });

  it.each([
    "看下进度",
    "继续",
    "改一点就行",
    "有点问题，先修一下",
    "check the PR again",
    "This is due to a race",
    "May I ask a question?",
    "upgrade to Opus 4.5",
    "rome#3816 merged",
    "review 2 decisions",
    "check 3 separate PRs",
    "差一点就好了",
  ])("drops %s", (text) => {
    expect(mentionsDateOrTime(text)).toBe(false);
  });
});
