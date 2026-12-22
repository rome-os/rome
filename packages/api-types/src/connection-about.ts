// What each kind of connection lets the agent do, as its page says it, in
// every language Rome writes: the `about` of `GET /api/connections`'s kinds
// and accounts. Core answers the route with these words, in the reader's
// language, and the dashboard's mock mode reads them too, so no client keeps
// a copy of its own: docs/design/connections.md.

import type { AccountEntry, KindAbout, KindEntry } from "./connection-kinds.js";

/** The languages Rome writes a kind's about in. */
export const ABOUT_LANGUAGES = ["en", "zh-CN", "zh-TW"] as const;
export type AboutLanguage = (typeof ABOUT_LANGUAGES)[number];

/**
 * The language Rome writes in for one language tag, such as `zh-Hant-TW` or
 * `en-US`, or null for a language it does not write. Chinese reads as its
 * script says, and with none as Traditional for a Taiwan, Hong Kong or Macau
 * region, else as Simplified.
 */
export function aboutLanguageOf(tag: unknown): AboutLanguage | null {
  if (typeof tag !== "string") return null;
  const parts = tag.trim().toLowerCase().replaceAll("_", "-").split("-");
  if (parts[0] === "en") return "en";
  if (parts[0] !== "zh") return null;
  if (parts.includes("hans")) return "zh-CN";
  if (parts.includes("hant") || parts.some((part) => ["tw", "hk", "mo"].includes(part))) {
    return "zh-TW";
  }
  return "zh-CN";
}

/**
 * The first language of an `Accept-Language` header that Rome writes, by the
 * weights the header gives, or null when it names none.
 */
export function aboutLanguageFromHeader(header: string | null | undefined): AboutLanguage | null {
  if (!header) return null;
  const ranked = header
    .split(",")
    .map((item, index) => {
      const [tag = "", ...params] = item.split(";").map((part) => part.trim());
      const q = params.find((param) => param.startsWith("q="));
      const weight = q === undefined ? 1 : Number(q.slice(2));
      return { tag, weight: Number.isFinite(weight) ? weight : 0, index };
    })
    .filter((item) => item.tag && item.weight > 0)
    .sort((a, b) => b.weight - a.weight || a.index - b.index);
  for (const { tag } of ranked) {
    const language = aboutLanguageOf(tag);
    if (language) return language;
  }
  return null;
}

/** A kind's words in one language. */
interface Words {
  /** What it lets the agent do, one line each. */
  lines: string[];
  /** The lines once the account's name is known, for a kind whose lines
   *  name the account. */
  named?: (account: string) => string[];
  note?: string;
}

/** A kind's words: English always, and the languages they are written in. */
type Written = { en: Words } & Partial<Record<Exclude<AboutLanguage, "en">, Words>>;

type Place = Record<AboutLanguage, string>;

/** "Reply when people message …" and "Start a task …", with `who` already
 *  spaced as the language writes a name inside a sentence. */
const REPLY_AND_START: Record<AboutLanguage, (who: string, where: string) => string[]> = {
  en: (who, where) => [
    `Reply when people message ${who}${where}`,
    "Start a task when a new message arrives",
  ],
  "zh-CN": (who, where) => [`有人${where}给${who}发消息时自动回复`, "收到新消息时启动任务"],
  "zh-TW": (who, where) => [`有人${where}給${who}發訊息時自動回覆`, "收到新訊息時啟動任務"],
};

/** How each language names the account before its name is known, and how
 *  it sets a name inside a sentence. */
const THIS_ACCOUNT: Place = { en: "this account", "zh-CN": "这个账号", "zh-TW": "這個帳號" };
const NAMED: Record<AboutLanguage, (name: string) => string> = {
  en: (name) => name,
  "zh-CN": (name) => ` ${name} `,
  "zh-TW": (name) => ` ${name} `,
};

/** A bot whose lines name it, as "Reply when people message @rome_bot". */
function namedBot(where: Place = { en: "", "zh-CN": "", "zh-TW": "" }): Written {
  const words = (language: AboutLanguage): Words => {
    const say = REPLY_AND_START[language];
    return {
      lines: say(THIS_ACCOUNT[language], where[language]),
      named: (account) => say(NAMED[language](account), where[language]),
    };
  };
  return { en: words("en"), "zh-CN": words("zh-CN"), "zh-TW": words("zh-TW") };
}

