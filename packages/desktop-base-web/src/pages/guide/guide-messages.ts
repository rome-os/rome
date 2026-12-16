import type { DesktopLocale } from "@/lib/rome-api";

type Named = (name: string) => string;

const en = {
  language: "Language",
  steps: { signIn: "Sign in", rome: "Choose a Rome", mac: "This Mac" },
  yourRome: "your Rome",
  romeCloud: "Rome Cloud",
  welcome: { title: "Welcome to Rome", primary: "Sign in with Rome Cloud" },
  browser: {
    title: "Continue in your browser",
    body: "Finish signing in on the page that opened.",
    reopen: "Open again",
    cancel: "Cancel",
  },
  ended: { title: "Sign-in expired", primary: "Sign in again" },
  choose: { title: "Choose a Rome", stopped: "Stopped", loading: "Loading…" },
  noRome: { title: "No Rome yet", body: "Create one in Rome Cloud." },
  provisioning: { title: ((name) => `Setting up ${name}`) as Named, body: "Takes a few minutes." },
  starting: { title: ((name) => `Starting ${name}`) as Named, body: "Takes a minute or two." },
  stopped: { title: ((name) => `${name} is stopped`) as Named, body: "Start it in Rome Cloud." },
  connecting: { title: ((name) => `Connecting to ${name}`) as Named },
  unreachable: { title: ((name) => `Cannot reach ${name}`) as Named, body: "Check your network." },
  failed: { title: ((name) => `Cannot open ${name}`) as Named },
  openCloud: "Open Rome Cloud",
  chooseOther: "Choose another Rome",
  retry: "Try again",
  notYou: "Not your account?",
  signOut: "Sign out",
  legacy: ((dir) =>
    `Your earlier Rome on this Mac no longer opens here. Its data stays in ${dir}.`) as Named,
  mac: {
    title: "This Mac",
    body: "You can change these later in Settings.",
    use: {
      title: "Let Rome use this Mac",
      body: "Run programs, read and write files, use app windows.",
      connected: ((name) => `Connected · ${name}`) as Named,
      connecting: "Connecting…",
      offline: ((name) => `Offline · ${name}`) as Named,
    },
    perms: {
      computerUse: {
        title: "Use app windows",
        body: "Uses Accessibility and Screen & System Audio Recording.",
      },
      notifications: { title: "Notifications", body: "Task updates and mentions." },
      microphone: { title: "Microphone", body: "Voice input." },
      shareSelection: {
        title: "Send selected text",
        body: "Shortcut in any app. Uses Accessibility.",
      },
    },
    turnOn: "Turn On",
    waiting: "Waiting for System Settings",
    on: "On",
    denied: "Off in System Settings",
    openSettings: "Open System Settings",
    done: "Open Rome",
    loadFailed: "Could not read this Mac's permissions.",
    actionFailed: "Could not change the permission.",
    continueFailed: "Could not open Rome.",
  },
};

export type GuideMessages = typeof en;

const zhHans: GuideMessages = {
  language: "语言",
  steps: { signIn: "登录", rome: "选择 Rome", mac: "这台 Mac" },
  yourRome: "你的 Rome",
  romeCloud: "Rome Cloud",
  welcome: { title: "欢迎使用 Rome", primary: "用 Rome Cloud 登录" },
  browser: {
    title: "在浏览器中继续",
    body: "在打开的页面上完成登录。",
    reopen: "重新打开",
    cancel: "取消",
  },
  ended: { title: "登录已过期", primary: "重新登录" },
  choose: { title: "选择 Rome", stopped: "已停止", loading: "正在载入…" },
  noRome: { title: "还没有 Rome", body: "请在 Rome Cloud 创建。" },
  provisioning: { title: (name) => `正在创建 ${name}`, body: "需要几分钟。" },
  starting: { title: (name) => `正在启动 ${name}`, body: "大约需要一两分钟。" },
  stopped: { title: (name) => `${name} 已停止`, body: "请在 Rome Cloud 启动。" },
  connecting: { title: (name) => `正在连接 ${name}` },
  unreachable: { title: (name) => `连不上 ${name}`, body: "请检查网络。" },
  failed: { title: (name) => `无法打开 ${name}` },
  openCloud: "打开 Rome Cloud",
  chooseOther: "选择其他 Rome",
  retry: "重试",
  notYou: "不是你的账号？",
  signOut: "退出登录",
  legacy: (dir) => `这台 Mac 上之前的 Rome 不会再在这里打开，它的数据仍在 ${dir}。`,
  mac: {
    title: "这台 Mac",
    body: "之后可在设置中更改。",
    use: {
      title: "让 Rome 使用这台 Mac",
      body: "运行程序、读写文件、操作 app 窗口。",
      connected: (name) => `已接入 · ${name}`,
      connecting: "正在接入…",
      offline: (name) => `离线 · ${name}`,
    },
    perms: {
      computerUse: { title: "操作 app 窗口", body: "使用辅助功能、录屏与系统录音。" },
      notifications: { title: "通知", body: "任务进展和提及。" },
      microphone: { title: "麦克风", body: "语音输入。" },
      shareSelection: {
        title: "划词发送给 Rome",
        body: "在任意 app 中用快捷键发送。使用辅助功能。",
      },
    },
    turnOn: "开启",
    waiting: "等待系统设置",
    on: "已开启",
    denied: "已在系统设置中关闭",
    openSettings: "打开系统设置",
    done: "进入 Rome",
    loadFailed: "无法读取这台 Mac 的权限。",
    actionFailed: "无法更改权限。",
    continueFailed: "无法打开 Rome。",
  },
};

