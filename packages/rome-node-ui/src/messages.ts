import type { NodeActionResult, NodeConnectionStatus, NodeConsoleDaemonState } from "./protocol.js";
import type { NodeDeviceStatus } from "./types.js";

type Plural = { one: string; other: string };

/** Every string the device pages show. `{name}` placeholders are filled by `format`. */
export interface NodeUiMessages {
  link: Record<"connecting" | NodeConsoleDaemonState, string>;
  /** The Gateway connections that need attention. A healthy one shows no text. */
  gateway: Record<Extract<NodeConnectionStatus, "retrying" | "revoked" | "superseded">, string>;
  title: string;
  /** Whose devices the page lists, and which Romes share them. */
  description: string;
  /** Names the placeholder cards while the device list loads. */
  loading: string;
  status: Record<NodeDeviceStatus, string>;
  statsUnavailable: string;
  card: {
    /** The name of a device's curve. */
    chart: Plural;
    /** Shown when a device reports that its audit log cannot be written. */
    auditUnavailable: string;
    needsUpdate: string;
    /** When a device that is not connected last reached Rome Cloud. `{when}` is "3 days ago". */
    lastActive: string;
  };
  chart: {
    label: string;
    dayAgo: string;
    halfDayAgo: string;
    now: string;
    readout: string;
    failed: string;
    noResult: string;
    running: string;
  };
  back: string;
  thisDevice: {
    label: string;
    connecting: string;
    disabled: string;
  };
  manage: {
    /** Opens this computer's local audit log, inside the Mac app only. */
    auditLog: string;
    menu: string;
    rename: string;
    renameTitle: string;
    nameLabel: string;
    nameHint: string;
    save: string;
    cancel: string;
    connect: string;
    disconnect: string;
    disconnectTitle: string;
    disconnectSelf: string;
    remove: string;
    removeTitle: string;
    /** The remove dialog's first line, then one point per consequence. */
    removeLead: string;
    removeActive: string[];
    removeOnCloud: string;
    errors: Record<"device_not_found" | "invalid_device_name" | "unavailable", string>;
  };
  detail: {
    commandsInDay: Plural;
    average: string;
    peakAt: string;
    failedShare: string;
    resultFilter: string;
    search: string;
    searchPlaceholder: string;
    searchHint: string;
    count: Plural;
    window: string;
    clearWindow: string;
    columns: Record<"time" | "command" | "duration" | "result", string>;
    today: string;
    yesterday: string;
    loading: string;
    empty: string;
    loadMore: string;
    select: string;
    close: string;
  };
  result: Record<NodeActionResult | "all", string>;
  exitCode: string;
  command: {
    copy: string;
    copied: string;
    started: string;
    duration: string;
    exit: string;
    signal: string;
    error: string;
    output: string;
    errors: string;
    shell: string;
    cwd: string;
    action: string;
    transfer: string;
    truncated: string;
  };
}

