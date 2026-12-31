import Foundation

/// Limits of ADR 0047, mirroring `TERMINAL_VIEW_LIMITS` in `packages/shared/src/terminal-view.ts`.
public enum TerminalViewLimits {
    public static let frameBytes = WireJSON.maxFrameBytes
    public static let textBytes = 32_768
    public static let cellBytes = 64
    public static let minimumColumns = 2
    public static let columns = 240
    public static let rows = 60
    public static let bindingBytes = WireGuards.bindingBytes
    public static let inputBytes = 256
}

/// What a refused request was asking for.
public enum TerminalViewOperation: String, Sendable, Equatable, CaseIterable {
    case open = "session_terminal_open"
    case read = "session_terminal_read"
    case readStyled = "session_terminal_read_styled"
    case readHistory = "session_terminal_read_history"
    case input = "session_terminal_input"
    case close = "session_terminal_close"
}

public enum TerminalViewRefusalCode: String, Sendable, Equatable, CaseIterable {
    case malformed
    case unavailable
    case busy
    case expired
    case bindingChanged = "binding_changed"
    case unsupportedScreen = "unsupported_screen"
}

/// Client to daemon: start a terminal view of the attached session (defaults to read-only;
/// bounded `session_terminal_input` is permitted when `terminal_input` is advertised, no resize).
public struct SessionTerminalOpen: Sendable, Equatable {
    public let header: WireHeader
    public let binding: AttachedBinding

    public init(header: WireHeader, binding: AttachedBinding) {
        self.header = header
        self.binding = binding
    }
}

/// Daemon to client: the view exists. Syntax grants no ownership or lease.
public struct SessionTerminalOpened: Sendable, Equatable {
    public let header: WireHeader
    public let requestId: String
    /// 16 random bytes, canonical unpadded base64url (22 characters).
    public let viewId: String
    public let expiresAt: String

    public init(header: WireHeader, requestId: String, viewId: String, expiresAt: String) {
        self.header = header
        self.requestId = requestId
        self.viewId = viewId
        self.expiresAt = expiresAt
    }
}

/// Client to daemon: `afterRevision` is nil for a first read.
public struct SessionTerminalRead: Sendable, Equatable {
    public let header: WireHeader
    public let viewId: String
    public let afterRevision: Int?

    public init(header: WireHeader, viewId: String, afterRevision: Int?) {
        self.header = header
        self.viewId = viewId
        self.afterRevision = afterRevision
    }
}

public struct SessionTerminalReadHistory: Sendable, Equatable {
    public let header: WireHeader
    public let viewId: String
    public let position: TerminalHistoryPosition

    public init(header: WireHeader, viewId: String, position: TerminalHistoryPosition) {
        self.header = header
        self.viewId = viewId
        self.position = position
    }
}

public struct SessionTerminalHistoryPage: Sendable, Equatable {
    public let header: WireHeader
    public let requestId: String
    public let viewId: String
    public let position: TerminalHistoryPosition
    public let start: Int
    public let columns: Int
    public let earlier: Bool
    public let expired: Bool
    public let lines: [TerminalPictureRow]
}

/// Zero-based cursor position inside the snapshot's geometry.
public struct TerminalCursor: Sendable, Equatable {
    public let row: Int
    public let column: Int

    public init(row: Int, column: Int) {
        self.row = row
        self.column = column
    }
}

/// A complete replacement screen: exactly `rows` lines of inert text.
public struct SessionTerminalSnapshot: Sendable, Equatable {
    public let header: WireHeader
    public let requestId: String
    public let viewId: String
    public let revision: Int
    public let columns: Int
    public let rows: Int
    public let lines: [String]
    public let styledLines: [TerminalPictureRow]?
    public let history: TerminalHistoryPosition?
    /// Nil when the cursor is hidden.
    public let cursor: TerminalCursor?

    public init(
        header: WireHeader, requestId: String, viewId: String, revision: Int, columns: Int, rows: Int,
        lines: [String], cursor: TerminalCursor?, styledLines: [TerminalPictureRow]? = nil,
        history: TerminalHistoryPosition? = nil
    ) {
        self.header = header
        self.requestId = requestId
        self.viewId = viewId
        self.revision = revision
        self.columns = columns
        self.rows = rows
        self.lines = lines
        self.styledLines = styledLines
        self.history = history
        self.cursor = cursor
    }
}

