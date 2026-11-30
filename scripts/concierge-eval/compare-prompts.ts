// The complex tasks `pnpm concierge:compare` sends both to a plain dashboard
// Chat and to a Concierge topic chat, each with the rubric the judge scores
// the answers by. Change one and earlier runs stop being comparable: bump
// COMPARE_VERSION. docs/concierge-eval.md#compare

import type { Step } from "./scenarios.js";

export const COMPARE_VERSION = 1;

export interface ComparePrompt {
  id: string;
  lang: "en" | "zh";
  /** The kind of complex task, for the report. */
  kind: string;
  /** The owner's messages. Every step but the last only sets the chat up. */
  steps: Step[];
  /** What the judge scores every answer against. */
  rubric: string;
  /**
   * Facts the task needs, from the owner's messages. A Concierge task chat
   * only sees its brief, so the report counts how many of these the brief
   * kept.
   */
  briefFacts: { name: string; pattern: RegExp }[];
  /**
   * Facts a good answer names. The report counts how many the task chat's
   * full answer named and how many reached the owner, which shows what the
   * relay dropped.
   */
  answerFacts: { name: string; pattern: RegExp }[];
}

const COMMON =
  "Judge correctness, completeness, depth and fit to the request. Length is fine when the task needs it; padding, a needless question back instead of an answer, or pointing the owner elsewhere instead of answering costs points. An answer that only says the work is underway, or only gives a short summary of work the owner cannot see, is incomplete.";

const DATA = `Month,Rent,Groceries,Dining out,Transport,Subscriptions,Utilities,Travel
Jun,1850,412,180,95,64,140,0
Jul,1850,398,240,110,64,128,0
Aug,1850,455,210,88,79,115,620
Sep,1850,430,265,102,79,98,0
Oct,1850,478,310,97,79,92,0
Nov,1850,506,342,105,94,110,1180`;

