import type { DesktopLocale } from "../locale";

/** What the quick start box says, in the app's language. `{name}` is a topic chat's name. */
export interface QuickStartStrings {
  placeholder: string;
  placeholderIn: string;
  mainChat: string;
  findTopic: string;
  noTopic: string;
  send: string;
  failed: string;
  /** The placeholder beside a pick. */
  pickPlaceholder: string;
  /** What the highlight says over an app Rome never reads, such as a password manager. `{app}` is its name. */
  cantPick: string;
  /** A dragged area, as the highlight and the box name it. `{size}` is its size, such as 640 × 320. */
  area: string;
}

export const quickStartStrings: Record<DesktopLocale, QuickStartStrings> = {
  en: {
    placeholder: "Ask Rome anything",
    placeholderIn: "Message in {name}",
    mainChat: "Main chat",
    findTopic: "Find a topic chat",
    noTopic: "No topic chat matches",
    send: "Send",
    failed: "Couldn't send. Try again.",
    pickPlaceholder: "Ask about this",
    cantPick: "Can't pick from {app}",
    area: "Area {size}",
  },
  "zh-Hans": {
    placeholder: "让 Rome 帮你做点什么",
    placeholderIn: "在「{name}」中发消息",
    mainChat: "主对话",
    findTopic: "查找话题对话",
    noTopic: "没有匹配的话题对话",
    send: "发送",
    failed: "没能发送，请重试。",
    pickPlaceholder: "问问这个",
    cantPick: "不能从 {app} 选取",
    area: "区域 {size}",
  },
  "zh-Hant": {
    placeholder: "讓 Rome 幫你做點什麼",
    placeholderIn: "在「{name}」中傳送訊息",
    mainChat: "主對話",
    findTopic: "尋找話題對話",
    noTopic: "沒有符合的話題對話",
    send: "傳送",
    failed: "無法傳送，請再試一次。",
    pickPlaceholder: "問問這個",
    cantPick: "不能從 {app} 選取",
    area: "區域 {size}",
  },
  ja: {
    placeholder: "Rome に何でも頼めます",
    placeholderIn: "「{name}」にメッセージ",
    mainChat: "メインチャット",
    findTopic: "トピックチャットを検索",
    noTopic: "一致するトピックチャットはありません",
    send: "送信",
    failed: "送信できませんでした。もう一度お試しください。",
    pickPlaceholder: "これについて質問",
    cantPick: "{app} からは選べません",
    area: "範囲 {size}",
  },
};
