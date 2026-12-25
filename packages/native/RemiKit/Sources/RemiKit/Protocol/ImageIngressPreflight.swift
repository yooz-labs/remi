import Foundation

/// Routes image, structured chat and composer envelopes to their strict decoders before `JSONDecoder`.
/// The scanner also refuses oversized image, pane and chat frames at their own limits.
enum ImageIngressPreflight {
    enum InboundClass: Equatable {
        case image(type: String)
        case structuredChat
        case composer
        case chatMedia
        case other
    }

    static let imageTypePrefixes = ["image_upload_", "image_insert_"]
    static let paneTypePrefixes = ["session_terminal_", "file_fetch_"]
    private static let imageTypePrefixLimit = imageTypePrefixes.map { $0.utf8.count }.max() ?? 0
    private static let structuredChatPrefix = Array("chat_submit_".utf8)
    private static let composerTypePrefixes = ["composer_submit_", "composer_clear_"]
    private static let composerPrefixes = composerTypePrefixes.map { Array($0.utf8) }
    private static let composerPrefixLimit = composerTypePrefixes.map { $0.utf8.count }.max() ?? 0
    private static let chatMediaPrefix = Array("chat_media_".utf8)
    private static let maxTypeCaptureBytes = 64

    static func isImageType(_ type: String) -> Bool {
        imageTypePrefixes.contains { type.hasPrefix($0) }
    }

    static func isStructuredChatType(_ type: String) -> Bool { type.hasPrefix("chat_submit_") }
    static func isComposerType(_ type: String) -> Bool {
        composerTypePrefixes.contains { type.hasPrefix($0) }
    }
    static func isChatMediaType(_ type: String) -> Bool { type.hasPrefix("chat_media_") }

    static func isPaneType(_ type: String) -> Bool {
        paneTypePrefixes.contains { type.hasPrefix($0) }
    }

    /// Classifies an inbound frame without building a JSON object or allocating image fields (#1313).
    /// - Frames > 65,536 bytes: refuses image families (`oversize`), pane families (`invalid("pane_oversize")`),
    ///   and malformed/duplicate-type envelopes (`malformedJSON`). Valid ordinary frames return `.other`.
    /// - Frames <= 65,536 bytes: identifies `image_upload_*` / `image_insert_*` directly so they bypass
    ///   `JSONDecoder` and enter the strict image codec directly.
    static func classifyInbound(_ data: Data, chatMediaEnabled: Bool = false) throws -> InboundClass {
        let count = data.count
        return try data.withUnsafeBytes { bytes in
            try classifyInboundBytes(bytes, count: count, chatMediaEnabled: chatMediaEnabled)
        }
    }

    /// Scans a WebSocket text frame directly over its UTF-8 view before any `Data` copy (#1313).
    static func classifyInbound(_ text: String, chatMediaEnabled: Bool = false) throws -> InboundClass {
        let utf8 = text.utf8
        let count = utf8.count
        if let classified = try utf8.withContiguousStorageIfAvailable({ buffer in
            try classifyInboundBytes(UnsafeRawBufferPointer(buffer), count: count, chatMediaEnabled: chatMediaEnabled)
        }) {
            return classified
        }
        return try classifyInboundBytes(utf8, count: count, chatMediaEnabled: chatMediaEnabled)
    }

    private static func classifyInboundBytes<Bytes: Collection>(
        _ bytes: Bytes,
        count: Int,
        chatMediaEnabled: Bool
    ) throws -> InboundClass where Bytes.Element == UInt8 {
        let oversized = count > ImageStagingLimits.frameBytes
        var scanner = FrameTypeScanner(bytes: bytes, chatMediaEnabled: chatMediaEnabled)
        do {
            return try oversized ? scanner.scanOversized(count: count) : scanner.scanSmallInbound()
        } catch where scanner.sawStructuredChatType {
            throw WireFrameError.invalid("structured_chat")
        } catch where scanner.sawComposerType {
            throw WireFrameError.invalid("composer")
        } catch where chatMediaEnabled && scanner.sawChatMediaType {
            throw WireFrameError.invalid("chat_media")
        } catch {
            // Preserve the general decoder's error mapping for small ordinary frames.
            if oversized || scanner.sawImageType { throw error }
            return .other
        }
    }

    /// Refuses oversized image envelopes before the general decoder sees their fields (#1313).
    /// Large non-image frames continue to the existing decoder.
    static func refuseOversizedImage(_ data: Data) throws {
        guard data.count > ImageStagingLimits.frameBytes else { return }
        try data.withUnsafeBytes { bytes in
            var scanner = FrameTypeScanner(bytes: bytes)
            try scanner.scan()
        }
    }

