import type { DesktopLocale, MacPermissionId } from "@/lib/rome-api";

type MacSetupMessages = {
  settings: string;
  step: string;
  title: string;
  description: string;
  more: string;
  moreDescription: string;
  permissions: Record<MacPermissionId, { title: string; description: string }>;
  notificationsUnknown: string;
  enable: string;
  on: string;
  waiting: string;
  denied: string;
  openSettings: string;
  skip: string;
  openRome: string;
  loadFailed: string;
  actionFailed: string;
  continueFailed: string;
};

export const macSetupMessages: Record<DesktopLocale, MacSetupMessages> = {
  en: {
    settings: "Settings",
    step: "Step 2 of 2",
    title: "Set up this Mac",
    description: "You can change these later in Rome's Settings → This Mac.",
    more: "More features",
    moreDescription: "Enable these now or when you first use them.",
    permissions: {
      notifications: {
        title: "Notifications",
        description: "Get alerts when a task finishes or someone mentions you.",
      },
      microphone: { title: "Microphone", description: "Use your voice to talk to Rome." },
      shareSelection: {
        title: "Send selected text to Rome",
        description:
          "Requires Accessibility access for Rome. Rome can ask when you first use the shortcut.",
      },
      computerUse: {
        title: "Let Rome control this Mac",
        description:
          "Requires Accessibility and Screen Recording for Rome Computer Use. Stop a task in its chat, or turn Computer use off in Rome's settings.",
      },
    },
    notificationsUnknown: "Check notification access in System Settings.",
    enable: "Enable now",
    on: "On",
    waiting: "Waiting for System Settings",
    denied: "Turned off in System Settings",
    openSettings: "Open System Settings",
    skip: "Skip",
    openRome: "Open Rome",
    loadFailed: "Could not read Mac permissions",
    actionFailed: "Could not change the permission",
    continueFailed: "Could not open Rome",
  },
  "zh-Hans": {
    settings: "设置",
    step: "第 2 步，共 2 步",
    title: "设置这台 Mac",
    description: "之后可以在 Rome 的「设置 → 这台 Mac」中更改这些权限。",
    more: "更多功能",
    moreDescription: "现在开启或用到时再开。",
    permissions: {
      notifications: { title: "通知", description: "任务完成或有人提到你时显示提醒。" },
      microphone: { title: "麦克风", description: "用语音和 Rome 对话。" },
      shareSelection: {
        title: "划词发送给 Rome",
        description: "需要 Rome 的「辅助功能」权限。不开启的话，第一次按快捷键时再请求。",
      },
      computerUse: {
        title: "让 Rome 操作这台 Mac",
        description:
          "需要 Rome Computer Use 的「辅助功能」和「录屏」权限。在对话中停止任务即可，也可以在 Rome 设置中关闭「电脑操作」。",
      },
    },
    notificationsUnknown: "可在「系统设置」中查看通知权限。",
    enable: "现在开启",
    on: "已开启",
    waiting: "等待在系统设置中授权",
    denied: "已在系统设置中关闭",
    openSettings: "打开系统设置",
    skip: "跳过",
    openRome: "进入 Rome",
    loadFailed: "无法读取 Mac 权限",
    actionFailed: "无法更改权限",
    continueFailed: "无法打开 Rome",
  },
  "zh-Hant": {
    settings: "設定",
    step: "第 2 步，共 2 步",
    title: "設定這部 Mac",
    description: "之後可以在 Rome 內的設定中更改這些權限。",
    more: "更多功能",
    moreDescription: "現在開啟，或在首次使用時開啟。",
    permissions: {
      notifications: { title: "通知", description: "工作完成或有人提到你時顯示通知。" },
      microphone: { title: "麥克風", description: "用語音與 Rome 對話。" },
      shareSelection: {
        title: "將所選文字傳送給 Rome",
        description: "Rome 需要「輔助使用」權限。首次使用快速鍵時，Rome 可以再要求授權。",
      },
      computerUse: {
        title: "讓 Rome 操作這部 Mac",
        description:
          "Rome Computer Use 需要「輔助使用」和「螢幕錄製」權限。在對話中停止任務即可，也可以在 Rome 設定中關閉「電腦操作」。",
      },
    },
    notificationsUnknown: "可在「系統設定」中查看通知權限。",
    enable: "現在開啟",
    on: "已開啟",
    waiting: "等待在系統設定中授權",
    denied: "已在系統設定中關閉",
    openSettings: "打開系統設定",
    skip: "略過",
    openRome: "開啟 Rome",
    loadFailed: "無法讀取 Mac 權限",
    actionFailed: "無法更改權限",
    continueFailed: "無法開啟 Rome",
  },
  ja: {
    settings: "設定",
    step: "ステップ 2 / 2",
    title: "このMacを設定",
    description: "これらの権限は後から Rome 内の設定（Settings → This Mac）で変更できます。",
    more: "その他の機能",
    moreDescription: "今すぐ、または初めて使うときに有効にできます。",
    permissions: {
      notifications: { title: "通知", description: "タスクの完了やメンションを通知します。" },
      microphone: { title: "マイク", description: "音声でRomeと話せます。" },
      shareSelection: {
        title: "選択したテキストをRomeに送る",
        description:
          "Romeに「アクセシビリティ」の許可が必要です。初めてショートカットを使うときにも許可を求められます。",
      },
      computerUse: {
        title: "RomeにこのMacの操作を許可",
        description:
          "Rome Computer Useに「アクセシビリティ」と「画面収録」の許可が必要です。チャットでタスクを停止するか、Rome の設定でコンピュータ操作をオフにできます。",
      },
    },
    notificationsUnknown: "通知の許可は「システム設定」で確認できます。",
    enable: "今すぐ有効にする",
    on: "オン",
    waiting: "システム設定での許可を待機中",
    denied: "システム設定でオフになっています",
    openSettings: "システム設定を開く",
    skip: "スキップ",
    openRome: "Romeを開く",
    loadFailed: "Macの権限を読み込めませんでした",
    actionFailed: "権限を変更できませんでした",
    continueFailed: "Romeを開けませんでした",
  },
};