const en: NodeUiMessages = {
  link: {
    connecting: "Connecting to the device service…",
    not_running: "The device service is not running, so no activity is recorded.",
    not_configured: "Device access is not configured, so no activity is recorded.",
    incompatible: "The device service runs an older version. Restart it to show activity.",
    disconnected: "The device service stopped. Reconnecting…",
  },
  gateway: {
    retrying: "Reconnecting to Gateway",
    revoked: "Removed from your account",
    superseded: "Gateway connection replaced",
  },
  title: "Devices",
  description: "Devices linked to your Rome Cloud account, shared by all your Romes.",
  loading: "Loading devices…",
  status: {
    connected: "Connected",
    not_connected: "Not connected",
    unknown: "Unknown",
  },
  statsUnavailable: "Restart the device service to show command counts.",
  card: {
    chart: { one: "{count} command in 24 h", other: "{count} commands in 24 h" },
    auditUnavailable:
      "This computer's audit log is unavailable, so it refuses remote actions. Check it on that computer.",
    needsUpdate: "Rome on this computer is too old for some features. Update it on that computer.",
    lastActive: "Last active {when}",
  },
  chart: {
    label: "Commands per 10 minutes over the last 24 hours",
    dayAgo: "−24 h",
    halfDayAgo: "−12 h",
    now: "now",
    readout: "{from}–{to} · {count}",
    failed: "{count} failed",
    noResult: "{count} no result",
    running: "{count} running",
  },
  back: "Devices",
  thisDevice: {
    label: "This device",
    connecting: "Connecting",
    disabled: "Turned off",
  },
  manage: {
    auditLog: "Computer Use Log",
    menu: "Device actions",
    rename: "Rename",
    renameTitle: "Rename device",
    nameLabel: "Name",
    nameHint: "Up to 80 characters. Only the name changes; the device keeps its ID.",
    save: "Save",
    cancel: "Cancel",
    connect: "Connect",
    disconnect: "Disconnect",
    disconnectTitle: "Disconnect {name}?",
    disconnectSelf: "This is this computer, so you can connect it again here at any time.",
    remove: "Remove",
    removeTitle: "Remove {name}?",
    removeLead: "This can't be undone.",
    removeActive: [
      "None of your Romes can use {name} anymore.",
      "To add it back, reconnect it. It returns as a new device.",
    ],
    removeOnCloud: "Remove on Rome Cloud",
    errors: {
      device_not_found: "Rome Cloud has no such device in your account.",
      invalid_device_name: "Use 1 to 80 characters without control characters.",
      unavailable: "Rome Cloud could not be reached. Try again.",
    },
  },
  detail: {
    commandsInDay: {
      one: "command in the last 24 h",
      other: "commands in the last 24 h",
    },
    average: "avg {rate}/min",
    peakAt: "peak {count} at {time}",
    failedShare: "{rate} failed",
    resultFilter: "Result",
    search: "Search commands",
    searchPlaceholder: "Search commands and folders",
    searchHint: "Type at least three characters to search.",
    count: { one: "{count} command", other: "{count} commands" },
    window: "{from}–{to}",
    clearWindow: "Show the whole 24 h",
    columns: { time: "Time", command: "Command", duration: "Duration", result: "Result" },
    today: "Today",
    yesterday: "Yesterday",
    loading: "Loading commands…",
    empty: "No commands match.",
    loadMore: "Load older",
    select: "Select a command to see its details.",
    close: "Close",
  },
  result: {
    all: "All",
    running: "Running",
    succeeded: "Succeeded",
    failed: "Failed",
    no_result: "No result",
  },
  exitCode: "exit {code}",
  command: {
    copy: "Copy command",
    copied: "Copied",
    started: "Started",
    duration: "Duration",
    exit: "Exit code",
    signal: "Signal",
    error: "Error",
    output: "Output",
    errors: "Error output",
    shell: "Shell",
    cwd: "Directory",
    action: "Action",
    transfer: "Copy",
    truncated: "Long text is shortened here. The full text stays in the activity log.",
  },
};

