import type { DesktopLocale } from "./locale";

/**
 * The words for this computer as a device. "Let Rome use this Mac" (or "this
 * PC" on Windows) is the device switch everywhere the app shows it: the sign-in
 * guide, the tray and this confirmation. Windows leaves out app windows, which
 * Computer Use reaches only on a Mac.
 */
const en = {
  mac: {
    message: "Let Rome use this Mac?",
    detail: "Rome will be able to run programs, read and write files, and use app windows.",
  },
  pc: {
    message: "Let Rome use this PC?",
    detail: "Rome will be able to run programs and read and write files.",
  },
  cancel: "Cancel",
  confirm: "Turn On",
};

const enablePrompts: Record<DesktopLocale, typeof en> = {
  en,
  "zh-Hans": {
    mac: {
      message: "让 Rome 使用这台 Mac？",
      detail: "Rome 将可以运行程序、读写文件、操作 app 窗口。",
    },
    pc: {
      message: "让 Rome 使用这台电脑？",
      detail: "Rome 将可以运行程序、读写文件。",
    },
    cancel: "取消",
    confirm: "开启",
  },
  "zh-Hant": {
    mac: {
      message: "讓 Rome 使用這台 Mac？",
      detail: "Rome 將可以執行程式、讀寫檔案、操作 App 視窗。",
    },
    pc: {
      message: "讓 Rome 使用這台電腦？",
      detail: "Rome 將可以執行程式、讀寫檔案。",
    },
    cancel: "取消",
    confirm: "開啟",
  },
  ja: {
    mac: {
      message: "Rome にこの Mac の使用を許可しますか？",
      detail:
        "Rome がプログラムの実行、ファイルの読み書き、アプリのウインドウ操作を行えるようになります。",
    },
    pc: {
      message: "Rome にこの PC の使用を許可しますか？",
      detail: "Rome がプログラムの実行とファイルの読み書きを行えるようになります。",
    },
    cancel: "キャンセル",
    confirm: "オンにする",
  },
};

/** The confirmation a page's request to turn this computer on shows. */
export function enablePromptWords(locale: DesktopLocale, platform: NodeJS.Platform) {
  const words = enablePrompts[locale];
  return {
    ...(platform === "darwin" ? words.mac : words.pc),
    cancel: words.cancel,
    confirm: words.confirm,
  };
}