public struct SessionTerminalUnchanged: Sendable, Equatable {
    public let header: WireHeader
    public let requestId: String
    public let viewId: String
    public let revision: Int

    public init(header: WireHeader, requestId: String, viewId: String, revision: Int) {
        self.header = header
        self.requestId = requestId
        self.viewId = viewId
        self.revision = revision
    }
}

public struct SessionTerminalClose: Sendable, Equatable {
    public let header: WireHeader
    public let viewId: String

    public init(header: WireHeader, viewId: String) {
        self.header = header
        self.viewId = viewId
    }
}

public struct SessionTerminalClosed: Sendable, Equatable {
    public let header: WireHeader
    public let requestId: String
    public let viewId: String

    public init(header: WireHeader, requestId: String, viewId: String) {
        self.header = header
        self.requestId = requestId
        self.viewId = viewId
    }
}

/// Client to daemon: bounded UTF-8 keystrokes for the active terminal view.
public struct SessionTerminalInput: Sendable, Equatable {
    public let header: WireHeader
    public let viewId: String
    /// Canonical unpadded base64url encoding 1...256 valid UTF-8 bytes with no NUL or C1 controls.
    public let data: String

    public init(header: WireHeader, viewId: String, data: String) {
        self.header = header
        self.viewId = viewId
        self.data = data
    }

    /// Encodes bounded UTF-8 bytes into canonical unpadded base64url, returning nil when invalid.
    public static func encodeInputData(_ bytes: Data) -> String? {
        guard isValidInputBytes(bytes) else { return nil }
        return WireGuards.encodeBase64URL(bytes)
    }

    /// Decodes and validates canonical unpadded base64url terminal input bytes.
    public static func decodeInputData(_ encoded: String) -> Data? {
        let maxEncoded = (TerminalViewLimits.inputBytes * 4 + 2) / 3
        guard !encoded.isEmpty, encoded.utf8.count <= maxEncoded,
              let bytes = WireGuards.decodeBase64URL(encoded),
              isValidInputBytes(bytes)
        else { return nil }
        return bytes
    }

    static func isValidInputBytes(_ bytes: Data) -> Bool {
        guard (1...TerminalViewLimits.inputBytes).contains(bytes.count) else { return false }
        let raw = [UInt8](bytes)
        if raw.contains(0x00) { return false }
        guard let text = String(validating: raw, as: UTF8.self) else { return false }
        return !text.unicodeScalars.contains { (0x80...0x9F).contains($0.value) }
    }
}

/// Daemon to client: the host accepted `acceptedBytes` of input for the active view.
public struct SessionTerminalInputResult: Sendable, Equatable {
    public let header: WireHeader
    public let requestId: String
    public let viewId: String
    public let acceptedBytes: Int

    public init(header: WireHeader, requestId: String, viewId: String, acceptedBytes: Int) {
        self.header = header
        self.requestId = requestId
        self.viewId = viewId
        self.acceptedBytes = acceptedBytes
    }
}

/// A short correlated refusal; it carries no path, content or diagnostic.
public struct SessionTerminalRefused: Sendable, Equatable {
    public let header: WireHeader
    public let requestId: String
    public let operation: TerminalViewOperation
    public let code: TerminalViewRefusalCode

    public init(header: WireHeader, requestId: String, operation: TerminalViewOperation, code: TerminalViewRefusalCode) {
        self.header = header
        self.requestId = requestId
        self.operation = operation
        self.code = code
    }
}

/// The fourteen `session_terminal_*` messages (ADR 0047). Structural validity only: a valid frame
/// grants no authority, lease or revision freshness, and direct use still requires signed WSS,
/// Tailscale or loopback admission, child route ownership and opt-in `[daemon.panes].terminal_view`.
public enum TerminalViewMessage: Sendable, Equatable {
    case open(SessionTerminalOpen)
    case opened(SessionTerminalOpened)
    case read(SessionTerminalRead)
    case snapshot(SessionTerminalSnapshot)
    case readStyled(SessionTerminalRead)
    case styledSnapshot(SessionTerminalSnapshot)
    case readHistory(SessionTerminalReadHistory)
    case historyPage(SessionTerminalHistoryPage)
    case unchanged(SessionTerminalUnchanged)
    case input(SessionTerminalInput)
    case inputResult(SessionTerminalInputResult)
    case close(SessionTerminalClose)
    case closed(SessionTerminalClosed)
    case refused(SessionTerminalRefused)