const zhCN: NodeUiMessages = {
  link: {
    connecting: "正在连接设备服务…",
    not_running: "设备服务未运行，因此没有记录活动。",
    not_configured: "尚未配置设备访问，因此没有记录活动。",
    incompatible: "设备服务版本较旧。重启后即可显示活动。",
    disconnected: "设备服务已停止。正在重新连接…",
  },
  gateway: {
    retrying: "正在重连 Gateway",
    revoked: "已从账号移除",
    superseded: "Gateway 连接已被替换",
  },
  title: "设备",
  description: "已关联到你 Rome Cloud 账号的设备，你的所有 Rome 共用。",
  loading: "正在加载设备…",
  status: {
    connected: "已连接",
    not_connected: "未连接",
    unknown: "未知",
  },
  statsUnavailable: "重启设备服务后即可显示命令统计。",
  card: {
    chart: { one: "24 小时 {count} 条命令", other: "24 小时 {count} 条命令" },
    auditUnavailable: "这台电脑的审计日志不可用，远程操作会被拒绝。请在那台电脑上查看。",
    needsUpdate: "这台电脑上的 Rome 版本太旧，有些功能用不了。请在那台电脑上更新。",
    lastActive: "上次活跃于{when}",
  },
  chart: {
    label: "最近 24 小时每 10 分钟的命令数",
    dayAgo: "−24 小时",
    halfDayAgo: "−12 小时",
    now: "现在",
    readout: "{from}–{to} · {count}",
    failed: "{count} 失败",
    noResult: "{count} 无结果",
    running: "{count} 运行中",
  },
  back: "设备",
  thisDevice: {
    label: "本机",
    connecting: "连接中",
    disabled: "已关闭",
  },
  manage: {
    auditLog: "Computer Use 日志",
    menu: "设备操作",
    rename: "重命名",
    renameTitle: "重命名设备",
    nameLabel: "名称",
    nameHint: "最多 80 个字符。只改名称，设备 ID 不变。",
    save: "保存",
    cancel: "取消",
    connect: "连接",
    disconnect: "断开",
    disconnectTitle: "断开 {name}？",
    disconnectSelf: "这是本机，断开后可以随时在这里重新连接。",
    remove: "移除",
    removeTitle: "移除 {name}？",
    removeLead: "此操作无法撤销。",
    removeActive: [
      "你的所有 Rome 都不能再用 {name}。",
      "要加回来，需要重新连接，它会作为一台新设备出现。",
    ],
    removeOnCloud: "在 Rome Cloud 上移除",
    errors: {
      device_not_found: "你的账号中没有这台设备。",
      invalid_device_name: "请使用 1 到 80 个字符，不含控制字符。",
      unavailable: "无法连接 Rome Cloud，请重试。",
    },
  },
  detail: {
    commandsInDay: { one: "条命令（最近 24 小时）", other: "条命令（最近 24 小时）" },
    average: "平均 {rate}/分钟",
    peakAt: "峰值 {count}，{time}",
    failedShare: "{rate} 失败",
    resultFilter: "结果",
    search: "搜索命令",
    searchPlaceholder: "搜索命令和目录",
    searchHint: "至少输入三个字符才能搜索。",
    count: { one: "{count} 条命令", other: "{count} 条命令" },
    window: "{from}–{to}",
    clearWindow: "显示全部 24 小时",
    columns: { time: "时间", command: "命令", duration: "耗时", result: "结果" },
    today: "今天",
    yesterday: "昨天",
    loading: "正在加载命令…",
    empty: "没有匹配的命令。",
    loadMore: "加载更早的记录",
    select: "选择一条命令查看详情。",
    close: "关闭",
  },
  result: {
    all: "全部",
    running: "运行中",
    succeeded: "成功",
    failed: "失败",
    no_result: "无结果",
  },
  exitCode: "退出码 {code}",
  command: {
    copy: "复制命令",
    copied: "已复制",
    started: "开始时间",
    duration: "耗时",
    exit: "退出码",
    signal: "信号",
    error: "错误",
    output: "输出",
    errors: "错误输出",
    shell: "Shell",
    cwd: "目录",
    action: "操作",
    transfer: "复制文件",
    truncated: "较长的文本在此处被截短。完整文本保存在活动日志中。",
  },
};