    /// Probes outgoing JSON without building a second JSON object.
    /// Input must be well-formed JSON from JSONEncoder or WireJSON.serialized(); this probe does
    /// not fully validate malformed input, which the receiving decoder must reject downstream.
    static func outgoingIsImage(_ data: Data) throws -> Bool {
        try data.withUnsafeBytes { bytes in
            var scanner = FrameTypeScanner(bytes: bytes)
            return try scanner.scanOutgoing()
        }
    }

    private struct FrameTypeScanner<Bytes: Collection> where Bytes.Element == UInt8 {
        private static var maxDepth: Int { 512 }
        private static var typeKey: [UInt8] { Array("type".utf8) }

        let bytes: Bytes
        let chatMediaEnabled: Bool
        var index: Bytes.Index
        var sawImageType = false
        var sawStructuredChatType = false
        var sawComposerType = false
        var sawChatMediaType = false

        init(bytes: Bytes, chatMediaEnabled: Bool = false) {
            self.bytes = bytes
            self.chatMediaEnabled = chatMediaEnabled
            self.index = bytes.startIndex
        }

        /// Only the first few ASCII bytes matter for either key or type comparison.
        private struct ShortString {
            var prefix: [UInt8] = []
            var length = 0
            var prefixIsASCII = true
        }

        mutating func scan() throws {
            whitespace()
            try take(0x7b) // {
            whitespace()
            guard peek != 0x7d else { throw WireFrameError.malformedJSON }
            var foundType = false
            while true {
                let key = try string(limit: Self.typeKey.count)
                whitespace()
                try take(0x3a) // :
                whitespace()
                if key.prefixIsASCII, key.length == Self.typeKey.count, key.prefix == Self.typeKey {
                    guard !foundType else { throw WireFrameError.malformedJSON }
                    foundType = true
                    let type = try string(limit: ImageIngressPreflight.imageTypePrefixLimit)
                    if type.prefixIsASCII, ImageIngressPreflight.isImageType(String(decoding: type.prefix, as: UTF8.self)) {
                        throw WireFrameError.oversize
                    }
                } else {
                    try skipValue()
                }
                whitespace()
                if peek == 0x7d {
                    advance()
                    whitespace()
                    guard foundType, index == bytes.endIndex else { throw WireFrameError.malformedJSON }
                    return
                }
                try take(0x2c) // ,
                whitespace()
            }
        }

        mutating func scanOversized(count: Int) throws -> ImageIngressPreflight.InboundClass {
            let prefixLimit = max(
                ImageIngressPreflight.imageTypePrefixLimit,
                ImageIngressPreflight.paneTypePrefixes.map { $0.utf8.count }.max() ?? 0,
                ImageIngressPreflight.structuredChatPrefix.count,
                ImageIngressPreflight.composerPrefixLimit,
                ImageIngressPreflight.chatMediaPrefix.count
            )
            skipDocumentBOM()
            whitespace()
            try take(0x7b) // {
            whitespace()
            guard peek != 0x7d else { throw WireFrameError.malformedJSON }
            var foundType = false
            var matched: ImageIngressPreflight.InboundClass = .other
            while true {
                let key = try string(limit: Self.typeKey.count)
                whitespace()
                try take(0x3a) // :
                whitespace()
                if key.prefixIsASCII, key.length == Self.typeKey.count, key.prefix == Self.typeKey {
                    guard !foundType else { throw WireFrameError.malformedJSON }
                    foundType = true
                    let type = try string(limit: prefixLimit, readingInboundType: true)
                    if type.prefixIsASCII {
                        let text = String(decoding: type.prefix, as: UTF8.self)
                        if ImageIngressPreflight.isImageType(text) {
                            throw WireFrameError.oversize
                        }
                        if ImageIngressPreflight.isStructuredChatType(text) {
                            guard count <= StructuredChatFrame.frameBytes else {
                                throw WireFrameError.invalid("structured_chat")
                            }
                            matched = .structuredChat
                        }
                        if ImageIngressPreflight.isComposerType(text) {
                            guard count <= ComposerFrame.frameBytes else { throw WireFrameError.invalid("composer") }
                            matched = .composer
                        }
                        if chatMediaEnabled, ImageIngressPreflight.isChatMediaType(text) {
                            throw WireFrameError.invalid("chat_media")
                        }
                        if ImageIngressPreflight.isPaneType(text) {
                            throw WireFrameError.invalid("pane_oversize")
                        }
                    }
                } else {
                    try skipValue()
                }
                whitespace()
                if peek == 0x7d {
                    advance()
                    whitespace()
                    guard foundType, index == bytes.endIndex else { throw WireFrameError.malformedJSON }
                    return matched
                }
                try take(0x2c) // ,
                whitespace()
            }
        }