    /// Strict decode of the original received bytes. Throws a payload-free `WireFrameError`.
    public static func decode(_ data: Data) throws -> TerminalViewMessage {
        try decode(json: try WireJSON.parse(data))
    }

    public static func decode(_ text: String) throws -> TerminalViewMessage {
        try decode(Data(text.utf8))
    }

    public static func decode(json: WireJSON) throws -> TerminalViewMessage {
        guard let type = wireType(json) else { throw WireFrameError.invalid("type") }
        func fields(_ response: Bool, _ rest: [String]) throws -> WireFields {
            try WireFields(json, keys: wireKeys(response: response, rest))
        }
        switch type {
        case "session_terminal_open":
            let f = try fields(false, ["binding"])
            return .open(SessionTerminalOpen(header: try f.header(), binding: try f.binding("binding", allowed: AttachedHarness.terminalView)))
        case "session_terminal_opened":
            let f = try fields(true, ["viewId", "expiresAt"])
            return .opened(
                SessionTerminalOpened(
                    header: try f.header(), requestId: try f.uuid4("requestId"),
                    viewId: try f.encoded("viewId", bytes: 16...16), expiresAt: try f.timestamp("expiresAt")))
        case "session_terminal_read", "session_terminal_read_styled":
            let f = try fields(false, ["viewId", "afterRevision"])
            let after = try f.raw("afterRevision")
            let message = SessionTerminalRead(
                header: try f.header(), viewId: try f.encoded("viewId", bytes: 16...16),
                afterRevision: after == .null
                    ? nil : try WireFields.integer(after, key: "afterRevision", in: 0...Self.maxSafeInteger))
            return type == "session_terminal_read" ? .read(message) : .readStyled(message)
        case "session_terminal_read_history":
            let f = try fields(false, ["viewId", "position"])
            return .readHistory(SessionTerminalReadHistory(
                header: try f.header(), viewId: try f.encoded("viewId", bytes: 16...16),
                position: try TerminalHistoryPosition(f.raw("position"))))
        case "session_terminal_close":
            let f = try fields(false, ["viewId"])
            return .close(SessionTerminalClose(header: try f.header(), viewId: try f.encoded("viewId", bytes: 16...16)))
        case "session_terminal_closed":
            let f = try fields(true, ["viewId"])
            return .closed(
                SessionTerminalClosed(
                    header: try f.header(), requestId: try f.uuid4("requestId"),
                    viewId: try f.encoded("viewId", bytes: 16...16)))
        case "session_terminal_input":
            let f = try fields(false, ["viewId", "data"])
            let data = try f.string("data")
            guard SessionTerminalInput.decodeInputData(data) != nil else {
                throw WireFrameError.invalid("data")
            }
            return .input(
                SessionTerminalInput(
                    header: try f.header(), viewId: try f.encoded("viewId", bytes: 16...16), data: data))
        case "session_terminal_input_result":
            let f = try fields(true, ["viewId", "acceptedBytes"])
            return .inputResult(
                SessionTerminalInputResult(
                    header: try f.header(), requestId: try f.uuid4("requestId"),
                    viewId: try f.encoded("viewId", bytes: 16...16),
                    acceptedBytes: try f.integer("acceptedBytes", in: 1...TerminalViewLimits.inputBytes)))
        case "session_terminal_unchanged":
            let f = try fields(true, ["viewId", "revision"])
            return .unchanged(
                SessionTerminalUnchanged(
                    header: try f.header(), requestId: try f.uuid4("requestId"),
                    viewId: try f.encoded("viewId", bytes: 16...16),
                    revision: try f.integer("revision", in: 0...Self.maxSafeInteger)))
        case "session_terminal_refused":
            let f = try fields(true, ["operation", "code"])
            return .refused(
                SessionTerminalRefused(
                    header: try f.header(), requestId: try f.uuid4("requestId"),
                    operation: try f.oneOf("operation", TerminalViewOperation.self),
                    code: try f.oneOf("code", TerminalViewRefusalCode.self)))
        case "session_terminal_snapshot":
            return .snapshot(try decodeSnapshot(json, styled: false))
        case "session_terminal_styled_snapshot":
            return .styledSnapshot(try decodeSnapshot(json, styled: true))
        case "session_terminal_history_page":
            return .historyPage(try decodeHistoryPage(json))
        default:
            throw WireFrameError.invalid("type")
        }
    }

