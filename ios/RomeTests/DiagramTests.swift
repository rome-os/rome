import SwiftUI
import Testing
@testable import Rome

@Suite struct DiagramTests {
    /// The org chart from a research answer that the app showed as code.
    static let orgChart = """
    graph TD
      CEO["CEO 星矢（毛文超）"] --> P["总裁 柯南（丁玲）<br/>统管社区、电商、商业化和技术体系"]
      CEO --> OV["海外业务部 Rednote"]
      P --> D["Dots（AI 一级部门）<br/>负责人未公开"]
      D --> M["模型研发<br/>预训练数据：陈官厅（报道）<br/>后训练：天圣（报道）"]
      D -.->|"4 月成立时有，年中划出"| PR["产品"]
      H["hi lab<br/>长期前沿探索，归属和负责人未公开"]
    """

    @Test func aClosedMermaidFenceIsADiagram() {
        #expect(MarkdownParser.parse("Before\n\n```mermaid\n\(Self.orgChart)\n```\n\nAfter") == [
            .paragraph("Before"),
            .diagram(Self.orgChart),
            .paragraph("After"),
        ])
        #expect(MarkdownParser.parse("``` Mermaid  \nsequenceDiagram\n  A->>B: Hi\n```") == [.diagram("sequenceDiagram\n  A->>B: Hi")])
    }

    @Test func aFenceStillBeingWrittenStaysCode() {
        #expect(MarkdownParser.parse("```mermaid\ngraph TD\n  A --> B") == [.code(language: "mermaid", text: "graph TD\n  A --> B")])
    }

    @Test func aSourceMermaidKitCannotParseStaysCode() {
        #expect(MarkdownParser.parse("```mermaid\nnot a diagram\n```") == [.code(language: "mermaid", text: "not a diagram")])
        #expect(MarkdownParser.parse("```text\ngraph TD\n  A --> B\n```") == [.code(language: "text", text: "graph TD\n  A --> B")])
    }

    @Test func aDiagramIsNeitherTextNorSelectable() {
        #expect(!MarkdownText.isText(.diagram(Self.orgChart)))
        #expect(!MarkdownText.selects(.diagram(Self.orgChart)))
    }

    @MainActor @Test func theOrgChartDrawsAndIsKept() async throws {
        let key = DiagramDrawing.Key(source: Self.orgChart, dark: false, textScale: 1)
        let drawing = await DiagramDrawing.draw(key)
        let image = try #require(drawing.image)
        #expect(image.size.width > 300)
        #expect(drawing.altText != String(localized: "Diagram"))
        #expect(DiagramDrawing.cached(key) === drawing)
        #expect(DiagramDrawing.cached(DiagramDrawing.Key(source: Self.orgChart, dark: true, textScale: 1)) == nil)
    }

    @Test func theDefaultTextSizeDrawsAtTheDiagramsOwnSize() {
        #expect(DiagramDrawing.textScale(.large) == 1)
        #expect(DiagramDrawing.textScale(.accessibility1) > 1)
    }
}
