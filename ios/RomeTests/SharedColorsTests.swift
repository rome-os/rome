import Foundation
import SwiftUI
import Testing
import UIKit
@testable import Rome

struct SharedColorsTests {
    private static let ios = URL(filePath: #filePath).deletingLastPathComponent().deletingLastPathComponent()

    /// A name the file lacks stops the app when the color is first drawn.
    @Test(arguments: ["Rome/Design/Theme.swift", "RomeWidget/AppsWidget.swift"])
    func everyNameTheCodeUsesIsInTheFile(path: String) throws {
        let source = try String(contentsOf: Self.ios.appending(path: path), encoding: .utf8)
        let names = source.matches(of: /color\("(\w+)"\)/).map { String($0.1) }
        #expect(!names.isEmpty)
        #expect(names.filter { SharedColors.all[$0] == nil } == [])
    }

    @Test func theDashboardsThemesAreAllThereInItsOrder() {
        #expect(SharedColors.themes.map(\.name) == ["Ember", "Ash", "Slate", "Sky", "Mint", "Lavender", "Blossom"])
        #expect(SharedColors.themes[0].colors.isEmpty)
    }

    /// A misspelled name would leave Ember's color in the theme.
    @Test func aThemeChangesOnlyColorsTheFileHas() {
        for theme in SharedColors.themes {
            #expect(theme.colors.keys.filter { SharedColors.all[$0] == nil } == [], "\(theme.id)")
        }
    }

    /// Slate's links are the text's own black or white, so a line marks them.
    @Test func onlySlateUnderlinesLinks() throws {
        for theme in SharedColors.themes {
            let link = try #require(theme.pair("primaryText"))
            #expect(link.light.isGray == (theme.id == "slate"), "\(theme.id)")
            #expect(link.dark.isGray == (theme.id == "slate"), "\(theme.id)")
        }
    }

    @Test func aColorFollowsLightAndDark() {
        let glass = UIColor(Palette.glass)
        #expect(rgba(glass, .light) == [255, 255, 255, 78])
        #expect(rgba(glass, .dark) == [0x1E, 0x1A, 0x17, 80])
    }

    /// The launch screen is drawn before the app runs, from the asset catalog's own copy of the page.
    @Test(arguments: [UIUserInterfaceStyle.light, .dark])
    func theLaunchScreenHasThePagesColor(style: UIUserInterfaceStyle) throws {
        let launch = try #require(UIColor(named: "LaunchBackground"))
        #expect(rgba(launch, style) == rgba(UIColor(Palette.bg), style))
    }

    /// Red, green and blue of 255, and alpha in percent.
    private func rgba(_ color: UIColor, _ style: UIUserInterfaceStyle) -> [Int] {
        var (r, g, b, a) = (CGFloat(0), CGFloat(0), CGFloat(0), CGFloat(0))
        color.resolvedColor(with: UITraitCollection(userInterfaceStyle: style)).getRed(&r, green: &g, blue: &b, alpha: &a)
        return [r * 255, g * 255, b * 255, a * 100].map { Int($0.rounded()) }
    }
}