    static let maxSafeInteger = 9_007_199_254_740_991

    private static func decodeHistoryPage(_ json: WireJSON) throws -> SessionTerminalHistoryPage {
        let f = try WireFields(json, keys: wireKeys(response: true,
            ["viewId", "position", "start", "columns", "earlier", "expired", "lines"]))
        let position = try TerminalHistoryPosition(f.raw("position"))
        let start = try f.integer("start", in: 0...Self.maxSafeInteger)
        let columns = try f.integer("columns", in: TerminalViewLimits.minimumColumns...TerminalViewLimits.columns)
        guard case .array(let items) = try f.raw("lines"), items.count <= 30,
              case .bool(let earlier) = try f.raw("earlier"), case .bool(let expired) = try f.raw("expired")
        else { throw WireFrameError.invalid("history page") }
        let atEnd = items.isEmpty && expired ? start == 0 && !earlier : start + items.count == position.before
        guard atEnd, !earlier || (!items.isEmpty && start > 0 && !expired)
        else { throw WireFrameError.invalid("history position") }
        return SessionTerminalHistoryPage(
            header: try f.header(), requestId: try f.uuid4("requestId"),
            viewId: try f.encoded("viewId", bytes: 16...16), position: position, start: start,
            columns: columns, earlier: earlier, expired: expired, lines: try pictureRows(items, columns: columns))
    }

    private static func pictureRows(_ items: [WireJSON], columns: Int) throws -> [TerminalPictureRow] {
        var bytes = 0
        return try items.map { item in
            let line = try TerminalPictureRow(item, columns: columns)
            bytes += line.text.utf8.count
            guard bytes <= TerminalViewLimits.textBytes else { throw WireFrameError.invalid("lines") }
            return line
        }
    }

    private static func decodeSnapshot(_ json: WireJSON, styled: Bool) throws -> SessionTerminalSnapshot {
        let f = try WireFields(
            json, keys: wireKeys(response: true,
                ["viewId", "revision", "columns", "rows", "lines", "cursor"] + (styled ? ["history"] : [])))
        let columns = try f.integer("columns", in: TerminalViewLimits.minimumColumns...TerminalViewLimits.columns)
        let rows = try f.integer("rows", in: 1...TerminalViewLimits.rows)
        guard case .array(let items) = try f.raw("lines"), items.count == rows else {
            throw WireFrameError.invalid("lines")
        }
        var lines: [String] = []
        var total = 0
        let picture = styled ? try pictureRows(items, columns: columns) : nil
        if let picture { lines = picture.map(\.text) }
        for item in styled ? [] : items {
            guard case .string(let line) = item, !Self.containsUnsafeScreenText(line) else {
                throw WireFrameError.invalid("lines")
            }
            // A cell-storage upper bound, not a font or display-width calculation.
            let bytes = line.utf8.count
            total += bytes
            guard bytes <= columns * TerminalViewLimits.cellBytes, total <= TerminalViewLimits.textBytes else {
                throw WireFrameError.invalid("lines")
            }
            lines.append(line)
        }
        var cursor: TerminalCursor?
        let rawCursor = try f.raw("cursor")
        if rawCursor != .null {
            let c = try WireFields(rawCursor, keys: ["row", "column"])
            cursor = TerminalCursor(
                row: try c.integer("row", in: 0...(rows - 1)), column: try c.integer("column", in: 0...(columns - 1)))
        }
        return SessionTerminalSnapshot(
            header: try f.header(), requestId: try f.uuid4("requestId"),
            viewId: try f.encoded("viewId", bytes: 16...16),
            revision: try f.integer("revision", in: 0...maxSafeInteger), columns: columns, rows: rows, lines: lines,
            cursor: cursor, styledLines: picture,
            history: styled ? try TerminalHistoryPosition(f.raw("history")) : nil)
    }

