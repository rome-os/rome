import XCTest

/// Working folders in the message field's + menu, and the list they open, on
/// the demo data. Each check keeps a screenshot.
final class WorkingFoldersMenuTests: XCTestCase {
    override func setUp() {
        continueAfterFailure = false
    }

    @MainActor
    private func launch(_ language: String = "en", _ locale: String = "en_US") -> XCUIApplication {
        let app = XCUIApplication.forUITests()
        app.launchEnvironment["ROME_DEMO"] = "1"
        app.launchArguments += ["-AppleLanguages", "(\(language))", "-AppleLocale", locale]
        app.launch()
        XCTAssertTrue(app.wait(for: .runningForeground, timeout: 30))
        return app
    }

    /// Opens the + menu on screen until it names the folders as `summary`.
    /// The hidden main Chat under a topic chat has a + too.
    @MainActor
    private func openPlus(_ app: XCUIApplication, _ title: String = "Working folders", showing summary: String) -> XCUIElement {
        let item = app.buttons.matching(NSPredicate(format: "label CONTAINS %@ AND label CONTAINS %@", title, summary)).firstMatch
        let all = app.buttons.matching(identifier: "composer-plus")
        XCTAssertTrue(all.firstMatch.waitForExistence(timeout: 30))
        for _ in 0..<3 {
            let plus = all.allElementsBoundByIndex.first { app.canTap($0) } ?? all.firstMatch
            plus.tap()
            if app.waitToTap(item, timeout: 8) { return item }
            app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.2)).tap()
        }
        XCTFail("the + menu never said \(title), \(summary):\n\(app.debugDescription)")
        return item
    }

    @MainActor
    private func openTopic(_ app: XCUIApplication, _ name: String) {
        let row = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", name)).firstMatch
        if !app.waitToTap(row, timeout: 3) {
            let menu = app.buttons.matching(identifier: "Open navigation").allElementsBoundByIndex.first { app.canTap($0) }
            (menu ?? app.buttons["Open navigation"].firstMatch).tap()
        }
        XCTAssertTrue(app.waitToTap(row))
        row.tap()
    }

    /// Removes a folder in the open list and closes the list.
    @MainActor
    private func remove(_ app: XCUIApplication, _ label: String) {
        let button = app.buttons[label].firstMatch
        XCTAssertTrue(app.waitToTap(button), "no \(label):\n\(app.debugDescription)")
        button.tap()
        XCTAssertTrue(button.waitForNonExistence(timeout: 5))
    }

    @MainActor
    private func closeList(_ app: XCUIApplication) {
        let close = app.navigationBars["Working folders"].buttons["Close"].firstMatch
        XCTAssertTrue(app.waitToTap(close))
        close.tap()
        XCTAssertTrue(close.waitForNonExistence(timeout: 10))
    }

    @MainActor
    func testThePlusMenuNamesTheFoldersAndOpensTheirList() {
        let app = launch()
        openTopic(app, "Reading notes")
        let several = openPlus(app, showing: "trip-notes +1")
        keep("plus-several")
        several.tap()
        XCTAssertTrue(app.navigationBars["Working folders"].waitForExistence(timeout: 10))
        XCTAssertFalse(app.buttons["Save"].exists)
        XCTAssertTrue(app.waitToTap(app.buttons["Remove rome on MacBook Pro"].firstMatch))
        keep("list-several")
        remove(app, "Remove rome on MacBook Pro")
        closeList(app)

        let one = openPlus(app, showing: "trip-notes")
        XCTAssertFalse(one.label.contains("+"))
        keep("plus-one")
        one.tap()
        remove(app, "Remove trip-notes")
        keep("list-none")
        closeList(app)

        openPlus(app, showing: "None").tap()
        // Adding goes through the same picker as a new topic chat's.
        let add = app.buttons["Add working folder"].firstMatch
        XCTAssertTrue(app.waitToTap(add))
        add.tap()
        let cloud = app.buttons["Rome Cloud"].firstMatch
        XCTAssertTrue(app.waitToTap(cloud), app.debugDescription)
        cloud.tap()
        let project = app.buttons["trip-notes"].firstMatch
        XCTAssertTrue(app.waitToTap(project), app.debugDescription)
        project.tap()
        XCTAssertTrue(app.waitToTap(app.buttons["Remove trip-notes"].firstMatch))
        keep("list-one")
    }

    /// The main Chat has them too, here with none; its header's "…" has no Settings.
    @MainActor
    func testTheMainChatHasThemAndItsHeaderHasNoSettings() {
        let app = launch()
        _ = openPlus(app, showing: "None")
        keep("plus-none")
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.2)).tap()
        let more = app.buttons.matching(identifier: "More")
        let share = app.buttons["Share"].firstMatch
        for _ in 0..<3 where !share.exists {
            (more.allElementsBoundByIndex.first { app.canTap($0) } ?? more.firstMatch).tap()
            _ = share.waitForExistence(timeout: 5)
        }
        XCTAssertTrue(share.exists)
        XCTAssertFalse(app.buttons["Settings"].exists)
        keep("main-header-menu")
    }

    /// A new topic chat shows its folders on the blank page, so + leaves them out.
    @MainActor
    func testANewTopicChatsPlusLeavesThemOut() {
        let app = launch()
        openNewTopicChat(app)
        XCTAssertTrue(app.waitToTap(app.buttons["Add working folder"].firstMatch))
        let photo = app.buttons["Choose from library"].firstMatch
        let all = app.buttons.matching(identifier: "composer-plus")
        for _ in 0..<3 where !photo.exists {
            (all.allElementsBoundByIndex.first { app.canTap($0) } ?? all.firstMatch).tap()
            _ = photo.waitForExistence(timeout: 5)
        }
        XCTAssertTrue(photo.exists)
        XCTAssertFalse(app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Working folders'")).firstMatch.exists)
        keep("plus-new-topic")
    }

    @MainActor
    func testInSimplifiedChinese() {
        let app = launch("zh-Hans", "zh_CN")
        openPlus(app, "工作目录", showing: "无").tap()
        XCTAssertTrue(app.navigationBars["工作目录"].waitForExistence(timeout: 10))
        keep("list-zh")
    }

    @MainActor
    private func keep(_ name: String) {
        let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        shot.name = name
        shot.lifetime = .keepAlways
        add(shot)
    }
}