/**
 * Each kind's words, by its connection kind. The Traditional Chinese is
 * written by hand beside the Simplified, as the dashboard's `pnpm i18n:zh-TW`
 * once made it, and nothing converts one into the other: a change to a line
 * changes it in all three languages.
 */
const ABOUT: Readonly<Record<string, Written>> = {
  telegram: namedBot(),
  telegram_user: {
    en: {
      lines: [
        "Send messages from your account — reach suppliers and customers as you",
        "Read and summarize your chats and groups",
        "Notice when something needs your attention in a group",
      ],
      note: "Encrypted, stored only on your instance, visible in Telegram's active sessions. Disconnect anytime.",
    },
    "zh-CN": {
      lines: [
        "以你的身份从你的账号发消息——像你本人一样联系供应商和客户",
        "阅读并总结你的聊天和群组",
        "群里有需要你关注的事情时及时提醒你",
      ],
      note: "已加密，只存储在你的实例上，可在 Telegram 的活动会话中看到。随时可断开。",
    },
    "zh-TW": {
      lines: [
        "以你的身分從你的帳號發訊息——像你本人一樣聯絡供應商和客戶",
        "閱讀並總結你的聊天和群組",
        "群裡有需要你關注的事情時及時提醒你",
      ],
      note: "已加密，只儲存在你的執行個體上，可在 Telegram 的活動會話中看到。隨時可斷開。",
    },
  },
  line: namedBot(),
  whatsapp: {
    en: {
      lines: [
        "Reply when people message you on WhatsApp",
        "Start a task when a new message arrives",
      ],
    },
    "zh-CN": { lines: ["有人在 WhatsApp 上给你发消息时自动回复", "收到新消息时启动任务"] },
    "zh-TW": { lines: ["有人在 WhatsApp 上給你發訊息時自動回覆", "收到新訊息時啟動任務"] },
  },
  linkedin: {
    en: {
      lines: ["Keep a synced copy of your LinkedIn inbox", "Read and recap your LinkedIn chats"],
    },
    "zh-CN": { lines: ["保持同步你的领英收件箱副本", "阅读并总结你的领英聊天"] },
    "zh-TW": { lines: ["保持同步你的LinkedIn收件匣副本", "閱讀並總結你的LinkedIn聊天"] },
  },
  discord: namedBot({
    en: " in your servers",
    "zh-CN": "在你的服务器里",
    "zh-TW": "在你的伺服器裡",
  }),
  slack_app: {
    en: {
      lines: [
        "Answer your direct messages and mentions in your Slack workspace",
        "Read and sum up a channel once someone adds Rome to it",
        "Run tasks you ask for there and reply with the result",
      ],
    },
    "zh-CN": {
      lines: [
        "在你的 Slack 工作区里回复你的私信和提及",
        "把 Rome 拉进频道后，阅读并总结那里的讨论",
        "在那里帮你做事，做完把结果发回原处",
      ],
    },
    "zh-TW": {
      lines: [
        "在你的 Slack 工作區裡回覆你的私訊和提及",
        "把 Rome 拉進頻道後，閱讀並總結那裡的討論",
        "在那裡幫你做事，做完把結果發回原處",
      ],
    },
  },
  discord_app: {
    en: {
      lines: [
        "Answer your direct messages, and your @mentions in your servers",
        "Run tasks you ask for there and reply with the result",
      ],
    },
    "zh-CN": {
      lines: ["回复你的私信，以及你在服务器里的 @提及", "在那里帮你做事，做完把结果发回原处"],
    },
    "zh-TW": {
      lines: ["回覆你的私訊，以及你在伺服器裡的 @提及", "在那裡幫你做事，做完把結果發回原處"],
    },
  },
  feishu: {
    en: {
      lines: [
        "Reply when people message your agent on Feishu",
        "Answer in a group once you add the bot there and @mention it",
        "Start a task when a new message arrives",
      ],
    },
    "zh-CN": {
      lines: [
        "有人在飞书上给你的 agent 发消息时自动回复",
        "把机器人拉进群后，@它就会回答",
        "收到新消息时启动任务",
      ],
    },
    "zh-TW": {
      lines: [
        "有人在飛書上給你的 agent 發訊息時自動回覆",
        "把機器人拉進群後，@它就會回答",
        "收到新訊息時啟動任務",
      ],
    },
  },
  email: {
    en: { lines: ["Email your agent and it replies", "Start a task when a new email arrives"] },
    "zh-CN": { lines: ["给你的 agent 发邮件，它会回复", "收到新邮件时启动任务"] },
    "zh-TW": { lines: ["給你的 agent 發郵件，它會回覆", "收到新郵件時啟動任務"] },
  },
  agents: {
    en: {
      lines: [
        "Your dots message your agent through Rome Cloud",
        "Your agent messages a dot when something needs its attention",
      ],
    },
    "zh-CN": {
      lines: [
        "你的 dot 通过 Rome Cloud 给你的 agent 发消息",
        "有事需要处理时，你的 agent 给 dot 发消息",
      ],
    },
    "zh-TW": {
      lines: [
        "你的 dot 透過 Rome Cloud 給你的 agent 發訊息",
        "有事需要處理時，你的 agent 給 dot 發訊息",
      ],
    },
  },
  github: {
    en: {
      lines: [
        "Work with your repositories, issues, pull requests, and project boards as you",
        "React when something happens in your repositories",
      ],
      note: "You approve access on GitHub; you can disconnect here anytime.",
    },
    "zh-CN": {
      lines: [
        "以你的身份处理你的仓库、issue、pull request 和项目看板",
        "你的仓库里发生变化时作出响应",
      ],
      note: "你在 GitHub 上授权访问，随时可以在这里断开。",
    },
    "zh-TW": {
      lines: [
        "以你的身分處理你的儲存庫、issue、pull request 和專案看板",
        "你的儲存庫裡發生變化時做出回應",
      ],
      note: "你在 GitHub 上授權存取，隨時可以在這裡中斷連線。",
    },
  },
  github_app: {
    en: {
      lines: [
        "Work with the repositories where you install Rome's GitHub App, as you",
        "React when something happens there, without being a repository admin",
        "Pick those repositories on GitHub right after connecting; access renews by itself every 8 hours",
      ],
      note: "You approve access on GitHub; you can disconnect here anytime.",
    },
    "zh-CN": {
      lines: [
        "以你的身份处理装了 Rome GitHub App 的仓库",
        "这些仓库里发生变化时作出响应，不需要你是仓库管理员",
        "连接后接着在 GitHub 上选好仓库；访问权限每 8 小时自动续期",
      ],
      note: "你在 GitHub 上授权访问，随时可以在这里断开。",
    },
    "zh-TW": {
      lines: [
        "以你的身分處理裝了 Rome GitHub App 的儲存庫",
        "這些儲存庫裡發生變化時做出回應，不需要你是儲存庫管理員",
        "連線後接著在 GitHub 上選好儲存庫；存取權限每 8 小時自動續期",
      ],
      note: "你在 GitHub 上授權存取，隨時可以在這裡中斷連線。",
    },
  },
  google: {
    en: {
      lines: [
        "Find and read any of your mail, older and sent mail included, and save attachments",
        "Send new mail and replies, with Cc, Bcc and attachments, only after you approve each exact message",
        "Tell you right away when important mail reaches your inbox, and put other worthwhile mail in your briefs when they are on",
      ],
      note: "You approve access on Google. Rome never changes, labels or deletes your mail, and you can disconnect here anytime.",
    },
    "zh-CN": {
      lines: [
        "查找和阅读你的任何邮件，包括旧邮件和已发送的邮件，并保存附件",
        "发送新邮件和回复，可以带抄送、密送和附件；每封都要你批准原文后才发出",
        "收件箱来了重要邮件马上告诉你；其他值得一看的邮件，在你开启简报后放进简报",
      ],
      note: "你在 Google 上授权访问。Rome 不会修改、加标签或删除你的邮件，你随时可以在这里断开。",
    },
    "zh-TW": {
      lines: [
        "查詢和閱讀你的任何郵件，包括舊郵件和已傳送的郵件，並儲存附件",
        "傳送新郵件和回覆，可以帶副本、密件副本和附件；每封都要你核准原文後才發出",
        "收件匣來了重要郵件馬上告訴你；其他值得一看的郵件，在你開啟簡報後放進簡報",
      ],
      note: "你在 Google 上授權存取。Rome 不會修改、加標籤或刪除你的郵件，你隨時可以在這裡中斷連線。",
    },
  },
  microsoft: {
    en: {
      lines: [
        "Find and read any of your mail, older and sent mail included",
        "Send new plain-text mail only after you approve each exact message",
        "Tell you right away when important mail reaches your inbox, and put other worthwhile mail in your briefs when they are on",
      ],
      note: "You approve access on Microsoft. Rome never changes, moves or deletes your mail, and you can disconnect here anytime.",
    },
    "zh-CN": {
      lines: [
        "查找和阅读你的任何邮件，包括旧邮件和已发送的邮件",
        "发送新的纯文本邮件；每封都要你批准原文后才发出",
        "收件箱来了重要邮件马上告诉你；其他值得一看的邮件，在你开启简报后放进简报",
      ],
      note: "你在 Microsoft 上授权访问。Rome 不会修改、移动或删除你的邮件，你随时可以在这里断开。",
    },
    "zh-TW": {
      lines: [
        "查詢和閱讀你的任何郵件，包括舊郵件和已傳送的郵件",
        "傳送新的純文字郵件；每封都要你核准原文後才發出",
        "收件匣來了重要郵件馬上告訴你；其他值得一看的郵件，在你開啟簡報後放進簡報",
      ],
      note: "你在 Microsoft 上授權存取。Rome 不會修改、移動或刪除你的郵件，你隨時可以在這裡中斷連線。",
    },
  },
  mcp: {
    en: { lines: ["Use the tools the server offers"] },
    "zh-CN": { lines: ["使用这个服务器提供的工具"] },
    "zh-TW": { lines: ["使用這個伺服器提供的工具"] },
  },
  notion: {
    en: {
      lines: [
        "Read and edit the pages you share with Rome. Trash and comments need your approval each time",
      ],
      note: "You pick the pages on Notion; you can disconnect here anytime.",
    },
    "zh-CN": {
      lines: ["读取和编辑你分享给 Rome 的页面；移进回收站和发评论每次都要你批准"],
      note: "你在 Notion 上选择分享哪些页面，随时可以在这里断开。",
    },
    "zh-TW": {
      lines: ["讀取和編輯你分享給 Rome 的頁面；移進回收站和發評論每次都要你核准"],
      note: "你在 Notion 上選擇分享哪些頁面，隨時可以在這裡斷開。",
    },
  },
  shopify: {
    en: {
      lines: ["Update products and inventory, and read orders, in your store"],
      note: "You approve access on Shopify; you can disconnect here anytime.",
    },
    "zh-CN": {
      lines: ["更新你店铺的商品和库存，并读取订单"],
      note: "你在 Shopify 上授权访问，随时可以在这里断开。",
    },
    "zh-TW": {
      lines: ["更新你商店的商品和庫存，並讀取訂單"],
      note: "你在 Shopify 上授權存取，隨時可以在這裡中斷連線。",
    },
  },
};