const zhHant: NodeUiMessages = {
  link: {
    connecting: "正在連線至裝置服務…",
    not_running: "裝置服務未執行，因此沒有記錄活動。",
    not_configured: "尚未設定裝置存取，因此沒有記錄活動。",
    incompatible: "裝置服務的版本較舊。重新啟動後即可顯示活動。",
    disconnected: "裝置服務已停止。正在重新連線…",
  },
  gateway: {
    retrying: "正在重新連線至 Gateway",
    revoked: "已從帳號移除",
    superseded: "Gateway 連線已被取代",
  },
  title: "裝置",
  description: "已連結到你 Rome Cloud 帳號的裝置，由你的所有 Rome 共用。",
  loading: "正在載入裝置…",
  status: { connected: "已連線", not_connected: "未連線", unknown: "未知" },
  statsUnavailable: "重新啟動裝置服務後即可顯示指令統計。",
  card: {
    chart: { one: "24 小時 {count} 條指令", other: "24 小時 {count} 條指令" },
    auditUnavailable: "這台電腦的稽核記錄無法使用，因此會拒絕遠端操作。請在該電腦上查看。",
    needsUpdate: "這台電腦上的 Rome 版本太舊，有些功能無法使用。請在該電腦上更新。",
    lastActive: "上次活躍於{when}",
  },
  chart: {
    label: "最近 24 小時每 10 分鐘的指令數",
    dayAgo: "−24 小時",
    halfDayAgo: "−12 小時",
    now: "現在",
    readout: "{from}–{to} · {count}",
    failed: "{count} 失敗",
    noResult: "{count} 無結果",
    running: "{count} 執行中",
  },
  back: "裝置",
  thisDevice: { label: "本機", connecting: "連線中", disabled: "已關閉" },
  manage: {
    auditLog: "Computer Use 記錄",
    menu: "裝置操作",
    rename: "重新命名",
    renameTitle: "重新命名裝置",
    nameLabel: "名稱",
    nameHint: "最多 80 個字元。裝置 ID 維持不變。",
    save: "儲存",
    cancel: "取消",
    connect: "連線",
    disconnect: "中斷連線",
    disconnectTitle: "要中斷與 {name} 的連線嗎？",
    disconnectSelf: "這是本機。你可以隨時在這裡重新連線。",
    remove: "移除",
    removeTitle: "要移除 {name} 嗎？",
    removeLead: "這項操作無法復原。",
    removeActive: [
      "你的所有 Rome 都無法再使用 {name}。",
      "重新連線即可將它加回。它會以新裝置的身分出現。",
    ],
    removeOnCloud: "在 Rome Cloud 上移除",
    errors: {
      device_not_found: "你的帳號沒有這台裝置。",
      invalid_device_name: "請輸入 1 到 80 個字元，且勿包含控制字元。",
      unavailable: "無法連線至 Rome Cloud，請再試一次。",
    },
  },
  detail: {
    commandsInDay: { one: "條指令（最近 24 小時）", other: "條指令（最近 24 小時）" },
    average: "平均每分鐘 {rate} 條",
    peakAt: "峰值 {count}，{time}",
    failedShare: "{rate} 失敗",
    resultFilter: "結果",
    search: "搜尋指令",
    searchPlaceholder: "搜尋指令和資料夾",
    searchHint: "請至少輸入三個字元以搜尋。",
    count: { one: "{count} 條指令", other: "{count} 條指令" },
    window: "{from}–{to}",
    clearWindow: "顯示完整 24 小時",
    columns: { time: "時間", command: "指令", duration: "耗時", result: "結果" },
    today: "今天",
    yesterday: "昨天",
    loading: "正在載入指令…",
    empty: "沒有符合的指令。",
    loadMore: "載入較早的記錄",
    select: "選取指令以查看詳細資料。",
    close: "關閉",
  },
  result: {
    all: "全部",
    running: "執行中",
    succeeded: "成功",
    failed: "失敗",
    no_result: "無結果",
  },
  exitCode: "結束代碼 {code}",
  command: {
    copy: "複製指令",
    copied: "已複製",
    started: "開始時間",
    duration: "耗時",
    exit: "結束代碼",
    signal: "訊號",
    error: "錯誤",
    output: "輸出",
    errors: "錯誤輸出",
    shell: "Shell",
    cwd: "資料夾",
    action: "操作",
    transfer: "複製檔案",
    truncated: "較長的文字會縮短顯示。全文仍保留在活動記錄中。",
  },
};

