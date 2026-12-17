import Foundation

enum HelperLocale: String, CaseIterable, Sendable {
    case en, zhHans = "zh-Hans", zhHant = "zh-Hant", ja

    enum Text: Int, CaseIterable {
        case setupTitle, setupAccessibility, setupDeviceControl, setupSystemProtectionOverride
        case setupScreenRecording, setupScreenAndAudioRecording
        case setupGranted, setupPending
        case setupInstructions, setupScreenInstructions, setupDragHint, setupGrantedDetail
        case setupComplete, setupCompleteDetail
        case setupCloseAlerts, setupCloseAlertsDetail
        case setupOpenSettings, setupShowInFinder, setupDone, setupClose
    }

    subscript(_ text: Text) -> String { Self.strings[self]![text.rawValue] }

    private static let strings: [Self: [String]] = [
        .en: [
            "Set Up Computer Use", "Accessibility", "Device Control and Data Access", "System & App Protection Override",
            "Screen Recording", "Screen & System Audio Recording",
            "Allowed", "Needs permission",
            "Turn on Rome in System Settings. If it is missing, drag the app below into the list.", "Turn on Rome in System Settings (drag the app below into the list if missing). If macOS offers “Quit & Reopen”, choose “Later”: Rome does not need to restart. If macOS then asks to confirm screen access, click “Allow”.", "Drag into System Settings", "This permission is on. Select the other step to finish.",
            "All set!", "Rome has both permissions. If macOS asks to confirm screen access for Rome, click “Allow”.",
            "Close the macOS Accessibility alerts", "Close any Accessibility alert still on screen. If an Accessibility alert names Rome, click Deny to close it and keep both permissions on. If macOS asks to confirm screen access for Rome, click “Allow”.",
            "Open System Settings", "Show in Finder", "Done", "Close",
        ],
        .zhHans: [
            "设置电脑控制权限", "辅助功能", "设备控制和数据访问", "系统与 App 保护覆盖",
            "屏幕录制", "录屏与系统录音",
            "已允许", "待授权",
            "在「系统设置」中打开 Rome 的开关。如果列表中没有此项，请将下方的应用拖入列表。", "在「系统设置」中打开 Rome 的开关（如果列表中没有，请将下方应用拖入列表）。若系统提示「退出并重新打开」，选择「以后」即可，Rome 不需要重新启动。若随后 macOS 请求确认屏幕访问，请点击「允许」。", "拖入「系统设置」", "此权限已开启。请选择另一项完成设置。",
            "设置完成！", "Rome 已获得两项权限。若 macOS 请求确认 Rome 的屏幕访问权限，请点击「允许」。",
            "关闭 macOS 辅助功能提示", "关闭屏幕上仍显示的辅助功能提示。如果辅助功能提示提到 Rome，请点击「拒绝」关闭提示，两项权限都会保持开启。若 macOS 请求确认 Rome 的屏幕访问权限，请点击「允许」。",
            "打开系统设置", "在访达中显示", "完成", "关闭",
        ],
        .zhHant: [
            "設定電腦控制權限", "輔助使用", "裝置控制和資料取用", "系統與 App 保護覆寫",
            "螢幕錄製", "螢幕與系統錄音",
            "已允許", "待授權",
            "在「系統設定」中開啟 Rome 的開關。如果列表中沒有這個項目，請將下方的 App 拖入列表。", "在「系統設定」中開啟 Rome 的開關（如果列表中沒有，請將下方 App 拖入列表）。若系統提示「結束並重新打開」，選擇「稍後」即可，Rome 不需要重新啟動。若隨後 macOS 要求確認螢幕取用，請點選「允許」。", "拖入「系統設定」", "這項權限已開啟。請選取另一項以完成設定。",
            "設定完成！", "Rome 已取得兩項權限。若 macOS 要求確認 Rome 的螢幕取用權限，請點選「允許」。",
            "關閉 macOS 輔助使用提示", "關閉畫面上仍顯示的輔助使用提示。如果輔助使用提示提到 Rome，請點選「拒絕」關閉提示，兩項權限都會保持開啟。若 macOS 要求確認 Rome 的螢幕取用權限，請點選「允許」。",
            "打開系統設定", "在 Finder 中顯示", "完成", "關閉",
        ],
        .ja: [
            "コンピュータ操作の権限設定", "アクセシビリティ", "デバイスの制御とデータへのアクセス", "システムとアプリ保護の上書き",
            "画面収録", "画面収録とシステムオーディオ録音",
            "許可済み", "許可が必要",
            "「システム設定」で Rome をオンにしてください。一覧にない場合は、下のアプリを一覧へドラッグしてください。", "「システム設定」で Rome をオンにしてください（一覧にない場合は下のアプリをドラッグ）。「終了して再度開く」が表示されたら「後で」を選んでください。Rome を再起動する必要はありません。続けて macOS が画面へのアクセスの確認を求めたら「許可」をクリックしてください。", "「システム設定」へドラッグ", "この権限は許可済みです。もう一方の項目を選んで設定を完了してください。",
            "設定が完了しました", "Rome に両方の権限が付与されました。macOS が Rome の画面アクセス確認を求めた場合は「許可」をクリックしてください。",
            "macOS のアクセシビリティの警告を閉じてください", "画面に残っているアクセシビリティの警告を閉じてください。Rome の名前が表示されているアクセシビリティの警告は「拒否」で閉じても、両方の権限が維持されます。macOS が Rome の画面アクセス確認を求めた場合は「許可」をクリックしてください。",
            "システム設定を開く", "Finder で表示", "完了", "閉じる",
        ],
    ]
}

func resolveLocale(requested: String?, preferred: [String]) -> HelperLocale {
    func parse(_ tag: String) -> HelperLocale? {
        guard tag.utf8.count <= 64, tag.utf8.allSatisfy({ $0 < 128 }) else { return nil }
        let fields = tag.lowercased().split(separator: "-", omittingEmptySubsequences: false)
        guard fields.allSatisfy({ (1...8).contains($0.utf8.count) && $0.utf8.allSatisfy {
            (97...122).contains($0) || (48...57).contains($0)
        } }) else { return nil }
        switch fields.first {
        case "en": return .en
        case "ja": return .ja
        case "zh":
            switch fields.dropFirst().first {
            case "hant", "tw", "hk", "mo": return .zhHant
            case nil, "hans", "cn", "sg": return .zhHans
            default: return nil
            }
        default: return nil
        }
    }

    return requested.flatMap(parse) ?? preferred.lazy.compactMap(parse).first ?? .en
}
