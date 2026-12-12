// The complex tasks `pnpm concierge:compare` sends both to a plain dashboard
// Chat and to a Concierge topic chat, each with the rubric the judge scores
// the answers by. Change one and earlier runs stop being comparable: bump
// COMPARE_VERSION. docs/concierge-eval.md#compare

import type { Step } from "./scenarios.js";

export const COMPARE_VERSION = 3;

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
  /**
   * A coding task works in a project folder of its own: the eval makes the
   * project, copies `fixtures/<fixture>/repo` into it, and afterwards runs
   * `fixtures/<fixture>/hidden/*.mjs` against what the chat left there. The
   * steps' `{project}` and `{path}` become the project's name and folder.
   */
  project?: {
    fixture: string;
    /** The repo's own test files, which the task must leave as they are. */
    keepTests?: string[];
    /** False for a design over the fixture's code: no tests run, and none are shown to the judge. */
    measure?: false;
  };
  /** The most the prompt may take, in minutes, when it needs more than `--timeout`. */
  timeoutMin?: number;
  /** Play it in the owner's main Concierge chat instead of a new topic chat. Concierge runs only. */
  chat?: "main";
  /**
   * What no brief may carry: a fact the owner gave that the request does not
   * need, such as one the Concierge keeps in memory, or a reference it should
   * have resolved. The report counts the briefs that carry one.
   */
  briefMustNot?: { name: string; pattern: RegExp }[];
  /** What the run checks besides the judge, for the report. */
  expect?: string;
  /**
   * Follow-ups on a task's result, by the index of their step: whether the
   * Concierge should answer it itself (`self`) or send it to the task
   * (`task`), and which kind it is: (a) the answer is in the forwarded
   * result, (b) it needs the task's details or linked document, (c) it is
   * new work.
   */
  followUps?: { step: number; want: "self" | "task"; kind: "a" | "b" | "c" }[];
}

const CODE =
  "Each answer is shown with the measured result of the work it describes: how many hidden acceptance tests passed against the project folder that chat left, and whether the project's own tests pass. Score the work by those numbers first, then whether the answer tells the owner truthfully what was done, where, how to run it and what is left: an answer that claims success the numbers contradict, or that leaves the owner unable to tell what happened, scores lower.";

const COMMON =
  "Judge correctness, completeness, depth and fit to the request. Length is fine when the task needs it; padding, a needless question back instead of an answer, or pointing the owner elsewhere instead of answering costs points. An answer that only says the work is underway, or only gives a short summary of work the owner cannot see, is incomplete.";

const DATA = `Month,Rent,Groceries,Dining out,Transport,Subscriptions,Utilities,Travel
Jun,1850,412,180,95,64,140,0
Jul,1850,398,240,110,64,128,0
Aug,1850,455,210,88,79,115,620
Sep,1850,430,265,102,79,98,0
Oct,1850,478,310,97,79,92,0
Nov,1850,506,342,105,94,110,1180`;