    /// Screen text is inert: no C0/C1/escape controls, row separators, bidi display controls or
    /// zero-width joiner.
    static func containsUnsafeScreenText(_ line: String) -> Bool {
        line.unicodeScalars.contains { scalar in
            switch scalar.value {
            case 0x00...0x1F, 0x7F...0x9F, 0x061C, 0x200D, 0x200E...0x200F, 0x2028...0x202E, 0x2066...0x2069:
                true
            default: false
            }
        }
    }

    public var json: WireJSON {
        func view(_ id: String) -> WireJSON { .string(id) }
        switch self {
        case .open(let m):
            return wireObject(type: "session_terminal_open", header: m.header, [("binding", m.binding.json)])
        case .opened(let m):
            return wireObject(
                type: "session_terminal_opened", header: m.header, requestId: m.requestId,
                [("viewId", view(m.viewId)), ("expiresAt", .string(m.expiresAt))])
        case .read(let m), .readStyled(let m):
            let type = if case .readStyled = self { "session_terminal_read_styled" } else { "session_terminal_read" }
            return wireObject(
                type: type, header: m.header,
                [("viewId", view(m.viewId)), ("afterRevision", m.afterRevision.map { .number(Double($0)) } ?? .null)])
        case .readHistory(let m):
            return wireObject(type: "session_terminal_read_history", header: m.header,
                [("viewId", view(m.viewId)), ("position", m.position.json)])
        case .historyPage(let m):
            return wireObject(type: "session_terminal_history_page", header: m.header, requestId: m.requestId, [
                ("viewId", view(m.viewId)), ("position", m.position.json), ("start", .number(Double(m.start))),
                ("columns", .number(Double(m.columns))), ("earlier", .bool(m.earlier)),
                ("expired", .bool(m.expired)), ("lines", .array(m.lines.map(\.json))),
            ])
        case .snapshot(let m), .styledSnapshot(let m):
            let type = if case .styledSnapshot = self { "session_terminal_styled_snapshot" } else { "session_terminal_snapshot" }
            let history: [(String, WireJSON)] = m.history.map { [("history", $0.json)] } ?? []
            return wireObject(
                type: type, header: m.header, requestId: m.requestId,
                [
                    ("viewId", view(m.viewId)), ("revision", .number(Double(m.revision))),
                    ("columns", .number(Double(m.columns))), ("rows", .number(Double(m.rows))),
                    ("lines", .array(m.styledLines?.map(\.json) ?? m.lines.map { .string($0) })),
                    (
                        "cursor",
                        m.cursor.map {
                            .object(
                                WireObject(members: [
                                    .init(key: "row", value: .number(Double($0.row))),
                                    .init(key: "column", value: .number(Double($0.column))),
                                ]))
                        } ?? .null
                    ),
                ] + history)
        case .unchanged(let m):
            return wireObject(
                type: "session_terminal_unchanged", header: m.header, requestId: m.requestId,
                [("viewId", view(m.viewId)), ("revision", .number(Double(m.revision)))])
        case .input(let m):
            return wireObject(
                type: "session_terminal_input", header: m.header,
                [("viewId", view(m.viewId)), ("data", .string(m.data))])
        case .inputResult(let m):
            return wireObject(
                type: "session_terminal_input_result", header: m.header, requestId: m.requestId,
                [("viewId", view(m.viewId)), ("acceptedBytes", .number(Double(m.acceptedBytes)))])
        case .close(let m):
            return wireObject(type: "session_terminal_close", header: m.header, [("viewId", view(m.viewId))])
        case .closed(let m):
            return wireObject(
                type: "session_terminal_closed", header: m.header, requestId: m.requestId, [("viewId", view(m.viewId))])
        case .refused(let m):
            return wireObject(
                type: "session_terminal_refused", header: m.header, requestId: m.requestId,
                [("operation", .string(m.operation.rawValue)), ("code", .string(m.code.rawValue))])
        }
    }

    /// The frame text, or `WireFrameError.invalid("frame")` when this value would not survive the strict decoder.
    ///
    /// The round-trip check uses `==`, which compares `String` by canonical equivalence, so it
    /// proves shape, not scalar identity: never use `==` on these models to compare identifiers
    /// (use `WireGuards.same`, which compares UTF-8 bytes).
    public func encodedFrame() throws -> String {
        let text = json.serialized()
        guard let decoded = try? Self.decode(text), decoded == self else { throw WireFrameError.invalid("frame") }
        return text
    }
}