        mutating func scanSmallInbound() throws -> ImageIngressPreflight.InboundClass {
            skipDocumentBOM()
            whitespace()
            guard peek == 0x7b else { return .other }
            advance()
            whitespace()
            if peek == 0x7d { return .other }
            var foundType = false
            var matched: ImageIngressPreflight.InboundClass = .other
            var duplicateType = false
            while true {
                let key = try string(limit: Self.typeKey.count)
                whitespace()
                try take(0x3a) // :
                whitespace()
                if key.prefixIsASCII, key.length == Self.typeKey.count, key.prefix == Self.typeKey {
                    duplicateType = foundType
                    foundType = true
                    if peek == 0x22 {
                        let type = try string(limit: ImageIngressPreflight.maxTypeCaptureBytes, readingInboundType: true)
                        if type.prefixIsASCII {
                            let text = String(decoding: type.prefix, as: UTF8.self)
                            if ImageIngressPreflight.isImageType(text) {
                                sawImageType = true
                                matched = .image(type: text)
                            } else if ImageIngressPreflight.isStructuredChatType(text) {
                                sawStructuredChatType = true
                                matched = .structuredChat
                            } else if ImageIngressPreflight.isComposerType(text) {
                                sawComposerType = true
                                matched = .composer
                            } else if chatMediaEnabled, ImageIngressPreflight.isChatMediaType(text) {
                                sawChatMediaType = true
                                matched = .chatMedia
                            }
                        }
                    } else {
                        try skipValue()
                    }
                    if duplicateType, matched != .other { throw WireFrameError.malformedJSON }
                } else {
                    try skipValue()
                }
                whitespace()
                if peek == 0x7d {
                    advance()
                    whitespace()
                    guard index == bytes.endIndex else { throw WireFrameError.malformedJSON }
                    return matched
                }
                try take(0x2c) // ,
                whitespace()
            }
        }

        /// Nested containers can be skipped with a depth counter because the caller supplies
        /// well-formed JSON from JSONEncoder or WireJSON.serialized().
        mutating func scanOutgoing() throws -> Bool {
            whitespace()
            guard peek == 0x7b else { return false }
            advance()
            whitespace()
            if peek == 0x7d {
                advance()
                whitespace()
                guard index == bytes.endIndex else { throw WireFrameError.malformedJSON }
                return false
            }
            var foundType = false
            var image = false
            while true {
                let key = try string(limit: Self.typeKey.count)
                whitespace()
                try take(0x3a)
                whitespace()
                if key.prefixIsASCII, key.length == Self.typeKey.count, key.prefix == Self.typeKey {
                    guard !foundType else { throw WireFrameError.malformedJSON }
                    foundType = true
                    if peek == 0x22 {
                        let type = try string(limit: ImageIngressPreflight.imageTypePrefixLimit)
                        image = type.prefixIsASCII &&
                            ImageIngressPreflight.isImageType(String(decoding: type.prefix, as: UTF8.self))
                    } else {
                        try skipEncoderValue()
                    }
                } else {
                    try skipEncoderValue()
                }
                whitespace()
                if peek == 0x7d {
                    advance()
                    whitespace()
                    guard index == bytes.endIndex else { throw WireFrameError.malformedJSON }
                    return image
                }
                try take(0x2c)
                whitespace()
            }
        }

        private mutating func skipEncoderValue() throws {
            guard let first = peek else { throw WireFrameError.malformedJSON }
            if first == 0x22 { _ = try string(limit: 0); return }
            if first == 0x7b || first == 0x5b {
                var depth = 0
                while let byte = peek {
                    if byte == 0x22 { _ = try string(limit: 0); continue }
                    advance()
                    if byte == 0x7b || byte == 0x5b { depth += 1 }
                    if byte == 0x7d || byte == 0x5d {
                        depth -= 1
                        if depth == 0 { return }
                    }
                }
                throw WireFrameError.malformedJSON
            }
            let start = index
            while let byte = peek, byte != 0x2c, byte != 0x7d,
                  byte != 0x20, byte != 0x09, byte != 0x0a, byte != 0x0d { advance() }
            guard index != start else { throw WireFrameError.malformedJSON }
        }