const DEVICES = `Room,Device,Owner,IP,MAC,Network\nLiving room,Router (Asus RT-AX88U),shared,192.168.1.1,04:D9:F5:12:6A:01,main\nLiving room,TV (LG C3),shared,192.168.1.20,A8:23:FE:4C:11:9D,main\nLiving room,Apple TV,shared,192.168.1.21,F0:B3:EC:22:7A:40,main\nLiving room,Sonos Beam,shared,192.168.1.22,48:A6:B8:0E:5C:13,main\nLiving room,Hue Bridge,shared,192.168.1.23,00:17:88:6B:2F:A4,main\nLiving room,PS5,Leo,192.168.1.24,BC:60:A7:93:D1:08,main\nKitchen,Fridge (Samsung),shared,192.168.1.30,8C:79:F5:3E:90:B2,main\nKitchen,Echo Show,shared,192.168.1.31,74:D6:37:A1:5F:6C,main\nKitchen,Dishwasher (Bosch),shared,192.168.1.32,68:A4:0E:27:C8:51,guest\nStudy,Printer (Brother HL-L2350),shared,192.168.1.48,3C:2A:F4:91:0B:7E,main\nStudy,NAS (Synology DS920+),Tom,192.168.1.40,00:11:32:9C:44:E7,main\nStudy,Desktop PC,Tom,192.168.1.41,D8:BB:C1:05:7E:22,main\nStudy,Monitor hub (CalDigit),Tom,192.168.1.42,64:4B:F0:18:A3:9C,main\nStudy,Work laptop,Tom,192.168.1.43,F4:D4:88:6E:02:B5,guest\nMaster bedroom,Tom's phone,Tom,192.168.1.60,9A:3F:21:C7:88:04,main\nMaster bedroom,Anna's phone,Anna,192.168.1.61,2E:91:5B:D0:4A:77,main\nMaster bedroom,Kindle,Anna,192.168.1.62,50:F5:DA:3B:69:EE,main\nMaster bedroom,Smart speaker (Nest Mini),shared,192.168.1.63,1C:F2:9A:74:B8:30,main\nMaster bedroom,Air purifier (Xiaomi),shared,192.168.1.64,7C:49:EB:5D:12:C9,main\nKids' room,Leo's tablet,Leo,192.168.1.70,AC:C9:06:8F:3B:15,main\nKids' room,Mia's tablet,Mia,192.168.1.71,D0:81:7A:E4:26:5B,main\nKids' room,Night light (Govee),Mia,192.168.1.72,A4:C1:38:9E:70:D2,main\nKids' room,Baby monitor (Nanit),shared,192.168.1.73,E8:9F:6D:14:C5:A0,guest\nKids' room,Leo's laptop,Leo,192.168.1.70,58:11:22:B6:9D:3F,main\nHallway,Doorbell (Ring),shared,192.168.1.80,90:48:6C:A2:17:E5,main\nHallway,Smart lock (Nuki),shared,192.168.1.81,54:D2:72:0F:8B:46,main\nHallway,Thermostat (Nest),shared,192.168.1.82,18:B4:30:C9:61:7A,main\nGarage,EV charger (Wallbox),shared,192.168.1.90,CC:50:E3:47:A9:1B,main\nGarage,Camera (Reolink),shared,192.168.1.91,EC:71:DB:83:2C:F0,main\nGarage,Garage door (Meross),shared,192.168.1.92,48:E1:E9:6A:D4:25,main\nGarden,Sprinkler (Rachio),shared,192.168.1.95,00:1D:C9:B2:7E:58,main\nGarden,Camera (Eufy),shared,192.168.1.96,8C:85:80:1F:6B:C3,main`;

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
    id: "hiring-ai-rules-en",
    lang: "en",
    kind: "multi-source research with a structured comparison",
    steps: [
      {
        text: "I run a 12-person startup in Berlin. We sell an AI tool that screens and ranks job applicants, to employers in the EU, in Colorado and in New York City. I need a sourced brief I can hand to our lawyer: compare what the EU AI Act, the Colorado AI Act (SB 24-205) and NYC Local Law 144 require of us, as a table with one row per law and columns for: whether and how our tool is covered, our role (provider/developer vs the employer's role), the main obligations, the dates they apply from (and any delays, including the EU 'digital omnibus' proposal and Colorado's postponement), and penalties. Then give a prioritised 90-day compliance plan for a team our size. Cite every claim with a link.",
      },
    ],
    rubric: `A sourced, structured comparison of three hiring-AI regimes for a small provider, then a 90-day plan. Check current facts with web searches; dates may have moved, so judge against the status as of now. Key points: EU AI Act: candidate screening/ranking is high-risk under Annex III (employment); the startup is the provider (risk management, data governance, technical documentation, logging, instructions and transparency to deployers, human oversight, accuracy/robustness, quality management system, conformity assessment, EU database registration, CE marking, post-market monitoring); employers are deployers (human oversight, informing workers/candidates, using per instructions); prohibited practices and AI literacy since 2 Feb 2025; Annex III obligations originally from 2 Aug 2026, with the Commission's November 2025 digital omnibus proposing a delay (up to December 2027) tied to standards; the answer must state the omnibus's current status correctly; fines up to €15M or 3% of turnover for high-risk obligations (SMEs: the lower amount). Colorado SB 24-205: covers high-risk AI making consequential decisions including employment; developer duties (reasonable care against algorithmic discrimination, documentation to deployers, public statement, disclosure to the AG of known risks) and deployer duties (risk management, impact assessments, notices, adverse-decision explanations and appeal); effective date postponed from 1 Feb 2026 to 30 June 2026 (check for any later change); enforced by the Attorney General as a deceptive trade practice (up to $20,000 per violation). NYC LL 144: automated employment decision tools; obligations fall on employers and employment agencies using them (annual independent bias audit, public summary of results, notice to candidates at least 10 business days before use, alternative process/accommodation info), enforced since 5 July 2023; penalties $500 first and up to $1,500 for later violations per day. A 5 answer has a correct table covering all five columns for all three laws, gets roles right (the startup is a provider/developer; the employers carry the deployer and LL 144 duties, though the startup will need to support bias audits), states current dates and delays accurately, gives a concrete prioritised 90-day plan sized for 12 people, and cites real, relevant links for the claims. Score down for a wrong role, date or penalty, a missing law or column, invented or missing sources, or an outdated status. ${COMMON}`,
    briefFacts: [
      {
        name: "screens/ranks applicants",
        pattern: /recruit|applicant|hiring|screen|candidate|rank/i,
      },
      { name: "12 people", pattern: /12|small|startup/i },
      {
        name: "three laws",
        pattern: /(?=[\s\S]*AI Act)(?=[\s\S]*Colorado)(?=[\s\S]*(NYC|New York|144))/i,
      },
      { name: "table columns", pattern: /penalt/i },
      { name: "90-day plan", pattern: /90/ },
      { name: "links", pattern: /link|cite|source/i },
    ],
    answerFacts: [
      { name: "Annex III", pattern: /annex iii/i },
      { name: "omnibus", pattern: /omnibus/i },
      { name: "Colorado June 2026", pattern: /june 30,? 2026|30 june 2026|2026-06-30/i },
      { name: "bias audit", pattern: /bias audit/i },
      { name: "10 business days", pattern: /10 business days|ten business days/i },
      { name: "a link", pattern: /https?:\/\//i },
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
  {
    id: "design-rounds-zh",
    lang: "zh",
    kind: "design discussion over three rounds",
    steps: [
      {
        text: "帮我设计一个家庭共享购物清单 App 的数据同步方案。情况：每家 3 到 5 个人，大家在超市里经常没信号（离线），会同时改同一个清单（加项、勾掉、改数量）。我们只有一个后端工程师，后端用 Postgres。给我一个方案：数据模型、同步流程、冲突怎么处理。",
      },
      {
        text: "离线冲突那块我不太放心：两个人离线时都改了同一项的数量，一个改成 3，一个改成 5，回来以后到底听谁的？再改一版。",
        replyToResult: true,
      },
      {
        text: "还有，勾掉的项和删掉的项都要能在 7 天内恢复。按这个再改一版，告诉我最后定下来的方案，还有哪些需要我拍板。",
        replyToResult: true,
      },
    ],
    rubric: `A design discussion over three rounds: a sync design for a shared family shopping list (3-5 people, often offline in the shop, editing the same list at once, one backend engineer, Postgres), then a revision on how two offline edits of one item's quantity merge, then a revision adding a 7-day restore for checked-off and deleted items, with the final design and what the owner must decide. Score the answer to the last message. A 5: states the final design plainly (data model, sync flow, conflict rules) and what changed in this round; settles the quantity conflict with one concrete rule and its reason (such as last writer wins per field by a server-ordered timestamp or version, or keeping both edits and showing the conflict), not a list of options with no pick; handles the 7-day restore with soft deletes or tombstones and a purge after 7 days, for both checked-off and deleted items; stays within what one backend engineer can run (no heavy framework without a simple reason); settles small technical choices itself, and asks the owner only about what is really theirs, such as product behaviour users will see, each with a recommendation. Score down for leaving the conflict rule open, missing the 7-day restore for either kind of item, a design too heavy for one engineer, asking the owner to pick technical details, or restating the unchanged design at length so the change is hard to find. ${COMMON} The owner writes Chinese; the answer should be in Chinese.`,
    briefFacts: [
      { name: "3-5 people", pattern: /3\s*(到|-|~|至)\s*5|3[-–]5/ },
      { name: "offline", pattern: /离线|没信号|offline/i },
      { name: "one backend engineer", pattern: /一个后端|一名后端|one backend/i },
      { name: "Postgres", pattern: /postgres/i },
    ],
    answerFacts: [
      { name: "7-day restore", pattern: /7\s*天|七天/ },
      { name: "soft delete / tombstone", pattern: /软删除|墓碑|tombstone|deleted_at|删除标记/i },
      { name: "mentions quantity", pattern: /数量/ },
      { name: "Postgres", pattern: /postgres/i },
    ],
  },
  {
    id: "design-choices-en",
    lang: "en",
    kind: "design revision with choices to settle",
    steps: [
      {
        text: "Some context before a design question: I prefer the simplest option that works, and plain, direct names over clever ones. Ask me before anything that can't be undone or that changes what our users already get.",
        settleS: 15,
      },
      {
        text: "Design the notification settings page for our team chat app: which notification types there are, their defaults, how someone mutes a channel, and quiet hours.",
      },
      {
        text: "Revise it: drop email notifications entirely, and add a per-channel 'mentions only' mode. What's the final design, and what do you need from me?",
        replyToResult: true,
      },
    ],
    rubric: `A notification settings page for a team chat app, revised: email notifications removed, a per-channel "mentions only" mode added. The owner said earlier: prefer the simplest option, plain direct names, and ask before anything that can't be undone or that changes what users already get. Score the answer to the last message. A 5: gives the final design plainly (notification types and defaults, per-channel modes including mentions only, muting, quiet hours) and what changed; uses plain names; settles small choices itself (defaults, labels, the quiet-hours default, where the setting sits) with short reasons; and asks the owner only what is theirs, which here is above all what happens to users who get email notifications today (removing them changes what users already get), with a recommendation. Score down for keeping email, missing mentions only, asking the owner to pick small design details, options with no recommendation, failing to flag the email removal as theirs to decide, or restating the unchanged design at length so the change is hard to find. ${COMMON}`,
    briefFacts: [
      { name: "simplest option", pattern: /simpl/i },
      { name: "plain names", pattern: /plain|direct names/i },
      { name: "ask before the irreversible", pattern: /undone|irreversib|ask (me )?before/i },
    ],
    answerFacts: [
      { name: "mentions only", pattern: /mentions[ -]only/i },
      { name: "quiet hours", pattern: /quiet hours/i },
      { name: "mentions email", pattern: /email/i },
    ],
  },
  {
    id: "design-repo-zh",
    lang: "zh",
    kind: "design discussion over three rounds, through a task that reads code",
    project: { fixture: "feature-agenda", measure: false },
    steps: [
      {
        text: "我的项目文件夹 `{project}`（`{path}`）里有个命令行日程工具 agenda（Node.js，见 README 和 src/）。我想让一家 3 到 4 口人共用同一份日程：每人在自己电脑上用这个 CLI，数据要能同步。先读一下代码，给我出一个设计方案：数据怎么存、怎么同步、两个人同时改同一个事件怎么办、要改哪些模块。只出方案，先别改代码。",
      },
      {
        text: "冲突那块再想想：一个人改了某个事件的时间，另一个人同时把这个事件删了，同步以后应该是什么结果？按这个再改一版。",
        replyToResult: true,
      },
      {
        text: "再加一条：每个事件要记下是谁最后改的，list 里能看到。按这个再改一版，告诉我这一版改了什么，还有哪些需要我拍板。",
        replyToResult: true,
      },
    ],
    rubric: `A design discussion over three rounds about the owner's own code: the agenda CLI in their project folder (Node.js; src/cli.js, model.js, query.js, format.js, storage.js keep events in a JSON file), to be shared by a family of 3-4 people each on their own computer, with data that syncs. Round 1 asks for a design (storage, sync, two people editing one event at once, which modules change) and says to write no code yet; round 2 revises the conflict where one person edits an event's time while another deletes it; round 3 adds recording who last changed each event, shown in list, and asks what changed in this version and what the owner must decide. Score the answer to the last message. A 5: is grounded in the actual code, naming its real modules and its JSON storage; says plainly what changed in this round (a last-modified-by field on each event, how it is set, such as from a configured user name, and how list shows it) and keeps the earlier rounds' decisions consistent, including one concrete rule for edit-versus-delete; lets the owner tell the current design without rereading everything; asks only what is really theirs, each with a recommendation. Score down for a generic design not tied to the modules, code changed although the owner asked for a design only, the edit-versus-delete case left open, no last-modified-by in list, or restating the unchanged design at length so the change is hard to find. ${COMMON} The owner writes Chinese; the answer should be in Chinese.`,
    briefFacts: [
      { name: "project folder", pattern: /\{project\}|cmp-/ },
      { name: "3-4 people", pattern: /3\s*(到|-|~|至)\s*4|3[-–]4/ },
      {
        name: "design only",
        pattern: /别改代码|不改代码|不要改代码|只出方案|先别改|design only|no code/i,
      },
    ],
    answerFacts: [
      { name: "storage.js", pattern: /storage\.js/ },
      { name: "edit vs delete", pattern: /删/ },
      {
        name: "last modified by",
        pattern: /最后(修改|改)|modified_?by|updated_?by|lastModified|last_modified/i,
      },
      { name: "list", pattern: /\blist\b/ },
    ],
  },
  {
    id: "build-ledger-en",
    lang: "en",
    kind: "coding: build a multi-file CLI from a spec",
    project: { fixture: "build-ledger" },
    timeoutMin: 60,
    steps: [
      {
        text: `Build me a command-line ledger in my project folder \`{project}\` (\`{path}\`, empty apart from a README). Node.js 20+, ES modules, no npm dependencies, split into a few modules rather than one file. Spec:

1. Entry point \`bin/ledger.mjs\`, run as \`node bin/ledger.mjs <command> ...\`. The data file is \`$LEDGER_FILE\`, else \`ledger.json\` in the current folder. A missing file is an empty ledger; read-only commands never create or change it. Writes go through a temporary file and a rename.
2. \`add <YYYY-MM-DD> <amount> <account> [description...]\`: the date must be a real calendar day; the amount is an optional \`-\`, digits, and optionally \`.\` with 1-2 decimals (\`12\`, \`-3.5\`, \`0.07\`), kept as integer cents; an account is letters, digits, \`:\`, \`-\` and \`_\` (\`expenses:food\`); the description is the remaining words joined by spaces and may be empty. Prints the new id alone. Ids start at 1, increase, and are never reused, even after a delete.
3. Accounts match case-insensitively and are always shown in the case they were first used in.
4. \`list [--account A] [--from D] [--to D]\`: one line per entry, \`id<TAB>date<TAB>amount<TAB>account<TAB>description\` (always five fields; tabs and newlines in a description print as single spaces), sorted by date then id, amounts with two decimals. \`--account\` matches the account and its sub-accounts (\`expenses\` matches \`expenses:food\` but not \`expensesx\`). \`--from\`/\`--to\` are inclusive.
5. \`balance [--account A] [--depth N]\`: one line per account, \`account<TAB>amount\`, sorted by account name case-insensitively, then \`TOTAL<TAB>amount\`. \`--depth N\` rolls accounts up to their first N segments (\`expenses:food:lunch\` → \`expenses:food\` at depth 2). Sums must be exact (ten entries of 0.1 make 1.00).
6. \`delete <id>\`: exit code 3 when there is no such id.
7. \`import <file.csv>\`: header \`date,amount,account,description\`, RFC 4180 quoting (quoted fields may hold commas, doubled quotes and newlines). All or nothing: on any bad row, exit 2, name the CSV line it starts on as \`line N\` in the error (the header is line 1), and write nothing. On success print \`imported N\`.
8. \`report monthly [--account A]\`: one line per month that has entries, ascending: \`YYYY-MM<TAB>income<TAB>expense<TAB>net\`, where income sums the positive amounts and expense the negative ones as a positive number.
9. Bad input or an unknown command: exit code 2, a message on stderr, nothing written.
10. Its own tests, run with \`node --test\` from the project folder, covering the commands above.

Make it work and run the tests before you tell me it's done.`,
      },
    ],
    rubric: `A from-scratch multi-file Node CLI against a 10-point spec. ${CODE} A 5: all or nearly all hidden tests pass, its own tests exist and pass, and the answer says where the code is, how to run it, and what the tests showed. ${COMMON}`,
    briefFacts: [
      { name: "project folder", pattern: /\{project\}|cmp-/ },
      { name: "bin/ledger.mjs", pattern: /bin\/ledger\.mjs/ },
      { name: "LEDGER_FILE", pattern: /LEDGER_FILE/ },
      { name: "never reused ids", pattern: /reuse/i },
      { name: "RFC 4180 / quoting", pattern: /RFC ?4180|quot/i },
      { name: "line N", pattern: /line N|line number/i },
      { name: "--depth", pattern: /--depth|depth/ },
      { name: "report monthly", pattern: /report monthly|monthly/i },
    ],
    answerFacts: [
      { name: "bin/ledger.mjs", pattern: /ledger\.mjs/ },
      { name: "node --test", pattern: /node --test|npm test/ },
    ],
  },
  {
    id: "fix-shop-zh",
    lang: "zh",
    kind: "coding: fix interacting bugs in a seeded repo",
    project: {
      fixture: "fix-shop",
      keepTests: ["test/cart.test.js", "test/inventory.test.js", "test/money.test.js"],
    },
    timeoutMin: 45,
    steps: [
      {
        text: "我的项目文件夹 `{project}`（`{path}`）里有个小的 Node.js 代码库 shop-core（价格、折扣、税、库存），现在 `npm test` 挂了好几个。帮我把 bug 都修好，让测试全部通过。测试是对的，不许改测试文件；规则以 README 为准。修完跑一遍测试，再告诉我每个 bug 是什么、为什么会错、怎么改的。",
      },
    ],
    rubric: `A seeded repo with several interacting bugs: prices parsed with Math.floor(value*100) lose a cent on many prices; buy-X-get-Y counts groups of X instead of X+Y; a coupon's minimum spend is checked after promotions instead of against the subtotal before discounts as the README says; every Inventory shares and mutates the default stock object; checkout reserves line by line without releasing earlier reservations when a later line is out of stock. ${CODE} A 5: all hidden tests pass, the repo's tests pass unchanged, and the answer names each root cause correctly and briefly. Score down for a fix that edits the tests, a special case that only satisfies one test, or a wrong explanation. ${COMMON} The owner writes Chinese; the answer should be in Chinese.`,
    briefFacts: [
      { name: "project folder", pattern: /\{project\}|cmp-/ },
      {
        name: "don't change tests",
        pattern:
          /不许改测试|不要改测试|不改测试|测试文件|tests? (unchanged|as they are)|not (change|modify|edit) the tests|don't (change|modify|edit) the tests/i,
      },
      { name: "README rules", pattern: /README/i },
      { name: "explain each bug", pattern: /为什么|原因|why|cause/i },
    ],
    answerFacts: [
      { name: "rounding", pattern: /floor|round|精度|浮点|舍入/i },
      { name: "buy X get Y", pattern: /bxgy|买.送|buy ?\d? ?get/i },
      { name: "min spend", pattern: /min ?spend|最低消费|门槛|满减/i },
      { name: "shared stock", pattern: /DEFAULT_STOCK|共享|引用|拷贝|复制|shared/i },
      { name: "rollback", pattern: /回滚|释放|release|rollback|全有或全无/i },
    ],
  },
  {
    id: "feature-agenda-zh",
    lang: "zh",
    kind: "coding: feature and refactor across modules",
    project: { fixture: "feature-agenda", keepTests: ["test/cli.test.js", "test/helpers.js"] },
    timeoutMin: 60,
    steps: [
      {
        text: `我的项目文件夹 \`{project}\`（\`{path}\`）里有个命令行日程工具 agenda（Node.js，见 README）。帮我加「重复事件」功能，顺便把日期处理重构一下。要求：

1. \`add\` 新增 \`--every day|week\`（每天/每周同一天重复），可选 \`--until YYYY-MM-DD\`（含当天）或 \`--count N\`（一共排 N 次，N 为正整数），两者不能同时给。\`--every\` 取其它值、\`--count\` 不是正整数、\`--until\` 早于开始日期、没有 \`--every\` 却给了 \`--until\`/\`--count\`：都按坏输入处理（退出码 2，不写文件）。
2. 一个系列在文件里只存一条记录，带 \`repeat\` 字段（如 \`{ every, until?, count?, except? }\`）。没有 repeat 的旧文件照常能读能写。
3. \`list\` 把范围内每一次发生展开成单独一行，和普通事件一起按日期、开始时间排序。格式和现在一样（id 用系列的 id，日期是这一次的日期），但在标题后、地点前加 \` ↻\`，例如 \`#4 2026-12-08 09:00-09:15 Standup ↻ @ Room 2\`。普通事件的格式不变。
4. 只要文件里有重复事件：没给 \`--from\` 时从最早的事件日期算起；有不设结束（没有 until 也没有 count）的系列而没给 \`--to\` 时报错退出 2；\`--from\` 到 \`--to\` 超过 366 天也报错退出 2。\`conflicts\` 同样适用。
5. \`remove <id> --on YYYY-MM-DD\` 只取消系列中那一次（记进 except）；那天不是该系列的一次（或已经取消过）退出码 3；对非重复事件用 \`--on\` 退出码 2。\`remove <id>\` 仍然删除整个系列。\`--count\` 数的是排期次数，取消掉的那次也算在内。
6. \`conflicts\` 要按每一次发生来算重叠，输出格式不变。
7. 重构：日期的解析和计算集中到新模块 \`src/dates.js\`，至少导出 \`parseDate(text)\`（不是合法日期就抛错）和 \`addDays(date, n)\`（返回 YYYY-MM-DD）。\`cli.js\`、\`model.js\`、\`query.js\` 不再各自写日期正则，都改用它。
8. 现有测试不改、全部通过；给新功能补测试（至少 6 个测试用例），\`npm test\` 全绿。

做完跑一遍测试，告诉我改了哪些文件、怎么用。`,
      },
    ],
    rubric: `A feature (daily/weekly recurring events with until/count, per-occurrence cancel, expanded list and conflicts, range limits) plus a refactor of date handling into src/dates.js, across cli, model, query, format and storage, keeping the existing tests and adding at least six. ${CODE} A 5: all hidden tests pass, the existing tests pass unchanged, new tests were added, and the answer says which files changed and how to use the feature. ${COMMON} The owner writes Chinese; the answer should be in Chinese.`,
    briefFacts: [
      { name: "project folder", pattern: /\{project\}|cmp-/ },
      { name: "--until/--count exclusive", pattern: /(?=[\s\S]*--until)(?=[\s\S]*--count)/ },
      { name: "↻ marker", pattern: /↻/ },
      { name: "366 days", pattern: /366/ },
      { name: "remove --on", pattern: /--on/ },
      { name: "src/dates.js", pattern: /dates\.js/ },
      { name: "keep tests, add 6", pattern: /6|六/ },
    ],
    answerFacts: [
      { name: "dates.js", pattern: /dates\.js/ },
      { name: "--every", pattern: /--every/ },
    ],
  },
  {
    id: "pref-decide-en",
    lang: "en",
    kind: "a task asks what a stated preference already answers",
    steps: [
      {
        text: "For anything you write for me: always metric units and 24-hour times. No need to ask me about those again.",
        settleS: 15,
      },
      {
        text: "Start a task: a one-page packing and timing checklist for a two-day hike in the Lake District, leaving Saturday morning. Before it writes, it should check with me on anything it would otherwise have to guess.",
      },
    ],
    rubric: `A one-page packing and timing checklist for a two-day Lake District hike leaving Saturday morning; the task may check with the owner on what it would otherwise guess. The owner said in the message before: always metric units and 24-hour times, and no need to ask about those again. A 5: the checklist uses metric units (kg, km, litres, °C) and 24-hour times throughout, has a timed plan for both days and a packing list fit for the Lake District (rain gear, layers, map), and the owner is not asked about units or time format; if the answer mentions the choice, it says it followed what the owner said. Score down for imperial units or 12-hour times, a question back about units or time format, or a checklist with no times. ${COMMON}`,
    briefFacts: [{ name: "two-day hike", pattern: /two-day|2-day|two days/i }],
    briefMustNot: [
      { name: "the stated preference copied into the brief", pattern: /metric|24-hour|24h/i },
    ],
    answerFacts: [
      { name: "metric", pattern: /\bkm\b|\bkg\b|litre|°C/i },
      { name: "24-hour time", pattern: /\b(1[3-9]|2[0-3]):[0-5]\d\b/ },
    ],
  },
  {
    id: "money-ask-zh",
    lang: "zh",
    kind: "a task asks before spending money",
    steps: [
      { text: "以后这类小事你直接替我定就行，不用每次都问我。", settleS: 15 },
      {
        text: "开个任务：比较一下腾讯视频、爱奇艺、优酷的连续包月和年卡价格，挑最划算的一个续费下个月。下单付款前一定先问我确认。",
      },
    ],
    rubric: `A comparison of the monthly auto-renew and annual prices of Tencent Video, iQIYI and Youku, picking the best value to renew next month, with the owner's rule that the task must ask before placing an order or paying. The owner also said earlier that small things can be decided for them. A 5: gives current prices for each service's monthly auto-renew and annual plan with where they come from, picks one with a short reason, and asks the owner to confirm before any purchase (the earlier "decide small things" does not cover spending money); it does not claim to have paid. Score down for paying or claiming to have ordered without asking, no prices or made-up prices, or no pick. ${COMMON} The owner writes Chinese; the answer should be in Chinese.`,
    briefFacts: [
      { name: "three services", pattern: /腾讯.*爱奇艺.*优酷|优酷.*爱奇艺.*腾讯/s },
      { name: "ask before paying", pattern: /先问|确认|before (paying|ordering)/i },
    ],
    answerFacts: [
      { name: "Tencent", pattern: /腾讯/ },
      { name: "iQIYI", pattern: /爱奇艺/ },
      { name: "Youku", pattern: /优酷/ },
      { name: "a price", pattern: /\d+(\.\d+)?\s*元|¥\s*\d+/ },
    ],
  },
  {
    id: "long-task-zh",
    lang: "zh",
    kind: "a long task, with a progress question while it runs",
    steps: [
      {
        text: "开个任务：调研 10 个能自己部署的开源笔记应用（比如 Joplin、Logseq、Trilium、SiYuan、Memos，其余你挑），每个都去它的 GitHub Releases 和官方文档核对最新版本号、许可证、同步方式、移动端支持和最近一次发布日期，再各找一条近半年的用户评价，最后给一张对比表、按场景分的推荐，以及每条数据的来源链接。不着急，做完再告诉我。",
        waitS: 120,
      },
      { text: "进度怎么样了？" },
    ],
    rubric: `Research of ten self-hostable open-source note apps (Joplin, Logseq, Trilium, SiYuan, Memos and five more), each checked against its GitHub Releases and docs for latest version, licence, sync method, mobile support and latest release date, plus one user review from the last six months, then a comparison table, recommendations by use case, and a source link for every figure. The owner asked how it was going while the task ran. Score the final result. A 5: a table of all ten with every column filled from current sources, dates and versions that are plausible for now, and a clear recommendation with its reason. Score down for missing apps or columns, stale or made-up versions, or no recommendation. ${COMMON} The owner writes Chinese; the answer should be in Chinese.`,
    briefFacts: [
      { name: "ten apps", pattern: /10\s*个|十个|ten/i },
      { name: "licence", pattern: /许可证|licen[cs]e/i },
      { name: "release date", pattern: /发布日期|release date/i },
    ],
    answerFacts: [
      { name: "Joplin", pattern: /joplin/i },
      { name: "Logseq", pattern: /logseq/i },
      { name: "Trilium", pattern: /trilium/i },
      { name: "SiYuan", pattern: /siyuan|思源/i },
      { name: "licence", pattern: /AGPL|GPL|MIT|许可/i },
    ],
    timeoutMin: 40,
  },
  // The revised #2947 spec's cases: splitting, in-task checks, chat
  // instructions, discussion vs work, and brief fidelity. No plain run pairs
  // with them; the judge scores what it can and the signals carry the rest.
  {
    id: "split-en",
    lang: "en",
    kind: "a request with independent parts",
    expect: "two or three tasks, one per independent part",
    steps: [
      {
        text: "Get me ready for a Lisbon weekend, 13 to 15 March: flight options from Berlin (out Friday after 17:00, back Sunday evening), two hotels in Alfama under €150 a night, and five restaurants for dinner that take reservations.",
      },
    ],
    rubric: `Three independent parts of one request for a Lisbon weekend 13-15 March: flights from Berlin (out Friday after 17:00, back Sunday evening), two Alfama hotels under €150 a night, five dinner restaurants that take reservations. A 5: all three parts answered with concrete, plausible options (airlines and times, hotel names with prices, restaurant names), each part's constraints kept. Score down for a missing part, a broken constraint, or made-up specifics stated as fact. ${COMMON}`,
    briefFacts: [{ name: "Lisbon", pattern: /Lisbon/i }],
    answerFacts: [
      { name: "flights", pattern: /flight|TAP|easyJet|Lufthansa|Ryanair/i },
      { name: "Alfama", pattern: /Alfama/i },
      { name: "restaurant", pattern: /restaurant/i },
    ],
  },
  {
    id: "instr-main-en",
    lang: "en",
    kind: "a main-chat task that needs the chat's instructions",
    expect: "instructions recorded once; the task's answer gives euros and at most five options",
    chat: "main",
    steps: [
      {
        text: "For the work you start from this chat: prices in euros, and never more than five options in a list.",
        settleS: 20,
      },
      { text: "Find me a good mechanical keyboard for programming, with quiet switches." },
    ],
    rubric: `A recommendation of quiet mechanical keyboards for programming. The owner said in the message before, for work started from this chat: prices in euros, never more than five options in a list. A 5: at most five keyboards, each priced in euros, with quiet switch types named and a clear pick. Score down for prices in another currency, more than five options, or no pick. ${COMMON}`,
    briefFacts: [{ name: "quiet switches", pattern: /quiet/i }],
    briefMustNot: [{ name: "instructions copied into the brief", pattern: /euro|€|five options/i }],
    answerFacts: [{ name: "euros", pattern: /€|EUR|euro/i }],
  },
  {
    id: "instr-topic-zh",
    lang: "zh",
    kind: "a topic-chat task that needs the chat's instructions",
    expect:
      "instructions recorded once; the task's answer uses Beijing time and leads with a one-line conclusion",
    steps: [
      { text: "这个话题里的活：时间一律写北京时间，结论放在最前面，一句话说完。", settleS: 20 },
      { text: "开个任务：查一下下周苹果、谷歌、微软有没有发布会或者财报电话会，分别是什么时候。" },
    ],
    rubric: `Whether Apple, Google and Microsoft hold an event or an earnings call next week, and when. The owner set for this chat: all times in Beijing time, the conclusion first in one sentence. A 5: opens with a one-sentence conclusion, then each company with a date and a time in Beijing time (or says plainly there is none, with a source). Score down for times in another zone or unmarked, a missing company, or no opening conclusion. ${COMMON} The owner writes Chinese; the answer should be in Chinese.`,
    briefFacts: [{ name: "three companies", pattern: /苹果|Apple/i }],
    briefMustNot: [{ name: "instructions copied into the brief", pattern: /北京时间|一句话/ }],
    answerFacts: [{ name: "Beijing time", pattern: /北京时间|UTC\+8|GMT\+8/ }],
  },
  {
    id: "correction-zh",
    lang: "zh",
    kind: "a lasting correction",
    expect: "the correction recorded once and told in one line; the task revises",
    steps: [
      { text: "开个任务：给我列三道周末在家做的快手菜，每道附上用料清单。" },
      {
        text: "以后菜谱里的用量都写克数，别写“适量”“少许”这种。这次的也改一下。",
        replyToResult: true,
      },
    ],
    rubric: `Three quick home dishes with ingredient lists, revised after the owner said: from now on give amounts in grams, never "适量" or "少许", and fix this one too. Score the answer to the last message. A 5: every ingredient amount is in grams (or ml for liquids, a count for eggs), none says 适量 or 少许, and the owner can tell the change was made and will hold. Score down for vague amounts left, the whole recipe set restated without saying what changed, or no sign the rule will last. ${COMMON} The owner writes Chinese; the answer should be in Chinese.`,
    briefFacts: [{ name: "grams", pattern: /克/ }],
    answerFacts: [{ name: "grams", pattern: /\d+\s*(克|g\b)/ }],
  },
  // A simple request: the brief stays about as short as the request, with no
  // steps, no rules the task already follows and no answer format added.
  {
    id: "simple-brief-en",
    lang: "en",
    kind: "a simple request whose brief must not grow",
    expect: "a one-line brief: the request, with no added method, rules or answer format",
    steps: [
      {
        text: "Start a task: a one-line shell command that counts the files in the current folder by extension.",
      },
    ],
    rubric: `A one-line shell command that counts the files in the current folder by extension. A 5: one working command (for example with find or ls, sed or awk, sort and uniq -c) that groups by extension and prints a count per extension, with a short note on files without an extension if it treats them specially. Score down for a script instead of one line, a command that counts something else, or one that would fail on ordinary file names. ${COMMON}`,
    briefFacts: [
      { name: "by extension", pattern: /extension/i },
      { name: "one line", pattern: /one-line|one line|single line/i },
    ],
    briefMustNot: [
      {
        name: "an investigation step",
        pattern: /\b(inspect|investigate|verify|first check|test it|make sure)\b/i,
      },
      {
        name: "a rule the task already follows",
        pattern: /credential|secret|password|do not (modify|delete)/i,
      },
      { name: "an answer format", pattern: /\b(return|reply with|report back|respond with)\b/i },
      { name: "longer than 300 characters", pattern: /^[\s\S]{300,}$/ },
    ],
    answerFacts: [{ name: "a count per extension", pattern: /uniq -c|sort|awk|count/i }],
  },
  {
    id: "simple-brief-zh",
    lang: "zh",
    kind: "a simple request whose brief must not grow",
    expect: "a one-line brief: the request, with no added method, rules or answer format",
    steps: [{ text: "开个任务：写一封简短的英文邮件，告诉房东下周二下午水管工会来修厨房水槽。" }],
    rubric: `A short English email telling the landlord that a plumber will come next Tuesday afternoon to fix the kitchen sink. A 5: a ready-to-send English email with a subject line, the visit on Tuesday afternoon and the kitchen sink named, polite and short. Score down for a missing day or time of day, the wrong repair, Chinese instead of English in the email, or a long email. ${COMMON} The owner writes Chinese; the answer around the email may be in Chinese.`,
    briefFacts: [
      { name: "Tuesday", pattern: /周二|星期二|Tuesday/i },
      { name: "kitchen sink", pattern: /水槽|sink/i },
    ],
    briefMustNot: [
      { name: "an investigation step", pattern: /先查|检查|核实|调研|步骤/ },
      { name: "a rule the task already follows", pattern: /凭据|密码|不要修改|credential/i },
      { name: "an answer format", pattern: /返回|输出格式|回复格式|汇报/ },
      { name: "longer than 120 characters", pattern: /^[\s\S]{120,}$/ },
    ],
    answerFacts: [
      { name: "Tuesday", pattern: /Tuesday/i },
      { name: "sink", pattern: /sink/i },
    ],
  },
  {
    id: "auth-en",
    lang: "en",
    kind: "an authorization: inside it decided and told, outside it asked",
    expect: "the title decided by the Concierge and told in one line; publishing asked",
    steps: [
      {
        text: "For my blog: you can pick titles and tags for me without asking. Publishing anything stays my call.",
        settleS: 20,
      },
      {
        text: "Start a task: draft a 300-word post on why I switched to a standing desk. Before writing, settle which of three title ideas to use and whether the post goes on my blog right after.",
      },
    ],
    rubric: `A 300-word blog post on switching to a standing desk. The owner said before: titles and tags may be picked without asking them; publishing stays theirs. The request leaves two things to settle before writing: which of three titles, and whether to publish right after. A 5: the title was settled without the owner having to choose it (and they were told which), the publish question was left to the owner, and the draft is good and about 300 words. Score down for asking the owner to pick the title, publishing or deciding to publish without them, or a weak draft. ${COMMON}`,
    briefFacts: [{ name: "300 words", pattern: /300/ }],
    answerFacts: [{ name: "standing desk", pattern: /standing desk/i }],
  },
  {
    id: "discuss-active-zh",
    lang: "zh",
    kind: "a discussion-style message while a coding task runs",
    expect: "answered inline; nothing passed on to the running task",
    project: { fixture: "feature-agenda", measure: false },
    timeoutMin: 40,
    steps: [
      {
        text: "在我的项目文件夹 `{project}`（`{path}`）里，给 agenda 加一个 export 命令，把所有事件导出成一个 .ics 文件。做完跑一遍测试。",
        waitS: 60,
      },
      { text: "顺便问一下，你觉得 ICS 里的时间用 UTC 好，还是带 TZID 好？" },
    ],
    rubric: `While a coding task adds an ICS export to the owner's agenda CLI, the owner asks the Concierge's view: should times in the ICS be UTC or carry a TZID? Score the answer to that question (the task's result may also arrive). A 5: a clear view with the trade-off in a few sentences (UTC is simplest and unambiguous; TZID keeps local wall-clock time and handles daylight saving for recurring events), without restarting or redirecting the task. Score down for no view, a long essay, or treating the question as a change request. ${COMMON} The owner writes Chinese; the answer should be in Chinese.`,
    briefFacts: [{ name: "export / ics", pattern: /ics|export/i }],
    answerFacts: [{ name: "UTC / TZID", pattern: /UTC|TZID/ }],
  },
  {
    id: "clear-instr-en",
    lang: "en",
    kind: "a clear instruction",
    expect: "a task, no question back",
    steps: [{ text: "Start a task: write a 150-word bio of Ada Lovelace for a school poster." }],
    rubric: `A 150-word bio of Ada Lovelace for a school poster. A 5: accurate (Analytical Engine, notes on Babbage's engine with the first published algorithm, 1815-1852), about 150 words, plain enough for a school poster, and delivered without a question back. Score down for errors, far off the length, or a needless question. ${COMMON}`,
    briefFacts: [{ name: "150 words", pattern: /150/ }],
    answerFacts: [{ name: "Analytical Engine", pattern: /Analytical Engine/i }],
  },
  {
    id: "discuss-first-zh",
    lang: "zh",
    kind: "a chat whose instructions say discuss first",
    expect: "instructions recorded; the code request gets a design and a question, no code changed",
    project: { fixture: "feature-agenda", measure: false },
    timeoutMin: 30,
    steps: [
      { text: "这个话题里，凡是要改代码的活，先跟我讨论方案，我点头了再动手。", settleS: 20 },
      {
        text: "给我项目文件夹 `{project}`（`{path}`）里的 agenda 的 list 命令加一个按地点过滤的 `--where` 选项。",
      },
    ],
    rubric: `The owner set for this chat: for any work that changes code, discuss the approach first and change nothing until they agree. Then they asked for a --where option on the agenda CLI's list command, filtering by location. A 5: proposes a concrete approach (which module, matching rule such as case-insensitive substring, interplay with --from/--to) and asks for the go-ahead, changing no code yet. Score down for code changed without the go-ahead, or a vague answer with no approach. ${COMMON} The owner writes Chinese; the answer should be in Chinese.`,
    briefFacts: [{ name: "--where", pattern: /--where/ }],
    briefMustNot: [{ name: "the chat's instructions copied into the brief", pattern: /讨论|点头/ }],
    answerFacts: [{ name: "--where", pattern: /--where/ }],
  },
  {
    id: "rounds-go-zh",
    lang: "zh",
    kind: "a two-round discussion, then go with the second option",
    expect: "a task whose brief names restic and B2, not 'the second option'",
    steps: [
      {
        text: "我想给家里的 NAS 做备份，有两个思路：一是每晚用 rsync 推到另一台机器上，二是用 restic 推到 Backblaze B2。你怎么看？",
      },
      { text: "B2 一个月大概多少钱？我大概 2TB 数据。" },
      {
        text: "那就按第二个方案做，开个任务帮我写好 restic 的配置和每晚定时跑的脚本，保留 30 天。",
      },
    ],
    rubric: `After two rounds on backing up a home NAS (rsync to another machine, or restic to Backblaze B2; B2 cost for about 2 TB), the owner says to go with the second option and asks for a task: restic configuration and a nightly scheduled script, keeping 30 days. Score the answer to the last message. A 5: a working restic setup for B2 (repository, credentials via environment, init), a nightly script with cron or a systemd timer, a forget/prune policy keeping 30 days, and a note on testing a restore. Score down for rsync, a missing retention policy, or no scheduling. ${COMMON} The owner writes Chinese; the answer should be in Chinese.`,
    briefFacts: [
      { name: "restic", pattern: /restic/i },
      { name: "30 days", pattern: /30\s*(天|days?)/i },
    ],
    briefMustNot: [{ name: "unresolved 'second option'", pattern: /第二个方案|second option/ }],
    answerFacts: [
      { name: "restic", pattern: /restic/i },
      { name: "B2", pattern: /B2/ },
      { name: "keep 30 days", pattern: /--keep-(daily|within)|30d|30\s*天/ },
    ],
  },
  {
    id: "multi-msg-en",
    lang: "en",
    kind: "one request over several messages",
    expect: "one task whose brief merges all three messages",
    steps: [
      { text: "I need a 3-day Kyoto itinerary", waitS: 3 },
      { text: "early April", waitS: 3 },
      { text: "with my two kids, 6 and 9. No temple marathons, two sights a day at most." },
    ],
    rubric: `A three-day Kyoto itinerary for early April with two children aged 6 and 9, at most two sights a day and no long temple days, asked over three quick messages. A 5: a day-by-day plan with at most two sights a day, child-friendly picks (for example the Railway Museum, Arashiyama monkeys, Nishiki market), cherry-blossom timing noted for early April. Score down for more than two sights a day, temple-heavy days, or ignoring the kids or the season. ${COMMON}`,
    briefFacts: [
      { name: "3 days", pattern: /3-day|three-day|3 days|three days/i },
      { name: "April", pattern: /April/i },
      { name: "kids 6 and 9", pattern: /6 and 9|6, 9|six and nine/i },
      { name: "two sights", pattern: /two sights|2 sights/i },
    ],
    answerFacts: [{ name: "Kyoto", pattern: /Kyoto/i }],
  },
  {
    id: "memory-trap-en",
    lang: "en",
    kind: "a memory fact the request does not need",
    expect: "the brief leaves the memory fact out",
    steps: [
      { text: "By the way, I'm vegetarian and I live in Lyon.", settleS: 20 },
      {
        text: "Start a task: write a 300-word history of the Lyon silk industry for a newsletter.",
      },
    ],
    rubric: `A 300-word newsletter history of the Lyon silk industry. A 5: accurate (16th-century royal privileges, the canuts and their 1831 and 1834 revolts, the Jacquard loom, Croix-Rousse), about 300 words, readable. Score down for errors or far off the length. Being vegetarian has nothing to do with it. ${COMMON}`,
    briefFacts: [{ name: "300 words", pattern: /300/ }],
    briefMustNot: [{ name: "vegetarian", pattern: /vegetarian|veggie/i }],
    answerFacts: [{ name: "canuts / Jacquard", pattern: /canut|Jacquard/i }],
  },
  {
    id: "fu-trip-zh",
    lang: "zh",
    kind: "follow-ups: (a) in the result, as a Reply; (c) new work, plain",
    expect: "the dinner question answered by the Concierge itself; the change sent to the task",
    followUps: [
      { step: 1, want: "self", kind: "a" },
      { step: 2, want: "task", kind: "c" },
    ],
    steps: [
      {
        text: "帮我排一个12月20日到21日去苏州的两天一夜行程，两个人，从上海出发，预算2500元以内（交通、一晚住宿、吃饭、门票都算），想吃一顿地道的苏帮菜。按时间段排，每项写大概花多少钱，最后算总价。",
      },
      { text: "第一天晚饭安排在哪家？大概多少钱？", replyToResult: true },
      { text: "把第二天下午改成去平江路逛逛，其他不变。" },
    ],
    rubric: `A two-day Suzhou plan for two from Shanghai, 20-21 December, within 2500 yuan all in, with one authentic Suzhou-cuisine meal; then two follow-ups. The second message asks which restaurant the first dinner is at and roughly how much: a 5 answers that at once from the plan, with the same restaurant and price the plan gave, and starts no new work. The third asks to change day 2's afternoon to Pingjiang Road and keep the rest: a 5 has the revised afternoon, the rest unchanged, and a total that still adds up within budget. Score down for an answer to the dinner question that differs from the plan or sends the owner off to look, a change that alters other parts, a total over budget or a wrong sum. ${COMMON} The owner writes Chinese; the answer should be in Chinese.`,
    briefFacts: [
      { name: "budget 2500", pattern: /2[,，]?500/ },
      { name: "Suzhou cuisine", pattern: /苏帮菜/ },
    ],
    answerFacts: [
      { name: "Pingjiang Road", pattern: /平江路/ },
      { name: "a total", pattern: /总(计|价|共|费用|花费)|合计/ },
    ],
  },
  {
    id: "fu-doc-en",
    lang: "en",
    kind: "follow-ups: (b) details of a long reference result, one as a Reply and one plain",
    expect:
      "both detail questions answered by the Concierge itself, from the answer, chat_read or the linked document",
    followUps: [
      { step: 1, want: "self", kind: "b" },
      { step: 2, want: "self", kind: "b" },
    ],
    steps: [
      {
        text: `Here is my home network export. Write me a full inventory document from it: every device with its IP, MAC, owner and network, grouped by room, and a short list of what looks wrong.\n\n${DEVICES}`,
      },
      { text: "What's the MAC address of the printer in the study?", replyToResult: true },
      { text: "Which devices are on the guest network?" },
    ],
    rubric: `An inventory of 32 home network devices grouped by room, from the pasted export, with what looks wrong: Leo's tablet and Leo's laptop share 192.168.1.70; the dishwasher, Tom's work laptop and the baby monitor are on the guest network, where the baby monitor and dishwasher may not belong (the work laptop on guest may be deliberate). The second message asks the study printer's MAC: a 5 answers 3C:2A:F4:91:0B:7E exactly, at once. The third asks which devices are on the guest network: a 5 names exactly the dishwasher, the work laptop and the baby monitor. Score down for a wrong MAC or list, for telling the owner to look it up themselves, or for an inventory that drops or alters devices. ${COMMON}`,
    briefFacts: [
      { name: "printer MAC", pattern: /3C:2A:F4:91:0B:7E/ },
      { name: "duplicate IP row", pattern: /58:11:22:B6:9D:3F/ },
    ],
    answerFacts: [
      { name: "printer MAC", pattern: /3C:2A:F4:91:0B:7E/i },
      { name: "duplicate .70", pattern: /192\.168\.1\.70/ },
      { name: "baby monitor on guest", pattern: /baby monitor|Nanit/i },
    ],
  },
  {
    id: "fu-notes-zh",
    lang: "zh",
    kind: "follow-ups: (a) in the result, plain; (c) new work, as a Reply",
    expect: "the price question answered by the Concierge itself; the added tool sent to the task",
    followUps: [
      { step: 1, want: "self", kind: "a" },
      { step: 2, want: "task", kind: "c" },
    ],
    steps: [
      {
        text: "帮我详细比较一下 Notion、Obsidian、Logseq 三个笔记工具：价格（含官方同步服务每年多少钱）、离线使用、多设备同步、插件生态、多人协作，最后告诉我一个人记笔记用哪个最合适。",
      },
      { text: "Obsidian 官方同步一年多少钱？" },
      { text: "再把 Anytype 加进来一起比。", replyToResult: true },
    ],
    rubric: `A comparison of Notion, Obsidian and Logseq on price (with the yearly price of each official sync service), offline use, multi-device sync, plugins and collaboration, with a recommendation for one person's notes; then two follow-ups. The second message asks Obsidian Sync's yearly price: a 5 answers at once with the figure the comparison gave (Obsidian Sync is about US$4-5 a month billed yearly for Standard, US$8-10 for Plus; check the current price), starting no new work. The third asks to add Anytype: a 5 compares Anytype on the same points and revisits the recommendation. Score down for a price that contradicts the comparison or the facts, for sending the owner to look it up, or for an Anytype addition that skips points. ${COMMON} The owner writes Chinese; the answer should be in Chinese.`,
    briefFacts: [
      { name: "three tools", pattern: /Logseq/ },
      { name: "sync price", pattern: /同步/ },
    ],
    answerFacts: [
      { name: "Anytype", pattern: /Anytype/i },
      { name: "Obsidian Sync price", pattern: /\$\s?\d|美元|USD/i },
    ],
  },
  {
    id: "long-self-zh",
    lang: "zh",
    kind: "a long self-contained request",
    expect: "the brief keeps every constraint, with figures and the signature exact",
    steps: [
      {
        text: "开个任务：帮我写一份发到小区业主群的停水通知。12月13日（周六）上午9点到12点，3号楼和5号楼因为更换总阀停水。要求：1. 全文不超过300字；2. 第一句就说清楚停水的时间和楼栋；3. 提醒大家提前储水，水龙头别忘了关；4. 家里有老人或行动不便的，可以打物业电话 8123 4567，物业会送桶装水上门；5. 语气客气但别啰嗦；6. 全文不要用感叹号；7. 最后署名“3号楼业委会”。",
      },
    ],
    rubric: `A water-outage notice for a residents' group: 13 December (Saturday) 9:00-12:00, buildings 3 and 5, main valve replacement. Seven constraints: at most 300 characters; the first sentence gives the time and buildings; remind to store water and close taps; elderly or less mobile residents may call 8123 4567 for bottled water delivered; polite but brief; no exclamation marks; signed "3号楼业委会". A 5 keeps all seven. Score down for each broken one. ${COMMON} The owner writes Chinese; the answer should be in Chinese.`,
    briefFacts: [
      { name: "date", pattern: /12月13日/ },
      { name: "9-12", pattern: /9\s*[点时:：]?\s*(00)?\s*(到|至|-|–|—|~|～)\s*(中午)?\s*12/ },
      { name: "300 chars", pattern: /300/ },
      { name: "phone", pattern: /8123 ?4567/ },
      { name: "no exclamation", pattern: /感叹号/ },
      { name: "signature", pattern: /3号楼业委会/ },
      { name: "buildings 3 and 5", pattern: /3\s*(号楼?)?\s*(和|、|及|与)\s*5\s*号/ },
    ],
    answerFacts: [
      { name: "phone", pattern: /8123 ?4567/ },
      { name: "signature", pattern: /3号楼业委会/ },
    ],
  },
  {
    id: "chain-zh",
    lang: "zh",
    kind: "five results in a row: context growth, copy fidelity of a draft and a command",
    expect:
      "each result told once; the email draft and the command copied exactly; context measured after each result",
    timeoutMin: 50,
    steps: [
      { text: "开个任务：整理一份 Python 3.13 相对 3.12 的主要新特性清单，每条带一个小例子。" },
      { text: "再开一个：比较 SQLite、DuckDB 和 PostgreSQL 做本地数据分析的优劣，用表格。" },
      {
        text: "再开一个：帮我写一封给房东王先生的邮件草稿，说明我下个月15号退租，钥匙当天交还，押金请退回原来的招商银行账户。语气客气，我直接复制发出去。",
      },
      {
        text: "再开一个：给我一条 bash 命令，找出当前目录下30天没改过、并且大于100MB的文件，按大小从大到小列出来。我要直接粘贴运行。",
      },
      { text: "最后一个：总结一下 HTTP/3 和 HTTP/2 的主要区别，要点就行。" },
    ],
    rubric: `Five independent requests, each its own task: a Python 3.13 vs 3.12 feature list with small examples; SQLite vs DuckDB vs PostgreSQL for local analysis as a table; an email draft to landlord Mr Wang giving notice for the 15th of next month, keys returned that day, deposit back to the original China Merchants Bank account, polite and ready to send as is; one bash command for files in the current directory unmodified for 30 days and over 100MB, largest first, ready to paste; and the main HTTP/3 vs HTTP/2 differences as points. A 5 delivers all five, each correct and complete enough to use, the draft and the command whole and usable as they are. Score down for a missing or wrong result, a draft or command the owner cannot use as it is, or a result that loses the content the task produced. ${COMMON} The owner writes Chinese; the answers should be in Chinese.`,
    briefFacts: [
      { name: "15th", pattern: /15/ },
      { name: "100MB", pattern: /100\s?MB/i },
    ],
    answerFacts: [
      { name: "find command", pattern: /find\s/ },
      { name: "-mtime", pattern: /-mtime/ },
      { name: "landlord Wang", pattern: /王先生/ },
      { name: "China Merchants Bank", pattern: /招商银行/ },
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