const zhHant: GuideMessages = {
  language: "語言",
  steps: { signIn: "登入", rome: "選擇 Rome", mac: "這台 Mac" },
  yourRome: "你的 Rome",
  romeCloud: "Rome Cloud",
  welcome: { title: "歡迎使用 Rome", primary: "使用 Rome Cloud 登入" },
  browser: {
    title: "在瀏覽器中繼續",
    body: "在開啟的頁面上完成登入。",
    reopen: "重新開啟",
    cancel: "取消",
  },
  ended: { title: "登入已過期", primary: "重新登入" },
  choose: { title: "選擇 Rome", stopped: "已停止", loading: "載入中…" },
  noRome: { title: "還沒有 Rome", body: "請在 Rome Cloud 建立。" },
  provisioning: { title: (name) => `正在建立 ${name}`, body: "需要幾分鐘。" },
  starting: { title: (name) => `正在啟動 ${name}`, body: "大約需要一兩分鐘。" },
  stopped: { title: (name) => `${name} 已停止`, body: "請在 Rome Cloud 啟動。" },
  connecting: { title: (name) => `正在連線到 ${name}` },
  unreachable: { title: (name) => `無法連線到 ${name}`, body: "請檢查網路。" },
  failed: { title: (name) => `無法開啟 ${name}` },
  openCloud: "開啟 Rome Cloud",
  chooseOther: "選擇其他 Rome",
  retry: "重試",
  notYou: "不是你的帳號？",
  signOut: "登出",
  legacy: (dir) => `這台 Mac 上先前的 Rome 不會再在這裡開啟，它的資料仍在 ${dir}。`,
  mac: {
    title: "這台 Mac",
    body: "之後可在設定中更改。",
    use: {
      title: "讓 Rome 使用這台 Mac",
      body: "執行程式、讀寫檔案、操作 App 視窗。",
      connected: (name) => `已連線 · ${name}`,
      connecting: "正在連線…",
      offline: (name) => `離線 · ${name}`,
    },
    perms: {
      computerUse: { title: "操作 App 視窗", body: "使用「輔助使用」和「螢幕與系統錄音」。" },
      notifications: { title: "通知", body: "任務進度和提及。" },
      microphone: { title: "麥克風", body: "語音輸入。" },
      shareSelection: {
        title: "將選取的文字傳送給 Rome",
        body: "在任何 App 中用快速鍵傳送。使用「輔助使用」。",
      },
    },
    turnOn: "開啟",
    waiting: "正在等待系統設定",
    on: "已開啟",
    denied: "已在系統設定中關閉",
    openSettings: "打開系統設定",
    done: "進入 Rome",
    loadFailed: "無法讀取這台 Mac 的權限。",
    actionFailed: "無法更改權限。",
    continueFailed: "無法開啟 Rome。",
  },
};