/** Words in `language`: its own, then Simplified Chinese for Traditional,
 *  then English. */
function inLanguage(written: Written, language: AboutLanguage): Words {
  return (
    (language === "en" ? undefined : written[language]) ??
    (language === "zh-TW" ? written["zh-CN"] : undefined) ??
    written.en
  );
}

function aboutOf(words: Words, lines = words.lines): KindAbout {
  return { lines, ...(words.note ? { note: words.note } : {}) };
}

/** What a kind lets the agent do, in `language`; undefined for a kind Rome
 *  says nothing of, such as a service through Composio. */
export function kindAbout(kind: string, language: AboutLanguage): KindAbout | undefined {
  const written = Object.hasOwn(ABOUT, kind) ? ABOUT[kind] : undefined;
  return written ? aboutOf(inLanguage(written, language)) : undefined;
}

/** What one account lets the agent do, for a kind whose lines name the
 *  account, as "Reply when people message @rome_bot"; undefined for every
 *  other kind, and for an account with no name yet. */
export function accountAbout(
  kind: string,
  account: Pick<AccountEntry, "name" | "handle">,
  language: AboutLanguage,
): KindAbout | undefined {
  const written = Object.hasOwn(ABOUT, kind) ? ABOUT[kind] : undefined;
  const name = account.name || account.handle;
  if (!written || !name) return undefined;
  const words = inLanguage(written, language);
  return words.named ? aboutOf(words, words.named(name)) : undefined;
}

/** The kinds with each one's `about`, and each account's where its kind's
 *  lines name it, in `language`. */
export function withAbout(kinds: readonly KindEntry[], language: AboutLanguage): KindEntry[] {
  return kinds.map((entry) => {
    // A service of a kind that reaches several says what the kind does.
    const about = kindAbout(entry.kind.split(":")[0]!, language);
    return {
      ...entry,
      ...(about ? { about } : {}),
      accounts: entry.accounts.map((account) => {
        const named = accountAbout(entry.kind, account, language);
        return named ? { ...account, about: named } : account;
      }),
      ...(entry.otherWays ? { otherWays: withAbout(entry.otherWays, language) } : {}),
    };
  });
}
