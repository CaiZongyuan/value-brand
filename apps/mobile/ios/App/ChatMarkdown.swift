import Foundation

enum ChatMarkdown {
    struct Block: Identifiable, Equatable {
        let id: String.Index
        let text: String
        let code: Bool
    }

    static func blocks(_ source: String) -> [Block] {
        let lines = source.split(omittingEmptySubsequences: false, whereSeparator: \.isNewline)
        var result: [Block] = []
        var fence: Substring?
        var start = 0

        func append(until end: Int) {
            guard start < end else { return }
            var text = lines[start..<end].joined(separator: "\n")
            if fence == nil { text = text.trimmingCharacters(in: .newlines) }
            if !text.isEmpty {
                result.append(Block(id: lines[start].startIndex, text: text, code: fence != nil))
            }
        }

        for (index, line) in lines.enumerated() {
            let body = line.drop(while: { $0 == " " })
            guard let first = body.first, first == "`" || first == "~" else { continue }
            let marker = body.prefix(while: { $0 == first })
            guard marker.count >= 3 else { continue }
            if let fence {
                guard marker.hasPrefix(fence), body.dropFirst(marker.count).allSatisfy(\.isWhitespace) else { continue }
            }
            append(until: index)
            fence = fence == nil ? marker : nil
            start = index + 1
        }
        append(until: lines.count)
        return result
    }

    #if canImport(Darwin)
    @available(macOS 12, *)
    static func inline(_ source: String) -> AttributedString {
        let options = AttributedString.MarkdownParsingOptions(interpretedSyntax: .inlineOnlyPreservingWhitespace)
        guard let parsed = try? AttributedString(markdown: source, options: options) else {
            return AttributedString(source)
        }
        // Only carry text styles into SwiftUI. Destinations and embedded resources stay inert.
        var safe = AttributedString()
        for run in parsed.runs {
            var part = AttributedString(String(parsed[run.range].characters))
            part.inlinePresentationIntent = run.inlinePresentationIntent
            safe.append(part)
        }
        return safe
    }

    @available(macOS 12, *)
    static func excerpt(_ text: String) -> String {
        guard let first = blocks(String(text.prefix(120))).first else { return "" }
        return first.code ? first.text : String(inline(first.text).characters)
    }
    #endif
}
