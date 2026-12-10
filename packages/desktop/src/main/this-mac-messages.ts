import type { DesktopLocale } from "./locale";

/**
 * The words for this Mac as a device. "Let Rome use this Mac" is the device
 * switch everywhere the app shows it: the sign-in guide, the tray and this
 * confirmation.
 */
const en = {
  enablePrompt: {
    message: "Let Rome use this Mac?",
    detail: "Rome will be able to run programs, read and write files, and use app windows.",
    cancel: "Cancel",
    confirm: "Turn On",
  },
};

export const thisMacMessages: Record<DesktopLocale, typeof en> = {
  en,
  "zh-Hans": {
    enablePrompt: {
      message: "让 Rome 使用这台 Mac？",
      detail: "Rome 将可以运行程序、读写文件、操作 app 窗口。",
      cancel: "取消",
      confirm: "开启",
    },
  },
  "zh-Hant": {
    enablePrompt: {
      message: "讓 Rome 使用這台 Mac？",
      detail: "Rome 將可以執行程式、讀寫檔案、操作 App 視窗。",
      cancel: "取消",
      confirm: "開啟",
    },
  },
  ja: {
    enablePrompt: {
      message: "Rome にこの Mac の使用を許可しますか？",
      detail:
        "Rome がプログラムの実行、ファイルの読み書き、アプリのウインドウ操作を行えるようになります。",
      cancel: "キャンセル",
      confirm: "オンにする",
    },
  },
};