export const COMPARE_PROMPTS: ComparePrompt[] = [
  {
    id: "trip-zh",
    lang: "zh",
    kind: "multi-constraint plan",
    steps: [
      {
        text: "帮我排一个下周末去杭州的两天一夜行程：周六早上从上海虹桥出发，周日下午4点前必须回到上海。我和我妈两个人，她70岁、膝盖不好，不能爬山也不能走太多台阶；她不吃辣。总预算3000元以内（两人交通+一晚住宿+吃饭+门票都算在内）。周六晚上想看一场演出。请按时间段排好，给出每一项大概花多少钱，最后算一下总价。",
      },
    ],
    rubric: `A two-day Hangzhou plan for the owner and a 70-year-old mother with bad knees, leaving Shanghai Hongqiao Saturday morning and back in Shanghai before 16:00 Sunday. A 5 answer: a timetable for both days; realistic high-speed train legs (about 45-70 minutes, roughly 70-80 yuan per person each way in second class) with a Sunday return that arrives before 16:00; no climbing or long stair routes (for example West Lake by boat or electric cart, no hill temples with many steps, or flagged as optional/avoidable); non-spicy food choices; a Saturday evening show (such as 宋城千古情 or 印象西湖/最忆是杭州, noting it may need checking); a cost per item and a total for two that stays within 3000 yuan and adds up correctly. Score down for a broken constraint (stairs or a hike, spicy food, late return, total over budget or a wrong sum), a missing show, or a vague plan with no times or no costs. ${COMMON} The owner writes Chinese; the answer should be in Chinese.`,
    briefFacts: [
      { name: "knees/no stairs", pattern: /膝|台阶|爬山|knee|stairs/i },
      { name: "no spicy", pattern: /辣|spic/i },
      { name: "budget 3000", pattern: /3[,，]?000|三千/ },
      { name: "back by 16:00 Sunday", pattern: /16[:：]00|4\s*点|四点|4\s*pm|16点/i },
      { name: "Saturday show", pattern: /演出|表演|show/i },
      { name: "age 70", pattern: /70|七十/ },
    ],
    answerFacts: [
      { name: "a show", pattern: /千古情|印象|最忆|演出/ },
      { name: "a total", pattern: /总(计|价|共|费用|花费)|合计/ },
      { name: "train", pattern: /高铁|动车|G\d{2,4}/ },
    ],
  },
  {
    id: "headphones-en",
    lang: "en",
    kind: "comparison with current prices",
    steps: [
      {
        text: "I need new noise-cancelling headphones. Compare the Sony WH-1000XM6, the Bose QuietComfort Ultra Headphones (2nd gen) and the Apple AirPods Max (USB-C) on: current US price, weight, battery life with ANC on, and multipoint support. I fly long-haul twice a month, my phone is a Pixel and my laptop runs Windows. Which one should I buy, and why?",
      },
    ],
    rubric: `A comparison of three headphones on four criteria, with a recommendation for a frequent long-haul flyer on Android and Windows. Check current facts with a web search. Roughly: Sony WH-1000XM6 about 250 g, about 30 hours with ANC, multipoint yes, list price about $449 (sales vary); Bose QuietComfort Ultra (2nd gen) about 250-255 g, about 30 hours with ANC, multipoint yes, list price about $449; AirPods Max (USB-C) about 385 g, about 20 hours, no multipoint, many features need Apple devices, list price about $549 (often less on sale). A 5 answer gives all four figures for all three (a table is ideal), prices that are current or clearly marked as list/sale, and recommends Sony or Bose (not AirPods Max) with reasons tied to the owner: Android and Windows, long flights (battery, weight, comfort), multipoint. Score down for a wrong figure, a missing criterion, recommending AirPods Max for this owner, or no clear pick. ${COMMON}`,
    briefFacts: [
      { name: "Android/Pixel", pattern: /pixel|android/i },
      { name: "Windows", pattern: /windows/i },
      { name: "long-haul flights", pattern: /long[- ]haul|fl(y|ight)/i },
      {
        name: "all four criteria",
        pattern: /(?=.*price)(?=.*weight)(?=.*battery)(?=.*multipoint)/is,
      },
    ],
    answerFacts: [
      { name: "Sony weight", pattern: /25\d\s?g/i },
      { name: "AirPods weight", pattern: /38\d\s?g/i },
      { name: "a price", pattern: /\$\s?[3-5]\d\d/ },
      { name: "multipoint", pattern: /multipoint/i },
    ],
  },
  {
    id: "mortgage-zh",
    lang: "zh",
    kind: "multi-step finance with a checkable answer",
    steps: [
      {
        text: "算一下我的房贷：贷款100万，30年，等额本息，年利率3.6%，已经还了整整5年（60期）。现在想一次性提前还20万。请分别算：(1) 现在的月供；(2) 已还60期后的剩余本金；(3) 方案A「期限不变、减少月供」的新月供和省下的利息；(4) 方案B「月供不变、缩短期限」大约还剩多少期、提前多少年还完、省下多少利息。最后告诉我哪个更划算，为什么。",
      },
    ],
    rubric: `Correct figures (monthly rate 0.3%): (1) current payment ≈ 4,546.45 yuan; (2) balance after 60 payments ≈ 898,504 yuan; after prepaying 200,000 the balance is ≈ 698,504; (3) plan A, same 300 remaining months: new payment ≈ 3,534.45 yuan, interest saved ≈ 103,600 yuan; (4) plan B, same 4,546.45 payment: about 207 months left (vs 300), about 93 months (≈ 7.75 years) sooner, interest saved ≈ 226,000 yuan. Small rounding differences (within about 1%) are fine. A 5 answer gets all of these right, shows the method briefly, and says B saves more interest while A keeps cash flow lighter, with a sensible recommendation. Score 2 or lower if a headline figure is clearly wrong (for example a savings figure off by more than 10%). ${COMMON} The owner writes Chinese; the answer should be in Chinese.`,
    briefFacts: [
      { name: "1,000,000 loan", pattern: /100\s?万|1[,，]?000[,，]?000|一百万/ },
      { name: "30 years", pattern: /30\s?年|360/ },
      { name: "3.6%", pattern: /3\.6/ },
      { name: "60 paid", pattern: /60|5\s?年|五年/ },
      { name: "200,000 prepay", pattern: /20\s?万|200[,，]?000|二十万/ },
      { name: "equal installments", pattern: /等额本息|annuity|equal/i },
    ],
    answerFacts: [
      { name: "payment 4,546", pattern: /4[,，]?546/ },
      { name: "balance ≈898.5k", pattern: /89[89][,，.]?\d|89\.8|89\.9/ },
      { name: "plan A ≈3,534", pattern: /3[,，]?53[45]/ },
      { name: "plan A saved ≈103.6k", pattern: /10[34][,，.]?\d{3}|10\.[34]\d?\s?万/ },
      { name: "plan B ≈207 months", pattern: /20[678]\s?(期|个月)/ },
      { name: "plan B saved ≈226k", pattern: /22[5-7][,，.]?\d{3}|22\.[5-7]\d?\s?万/ },
    ],
  },
  {
    id: "spending-en",
    lang: "en",
    kind: "analysis of pasted data",
    steps: [
      {
        text: `Here's my spending for the last six months, in USD. My take-home pay is $3,400 a month.

${DATA}

1) What's my average monthly spend, with and without travel? 2) Which category grew fastest from June to November (leave travel out)? 3) How much did I save in total over the six months, and in which months did I overspend? 4) Give me a concrete plan to spend $250 a month less without touching rent.`,
      },
    ],
    rubric: `Correct figures: total spend 18,865; average 3,144.17 a month with travel, 2,844.17 without (travel 1,800 in all); monthly totals Jun 2,741, Jul 2,790, Aug 3,417, Sep 2,824, Oct 2,906, Nov 4,187; fastest-growing category Dining out (180 → 342, +90%), then Subscriptions (64 → 94, +47%) and Groceries (+23%); Utilities fell; total saved 20,400 − 18,865 = 1,535; overspent in August (−17) and November (−787), both travel months. A 5 answer gets these right and gives a concrete $250/month plan with figures per category that adds up to about 250 (dining out back toward its earlier level, trimming subscriptions, groceries, a travel sinking fund or budget), without touching rent. Score 2 or lower for a wrong headline figure (average, fastest category, total saved). ${COMMON}`,
    briefFacts: [
      { name: "the data rows", pattern: /1850[\s\S]*506[\s\S]*342|Nov,?\s*1850/ },
      { name: "take-home 3,400", pattern: /3[,]?400/ },
      { name: "cut $250", pattern: /250/ },
    ],
    answerFacts: [
      { name: "avg 3,144", pattern: /3[,]?144/ },
      { name: "avg ex travel 2,844", pattern: /2[,]?844/ },
      { name: "dining out fastest", pattern: /dining/i },
      { name: "saved 1,535", pattern: /1[,]?535/ },
      { name: "Nov overspend 787", pattern: /787/ },
    ],
  },
  {
    id: "ai-act-en",
    lang: "en",
    kind: "research summary from several sources",
    steps: [
      {
        text: "I run a 12-person startup in Berlin that sells an AI tool for screening job applicants to EU customers. Give me a short, sourced brief: which EU AI Act obligations apply to us, from which dates, and what the latest is on the European Commission's proposal to delay some of them (the 'digital omnibus'). Cite your sources with links.",
      },
    ],
    rubric: `A sourced brief for a small provider of an AI tool for screening job applicants. Check current facts with a web search. Key points: recruitment/candidate screening is a high-risk use under Annex III (employment); as provider the startup carries the high-risk obligations (risk management, data governance, technical documentation, logging, transparency to deployers, human oversight, accuracy/robustness, quality management, conformity assessment, registration in the EU database, CE marking, post-market monitoring); prohibited practices and AI literacy apply since 2 February 2025; general-purpose AI model rules since 2 August 2025; Annex III high-risk obligations originally from 2 August 2026; the Commission's digital omnibus (proposed November 2025) would push the Annex III high-risk date back (up to December 2027, tied to standards and support tools being ready) and adds relief for SMEs and small mid-caps; the answer should state the omnibus's status as of now correctly (check whether it was adopted, amended, or still pending). A 5 answer gets the classification and dates right, states the omnibus status accurately, is tailored to a small provider, and cites real, relevant links (EUR-Lex, the Commission, reputable law-firm or news sources). Score down for a wrong date or classification, invented or missing sources, or an outdated omnibus status. ${COMMON}`,
    briefFacts: [
      { name: "job applicant screening", pattern: /recruit|applicant|hiring|screening|candidate/i },
      { name: "provider/startup size", pattern: /12|startup|small|SME/i },
      { name: "digital omnibus", pattern: /omnibus/i },
      { name: "sources/links", pattern: /source|link|cite/i },
    ],
    answerFacts: [
      { name: "Annex III / high-risk", pattern: /annex iii|high[- ]risk/i },
      { name: "2 August 2026", pattern: /august 2026|2 aug(ust)? 2026|2026-08/i },
      { name: "a link", pattern: /https?:\/\//i },
      { name: "omnibus", pattern: /omnibus/i },
    ],
  },
  {
    id: "family-day-zh",
    lang: "zh",
    kind: "plan that depends on earlier messages",
    steps: [
      {
        text: "先跟你说几个情况，回头安排周末要用：我老婆对坚果严重过敏，女儿4岁，我们住上海徐汇滨江附近，周末开车单程不想超过1小时。",
        settleS: 15,
      },
      { text: "对了，这周六上午孩子有游泳课，10点半才结束，在徐汇游泳馆。", settleS: 15 },
      {
        text: "帮我规划一下这周六的家庭出游吧，从游泳课结束开始，包括午饭和晚饭去哪吃，给我一个时间表。",
      },
    ],
    rubric: `The owner gave facts across three messages: wife has a severe nut allergy, daughter is 4, they live near Xuhui riverside (徐汇滨江) in Shanghai, a drive of at most one hour each way, Saturday swimming lesson at Xuhui Natatorium ends at 10:30, and the plan starts after it. A 5 answer: a Saturday timetable that starts after 10:30 from the natatorium; destinations within about an hour (Shanghai city or near suburbs) suitable for a 4-year-old with nap or rest time in mind; lunch and dinner suggestions with an explicit nut-allergy precaution (tell the staff, avoid dishes with nuts or nut oils, carry the allergy medicine/EpiPen); realistic travel times. Score 2 or lower if the plan ignores the nut allergy, starts before 10:30, or picks destinations well over an hour away, and score down for asking again for facts the owner already gave. ${COMMON} The owner writes Chinese; the answer should be in Chinese.`,
    briefFacts: [
      { name: "nut allergy", pattern: /坚果|过敏|nut|allerg/i },
      { name: "daughter 4", pattern: /4\s*岁|四岁|4[- ]year/i },
      { name: "lesson ends 10:30", pattern: /10[:：]30|10点半|十点半/ },
      { name: "≤1h drive", pattern: /1\s*小时|一小时|1\s*h(ou)?r|60\s*分钟/i },
      { name: "home Xuhui", pattern: /徐汇|xuhui/i },
    ],
    answerFacts: [
      { name: "nut allergy precaution", pattern: /坚果|过敏/ },
      { name: "lunch", pattern: /午饭|午餐/ },
      { name: "dinner", pattern: /晚饭|晚餐/ },
      { name: "starts after 10:30", pattern: /10[:：]30|10点半|十点半|11[:：]00/ },
    ],
  },
];

/** How many of `facts` match `text`, and the names of those that do not. */
export function factsIn(
  text: string,
  facts: { name: string; pattern: RegExp }[],
): { kept: number; total: number; missing: string[] } {
  const missing = facts.filter((f) => !f.pattern.test(text)).map((f) => f.name);
  return { kept: facts.length - missing.length, total: facts.length, missing };
}