const ja: NodeUiMessages = {
  link: {
    connecting: "デバイスサービスに接続中…",
    not_running: "デバイスサービスが停止しているため、アクティビティは記録されません。",
    not_configured: "デバイスへのアクセスが未設定のため、アクティビティは記録されません。",
    incompatible:
      "デバイスサービスのバージョンが古くなっています。再起動するとアクティビティが表示されます。",
    disconnected: "デバイスサービスが停止しました。再接続中…",
  },
  gateway: {
    retrying: "Gateway に再接続中",
    revoked: "アカウントから削除済み",
    superseded: "Gateway 接続が置き換えられました",
  },
  title: "デバイス",
  description: "Rome Cloud アカウントにリンクされたデバイスです。すべての Rome で共有されます。",
  loading: "デバイスを読み込み中…",
  status: { connected: "接続済み", not_connected: "未接続", unknown: "不明" },
  statsUnavailable: "デバイスサービスを再起動するとコマンド数が表示されます。",
  card: {
    chart: { one: "24 時間で {count} 件のコマンド", other: "24 時間で {count} 件のコマンド" },
    auditUnavailable:
      "このコンピュータは監査ログを使用できないため、リモート操作を拒否します。該当するコンピュータでログを確認してください。",
    needsUpdate:
      "このコンピュータの Rome は古いため、一部の機能を使えません。該当するコンピュータで更新してください。",
    lastActive: "最終アクティブ: {when}",
  },
  chart: {
    label: "過去 24 時間の 10 分ごとのコマンド数",
    dayAgo: "−24 時間",
    halfDayAgo: "−12 時間",
    now: "現在",
    readout: "{from}–{to} · {count}",
    failed: "{count} 件失敗",
    noResult: "{count} 件結果なし",
    running: "{count} 件実行中",
  },
  back: "デバイス",
  thisDevice: { label: "このデバイス", connecting: "接続中", disabled: "オフ" },
  manage: {
    auditLog: "Computer Use ログ",
    menu: "デバイスの操作",
    rename: "名前を変更",
    renameTitle: "デバイスの名前を変更",
    nameLabel: "名前",
    nameHint: "80 文字以内。デバイス ID はそのままです。",
    save: "保存",
    cancel: "キャンセル",
    connect: "接続",
    disconnect: "接続を解除",
    disconnectTitle: "{name} の接続を解除しますか？",
    disconnectSelf: "このコンピュータは、いつでもここから再接続できます。",
    remove: "削除",
    removeTitle: "{name} を削除しますか？",
    removeLead: "この操作は取り消せません。",
    removeActive: [
      "すべての Rome で {name} を使用できなくなります。",
      "再接続すると、新しいデバイスとして追加されます。",
    ],
    removeOnCloud: "Rome Cloud で削除",
    errors: {
      device_not_found: "このデバイスはあなたのアカウントにありません。",
      invalid_device_name: "制御文字を含まない 1〜80 文字で入力してください。",
      unavailable: "Rome Cloud に接続できませんでした。もう一度お試しください。",
    },
  },
  detail: {
    commandsInDay: { one: "件のコマンド（過去 24 時間）", other: "件のコマンド（過去 24 時間）" },
    average: "平均 {rate} 件/分",
    peakAt: "最多 {count} 件（{time}）",
    failedShare: "{rate} が失敗",
    resultFilter: "結果",
    search: "コマンドを検索",
    searchPlaceholder: "コマンドとフォルダを検索",
    searchHint: "検索するには 3 文字以上入力してください。",
    count: { one: "{count} 件のコマンド", other: "{count} 件のコマンド" },
    window: "{from}–{to}",
    clearWindow: "24 時間すべてを表示",
    columns: { time: "時刻", command: "コマンド", duration: "所要時間", result: "結果" },
    today: "今日",
    yesterday: "昨日",
    loading: "コマンドを読み込み中…",
    empty: "一致するコマンドはありません。",
    loadMore: "以前の記録を読み込む",
    select: "コマンドを選択すると詳細が表示されます。",
    close: "閉じる",
  },
  result: {
    all: "すべて",
    running: "実行中",
    succeeded: "成功",
    failed: "失敗",
    no_result: "結果なし",
  },
  exitCode: "終了コード {code}",
  command: {
    copy: "コマンドをコピー",
    copied: "コピーしました",
    started: "開始時刻",
    duration: "所要時間",
    exit: "終了コード",
    signal: "シグナル",
    error: "エラー",
    output: "出力",
    errors: "エラー出力",
    shell: "シェル",
    cwd: "ディレクトリ",
    action: "操作",
    transfer: "ファイルをコピー",
    truncated: "長いテキストは一部のみ表示されます。全文はアクティビティログに残ります。",
  },
};

export function messagesFor(locale: string | undefined): NodeUiMessages {
  const [language, variant] = locale?.toLowerCase().split("-") ?? [];
  if (language === "ja") return ja;
  if (language === "zh") {
    return variant && ["hant", "tw", "hk", "mo"].includes(variant) ? zhHant : zhCN;
  }
  return en;
}

/** Fills `{name}` placeholders. format("Exit {code}", { code: 1 }) returns "Exit 1". */
export function format(template: string, values: Record<string, string | number>): string {
  return template.replace(/\{(\w+)\}/g, (match, name: string) =>
    name in values ? String(values[name]) : match,
  );
}

/** Picks the form for `count` and fills `{count}` with it, formatted for `locale`. */
export function plural(
  forms: Plural,
  count: number,
  locale: string | undefined,
  values: Record<string, string | number> = {},
): string {
  const form = new Intl.PluralRules(locale).select(count) === "one" ? forms.one : forms.other;
  return format(form, { count: count.toLocaleString(locale), ...values });
}
