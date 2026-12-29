import SwiftUI
import UIKit

/// A device in the message field: one character that shows the device's icon
/// and name, and stands for its link in the draft (docs/domains/chats.md#device-link).
/// So the cursor passes over it, and one delete takes it whole.
final class DeviceBlock: NSTextAttachment {
    let link: String
    let name: String
    /// A longer name is cut in its middle, so the block fits on the narrowest field's line.
    private static let maxWidth: CGFloat = 200

    init(link: String, name: String, font: UIFont, traits: UITraitCollection) {
        self.link = link
        self.name = name
        super.init(data: nil, ofType: nil)
        let image = Self.image(name, font: font, traits: traits)
        self.image = image
        // As tall as a line of the text, on its baseline, so no line grows.
        bounds = CGRect(x: 0, y: font.descender, width: image.size.width, height: font.lineHeight)
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    private static func image(_ name: String, font: UIFont, traits: UITraitCollection) -> UIImage {
        let color = UIColor(Palette.fg).resolvedColor(with: traits), fill = UIColor(Palette.taskChip).resolvedColor(with: traits)
        let mark = UIImage(systemName: DeviceLink.symbol, withConfiguration: UIImage.SymbolConfiguration(pointSize: font.pointSize * 0.8))?
            .withTintColor(color, renderingMode: .alwaysOriginal) ?? UIImage()
        let paragraph = NSMutableParagraphStyle()
        paragraph.lineBreakMode = .byTruncatingMiddle
        let words = NSAttributedString(string: name, attributes: [.font: font, .foregroundColor: color, .paragraphStyle: paragraph])
        let edge: CGFloat = 5, gap: CGFloat = 4
        let start = edge + mark.size.width + gap
        let width = min(words.size().width.rounded(.up), maxWidth - start - edge)
        let size = CGSize(width: start + width + edge, height: font.lineHeight)
        return UIGraphicsImageRenderer(size: size, format: UIGraphicsImageRendererFormat(for: traits)).image { _ in
            fill.setFill()
            UIBezierPath(roundedRect: CGRect(origin: .zero, size: size).insetBy(dx: 0, dy: 0.5), cornerRadius: 8).fill()
            mark.draw(at: CGPoint(x: edge, y: (size.height - mark.size.height) / 2))
            words.draw(with: CGRect(x: start, y: 0, width: width, height: size.height), options: [.usesLineFragmentOrigin, .truncatesLastVisibleLine], context: nil)
        }
    }

    /// The draft that `text`, from the field, stands for.
    static func draft(of text: NSAttributedString) -> String {
        guard text.string.contains("\u{FFFC}") else { return text.string }
        var out = ""
        text.enumerateAttribute(.attachment, in: NSRange(location: 0, length: text.length)) { value, range, _ in
            // Dictation leaves a character of its own for a moment, which is no text.
            out += (text.string as NSString).substring(with: range)
                .replacingOccurrences(of: "\u{FFFC}", with: (value as? DeviceBlock)?.link ?? "")
        }
        return out
    }

    /// A draft as the field shows it.
    static func shown(_ draft: String, font: UIFont, color: UIColor, traits: UITraitCollection) -> NSAttributedString {
        let out = NSMutableAttributedString()
        for piece in DeviceLink.pieces(of: draft) {
            switch piece {
            case .text(let words): out.append(NSAttributedString(string: words))
            case .device(_, let name, let link): out.append(NSAttributedString(attachment: DeviceBlock(link: link, name: name, font: font, traits: traits)))
            }
        }
        out.addAttributes([.font: font, .foregroundColor: color], range: NSRange(location: 0, length: out.length))
        return out
    }

    /// How long a draft is in the field, in UTF-16 units: a device is one.
    static func length(of draft: String) -> Int {
        DeviceLink.pieces(of: draft).reduce(0) { length, piece in
            if case .text(let words) = piece { length + words.utf16.count } else { length + 1 }
        }
    }
}
