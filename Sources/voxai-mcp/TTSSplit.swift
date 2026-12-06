import Foundation

// ── 按句切分朗读文本(2.3)────────────────────────────────
// 朗读组件 ≥1.2.0 有常驻模式,回话按句合成、第一句好了就开口:第一段要尽量短。
// 规则逐行平移自直发版 src/mcp/tts_split.py(v0.16.2,12-06),行为保持一致;
// 改规则时两边一起改。只依赖 Foundation(单独编译即可做与 Python 版的对拍)。
enum TTSSplit {
    static let end: Set<Character> = Set("。！？!?；;…")
    static let comma: Set<Character> = Set("，,、：:")
    static let closers: Set<Character> = Set("”’\"'）)")

    /// Python `len(re.sub(r"\W", "", s))`:只数字母、数字、下划线(含汉字)
    static func wordCount<S: Sequence>(_ s: S) -> Int where S.Element == Character {
        s.reduce(0) { $0 + (($1.isLetter || $1.isNumber || $1 == "_") ? 1 : 0) }
    }

    /// Python `str.isdigit()`:十进制数字与数字字符(「三」这类汉字数字不算)
    static func isDigit(_ ch: Character) -> Bool {
        guard ch.unicodeScalars.count == 1, let t = ch.unicodeScalars.first?.properties.numericType
        else { return false }
        return t == .decimal || t == .digit
    }

    static func stripped(_ s: String) -> String {
        s.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    /// 按句号类标点 / 换行切成句
    static func pieces(_ text: String) -> [String] {
        let chars = Array(text)
        var out: [String] = []
        var buf: [Character] = []
        for (i, ch) in chars.enumerated() {
            buf.append(ch)
            let nxt: Character? = i + 1 < chars.count ? chars[i + 1] : nil
            // Python 里 nxt 为空串时 `nxt not in ...` 为假:文末的句号不在这里切,留给循环后收尾
            let endSplit = end.contains(ch) && nxt.map { !end.contains($0) && !closers.contains($0) } == true
            let closerSplit = closers.contains(ch) && buf.count >= 2 && end.contains(buf[buf.count - 2])
            let dotSplit = ch == "." && (nxt == nil || nxt!.isWhitespace)
                && buf.count > 1 && !isDigit(buf[buf.count - 2])
            if ch == "\n" || ch == "\r\n" || endSplit || closerSplit || dotSplit {
                let s = stripped(String(buf))
                if !s.isEmpty { out.append(s) }
                buf = []
            }
        }
        let s = stripped(String(buf))
        if !s.isEmpty { out.append(s) }
        return out
    }

    /// 超长的句子在逗号处断开(每段至少 maxLen/2 字)
    static func splitLong(_ s: String, maxLen: Int) -> [String] {
        if s.count <= maxLen { return [s] }
        var parts: [String] = []
        var buf = ""
        for ch in s {
            buf.append(ch)
            if comma.contains(ch) && buf.count >= maxLen / 2 {
                parts.append(buf)
                buf = ""
            }
        }
        if !buf.isEmpty { parts.append(buf) }
        return parts
    }

    private static func joiner(after s: String) -> String {
        guard let last = s.last else { return "，" }
        return end.contains(last) || comma.contains(last) || closers.contains(last) ? "" : "，"
    }

    /// fast = true(合成快于实时):第一句在逗号处切短、尽早开口;
    /// fast = false(慢于实时):不切短,过短的开头并入下一句(否则短句播完要干等下一句)
    static func splitSentences(_ text: String, fast: Bool = true, firstMax: Int = 16,
                               maxLen: Int = 60, minLen: Int = 4) -> [String] {
        let t = stripped(text).replacingOccurrences(
            of: "[ \\t]+", with: " ", options: .regularExpression)
        if t.isEmpty { return [] }
        var chunks: [String] = []
        for p in pieces(t) { chunks += splitLong(p, maxLen: maxLen) }
        var merged: [String] = []
        for c in chunks {                       // 太短的段并到前一段(如「好。」)
            if let prev = merged.last, wordCount(c) < minLen {
                merged[merged.count - 1] = prev + joiner(after: prev) + c
            } else {
                merged.append(c)
            }
        }
        if merged.isEmpty { return [] }
        if merged.count > 1, wordCount(merged[0]) < minLen {
            merged[1] = merged[0] + joiner(after: merged[0]) + merged[1]
            merged.removeFirst()
        }
        let first = merged[0]
        if !fast {
            if merged.count > 1, wordCount(first) < 12, (first + merged[1]).count <= 48 {
                merged.replaceSubrange(0..<2, with: [first + merged[1]])
            }
            return merged.map(stripped).filter { !$0.isEmpty }
        }
        if first.count > firstMax {             // 第一段在第一个像样的逗号处断开
            let fc = Array(first)
            for (i, ch) in fc.enumerated()
            where comma.contains(ch) && wordCount(fc[..<i]) >= minLen && i < fc.count - minLen {
                merged.replaceSubrange(0..<1, with: [String(fc[...i]), String(fc[(i + 1)...])])
                break
            }
        }
        return merged.map(stripped).filter { !$0.isEmpty }
    }
}