        private var peek: UInt8? { index < bytes.endIndex ? bytes[index] : nil }

        private mutating func advance() {
            bytes.formIndex(after: &index)
        }

        private mutating func take(_ value: UInt8) throws {
            guard peek == value else { throw WireFrameError.malformedJSON }
            advance()
        }

        /// Classify even when an envelope starts with a BOM. The strict JSON codec rejects
        /// that envelope while preserving a BOM inside content.
        private mutating func skipDocumentBOM() {
            if bytes.starts(with: [0xEF, 0xBB, 0xBF]) { index = bytes.index(index, offsetBy: 3) }
        }

        private mutating func whitespace() {
            while let byte = peek, byte == 0x20 || byte == 0x09 || byte == 0x0a || byte == 0x0d { advance() }
        }

        private mutating func string(limit: Int, readingInboundType: Bool = false) throws -> ShortString {
            try take(0x22) // "
            var result = ShortString()
            result.prefix.reserveCapacity(limit)
            while let byte = peek {
                advance()
                if byte == 0x22 { return result }
                guard byte >= 0x20 else { throw WireFrameError.malformedJSON }
                var scalar = UInt32(byte)
                if byte == 0x5c { // backslash
                    guard let escaped = peek else { throw WireFrameError.malformedJSON }
                    advance()
                    switch escaped {
                    case 0x22, 0x5c, 0x2f: scalar = UInt32(escaped)
                    case 0x62: scalar = 0x08
                    case 0x66: scalar = 0x0c
                    case 0x6e: scalar = 0x0a
                    case 0x72: scalar = 0x0d
                    case 0x74: scalar = 0x09
                    case 0x75:
                        scalar = 0
                        for _ in 0..<4 {
                            guard let hex = peek, let digit = Self.hex(hex) else { throw WireFrameError.malformedJSON }
                            advance()
                            scalar = scalar * 16 + UInt32(digit)
                        }
                    default: throw WireFrameError.malformedJSON
                    }
                }
                if result.length < limit {
                    if scalar <= 0x7f { result.prefix.append(UInt8(scalar)) }
                    else { result.prefixIsASCII = false }
                }
                result.length += 1
                if readingInboundType, result.length == ImageIngressPreflight.structuredChatPrefix.count,
                   result.prefix == ImageIngressPreflight.structuredChatPrefix {
                    sawStructuredChatType = true
                }
                if readingInboundType, ImageIngressPreflight.composerPrefixes.contains(where: {
                    result.length == $0.count && result.prefix == $0
                }) {
                    sawComposerType = true
                }
                if chatMediaEnabled, readingInboundType, result.length == ImageIngressPreflight.chatMediaPrefix.count,
                   result.prefix == ImageIngressPreflight.chatMediaPrefix {
                    sawChatMediaType = true
                }
            }
            throw WireFrameError.malformedJSON
        }

        private static func hex(_ byte: UInt8) -> UInt8? {
            switch byte {
            case 0x30...0x39: byte - 0x30
            case 0x41...0x46: byte - 0x41 + 10
            case 0x61...0x66: byte - 0x61 + 10
            default: nil
            }
        }

        /// Skips a non-type value without interpreting or allocating its contents. JSONDecoder
        /// still validates a non-image message after this guard. Delimiter mismatch and deeply
        /// nested input fail closed so malformed data cannot hide a later image type.
        private mutating func skipValue() throws {
            guard let first = peek else { throw WireFrameError.malformedJSON }
            if first == 0x22 { _ = try string(limit: 0); return }
            if first == 0x7b || first == 0x5b {
                var stack: [UInt8] = [first == 0x7b ? 0x7d : 0x5d]
                advance()
                while let byte = peek {
                    if byte == 0x22 { _ = try string(limit: 0); continue }
                    advance()
                    if byte == 0x7b || byte == 0x5b {
                        guard stack.count < Self.maxDepth else { throw WireFrameError.malformedJSON }
                        stack.append(byte == 0x7b ? 0x7d : 0x5d)
                    } else if byte == 0x7d || byte == 0x5d {
                        guard stack.popLast() == byte else { throw WireFrameError.malformedJSON }
                        if stack.isEmpty { return }
                    }
                }
                throw WireFrameError.malformedJSON
            }
            let start = index
            while let byte = peek, byte != 0x2c, byte != 0x7d,
                  byte != 0x20, byte != 0x09, byte != 0x0a, byte != 0x0d { advance() }
            guard index != start else { throw WireFrameError.malformedJSON }
        }
    }
}