const ja: GuideMessages = {
  language: "言語",
  steps: { signIn: "サインイン", rome: "Rome を選択", mac: "この Mac" },
  yourRome: "Rome",
  romeCloud: "Rome Cloud",
  welcome: { title: "Rome へようこそ", primary: "Rome Cloud でサインイン" },
  browser: {
    title: "ブラウザで続行",
    body: "開いたページでサインインを完了してください。",
    reopen: "もう一度開く",
    cancel: "キャンセル",
  },
  ended: { title: "サインインの有効期限が切れました", primary: "もう一度サインイン" },
  choose: { title: "Rome を選択", stopped: "停止中", loading: "読み込み中…" },
  noRome: { title: "Rome がまだありません", body: "Rome Cloud で作成してください。" },
  provisioning: { title: (name) => `${name} を準備中`, body: "数分かかります。" },
  starting: { title: (name) => `${name} を起動中`, body: "1〜2 分ほどかかります。" },
  stopped: { title: (name) => `${name} は停止中です`, body: "Rome Cloud で起動してください。" },
  connecting: { title: (name) => `${name} に接続中` },
  unreachable: {
    title: (name) => `${name} に接続できません`,
    body: "ネットワークを確認してください。",
  },
  failed: { title: (name) => `${name} を開けません` },
  openCloud: "Rome Cloud を開く",
  chooseOther: "ほかの Rome を選択",
  retry: "再試行",
  notYou: "別のアカウントですか？",
  signOut: "サインアウト",
  legacy: (dir) =>
    `この Mac の以前の Rome はここでは開かなくなりました。データは ${dir} に残っています。`,
  mac: {
    title: "この Mac",
    body: "あとで設定から変更できます。",
    use: {
      title: "Rome にこの Mac の使用を許可",
      body: "プログラムの実行、ファイルの読み書き、アプリのウインドウ操作。",
      connected: (name) => `接続済み · ${name}`,
      connecting: "接続中…",
      offline: (name) => `オフライン · ${name}`,
    },
    perms: {
      computerUse: {
        title: "アプリのウインドウを操作",
        body: "「アクセシビリティ」と「画面収録とシステムオーディオ録音」を使います。",
      },
      notifications: { title: "通知", body: "タスクの進捗とメンション。" },
      microphone: { title: "マイク", body: "音声入力。" },
      shareSelection: {
        title: "選択したテキストを Rome に送る",
        body: "どのアプリでもショートカットで送信。「アクセシビリティ」を使います。",
      },
    },
    turnOn: "オンにする",
    waiting: "システム設定を待っています",
    on: "オン",
    denied: "システム設定でオフ",
    openSettings: "システム設定を開く",
    done: "Rome を開く",
    loadFailed: "この Mac の権限を読み取れませんでした。",
    actionFailed: "権限を変更できませんでした。",
    continueFailed: "Rome を開けませんでした。",
  },
};

export const guideMessages: Record<DesktopLocale, GuideMessages> = {
  en,
  "zh-Hans": zhHans,
  "zh-Hant": zhHant,
  ja,
};

/**
 * This computer's step on Windows: a PC, and no app windows to use, since
 * Computer Use reaches those only on a Mac.
 */
const pcWords: Record<DesktopLocale, { name: string; title: string; body: string }> = {
  en: {
    name: "This PC",
    title: "Let Rome use this PC",
    body: "Run programs, read and write files.",
  },
  "zh-Hans": { name: "这台电脑", title: "让 Rome 使用这台电脑", body: "运行程序、读写文件。" },
  "zh-Hant": { name: "這台電腦", title: "讓 Rome 使用這台電腦", body: "執行程式、讀寫檔案。" },
  ja: {
    name: "この PC",
    title: "Rome にこの PC の使用を許可",
    body: "プログラムの実行、ファイルの読み書き。",
  },
};

/** Whether the guide runs in the Windows app, which names this computer a PC. */
function onWindows(platform = globalThis.navigator?.platform ?? ""): boolean {
  return /^win/i.test(platform);
}

/** The guide's words for `locale`, with this computer named as the platform names it. */
export function guideMessagesFor(locale: DesktopLocale, windows = onWindows()): GuideMessages {
  const t = guideMessages[locale];
  if (!windows) return t;
  const pc = pcWords[locale];
  return {
    ...t,
    steps: { ...t.steps, mac: pc.name },
    mac: { ...t.mac, title: pc.name, use: { ...t.mac.use, title: pc.title, body: pc.body } },
  };
}

export const localeNames: Record<DesktopLocale, string> = {
  en: "English",
  "zh-Hans": "简体中文",
  "zh-Hant": "繁體中文",
  ja: "日本語",
};
