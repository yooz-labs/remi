import Foundation

/// A host-issued position in the normal screen's current history generation.
public struct TerminalHistoryPosition: Sendable, Equatable {
    public let generation: Int
    public let before: Int

    public init(generation: Int, before: Int) {
        self.generation = generation
        self.before = before
    }

    init(_ json: WireJSON) throws {
        let f = try WireFields(json, keys: ["generation", "before"])
        generation = try f.integer("generation", in: 0...TerminalViewMessage.maxSafeInteger)
        before = try f.integer("before", in: 0...TerminalViewMessage.maxSafeInteger)
    }

    var json: WireJSON {
        .object(WireObject(members: [
            .init(key: "generation", value: .number(Double(generation))),
            .init(key: "before", value: .number(Double(before))),
        ]))
    }
}

public struct TerminalPictureCell: Sendable, Equatable {
    public let text: String
    public let width: Int
    /// Zero means the pane default, 1...256 the ANSI index plus one, and 257 onward RGB.
    public let foreground: Int
    public let background: Int
    public let inverse: Bool
}

/// The host's cell boundaries, with bounded row-local palette and runs.
public struct TerminalPictureRow: Sendable, Equatable {
    public let text: String
    public let cells: [TerminalPictureCell]
    private let geometry: String
    private let palette: String
    private let runs: String

    init(_ json: WireJSON, columns: Int) throws {
        let f = try WireFields(json, keys: ["text", "geometry", "palette", "runs"])
        text = try f.string("text")
        guard text.utf8.count <= TerminalViewLimits.textBytes,
              !TerminalViewMessage.containsUnsafeScreenText(text) else { throw WireFrameError.invalid("text") }
        geometry = try f.encoded("geometry", bytes: 0...(columns * 2))
        palette = try f.encoded("palette", bytes: 0...(columns * 8))
        runs = try f.encoded("runs", bytes: 0...(columns * 4))
        cells = try Self.decode(text, columns: columns, geometry: geometry, palette: palette, runs: runs)
    }

    var json: WireJSON {
        .object(WireObject(members: [
            .init(key: "text", value: .string(text)),
            .init(key: "geometry", value: .string(geometry)),
            .init(key: "palette", value: .string(palette)),
            .init(key: "runs", value: .string(runs)),
        ]))
    }

    private static func decode(
        _ text: String, columns: Int, geometry: String, palette: String, runs: String
    ) throws -> [TerminalPictureCell] {
        guard let shape = WireGuards.decodeBase64URL(geometry), shape.count.isMultiple(of: 2),
              let colorBytes = WireGuards.decodeBase64URL(palette), colorBytes.count.isMultiple(of: 4),
              let runBytes = WireGuards.decodeBase64URL(runs), runBytes.count.isMultiple(of: 4)
        else { throw WireFrameError.invalid("lines") }
        let colors = [0] + words(colorBytes)
        guard colors.dropFirst().allSatisfy({ (1...0x1000100).contains($0) }) else {
            throw WireFrameError.invalid("palette")
        }
        let styles = words(runBytes)
        let scalars = Array(text.unicodeScalars)
        var cells: [TerminalPictureCell] = []
        var column = 0, glyph = 0, shapeIndex = 0, styleIndex = 0
        var foreground = 0, background = 0, inverse = false
        while column < columns {
            var width = 1
            var cluster = " "
            if shapeIndex < shape.count, Int(shape[shapeIndex]) <= column {
                let encoding = Int(shape[shapeIndex + 1])
                width = (encoding >> 6) + 1
                let count = (encoding & 63) + 1
                guard Int(shape[shapeIndex]) == column, encoding != 0, width <= 2,
                      column + width <= columns, glyph + count <= scalars.count
                else { throw WireFrameError.invalid("geometry") }
                cluster = String(String.UnicodeScalarView(scalars[glyph..<(glyph + count)]))
                guard cluster.utf8.count <= TerminalViewLimits.cellBytes else { throw WireFrameError.invalid("text") }
                glyph += count
                shapeIndex += 2
            } else if glyph < scalars.count {
                cluster = String(scalars[glyph])
                glyph += 1
            }
            if styleIndex < styles.count, (styles[styleIndex] & 255) <= column {
                let word = styles[styleIndex]
                let fg = (word >> 8) & 511, bg = (word >> 17) & 511
                guard word & 255 == column, word >> 27 == 0,
                      colors.indices.contains(fg), colors.indices.contains(bg)
                else { throw WireFrameError.invalid("runs") }
                foreground = colors[fg]
                background = colors[bg]
                inverse = (word >> 26) & 1 == 1
                styleIndex += 1
            }
            cells.append(TerminalPictureCell(text: cluster, width: width, foreground: foreground,
                                             background: background, inverse: inverse))
            column += width
        }
        guard glyph == scalars.count, shapeIndex == shape.count, styleIndex == styles.count
        else { throw WireFrameError.invalid("lines") }
        return cells
    }

    private static func words(_ data: Data) -> [Int] {
        stride(from: 0, to: data.count, by: 4).map { offset in
            Int(data[offset]) | (Int(data[offset + 1]) << 8)
                | (Int(data[offset + 2]) << 16) | (Int(data[offset + 3]) << 24)
        }
    }
}
