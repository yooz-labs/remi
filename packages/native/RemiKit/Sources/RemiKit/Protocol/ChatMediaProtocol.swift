import Foundation
import os

/// Single feature gate for the `chat_media` client capability (ADR 0054).
/// Stays off until card I2c2 adds the UI; tests toggle it via the debug seam.
public enum ChatMediaFeature {
    public static let capability = HubCapability.chatMedia.rawValue
    public static let enabled = false

    #if DEBUG
    private static let overrideLock = OSAllocatedUnfairLock<Bool?>(initialState: nil)
    static var isEnabled: Bool { overrideLock.withLock { $0 } ?? enabled }
    static func setTestEnabled(_ value: Bool?) { overrideLock.withLock { $0 = value } }
    #else
    static var isEnabled: Bool { enabled }
    #endif
}

/// Limits of ADR 0054, mirroring `CHAT_MEDIA_LIMITS` in `packages/shared/src/chat-media.ts`.
public enum ChatMediaLimits {
    public static let frameBytes = WireJSON.maxFrameBytes
    public static let itemsBytes = 32_768
    public static let itemsPerFrame = 32
    public static let itemsPerBatch = 64
    public static let refBytes = 200
    public static let imageBytes = 10_485_760
    public static let imageSide = 8_192
    public static let imagePixels = 32_000_000
    public static let chunkBytes = 32_768
    public static let maxSequence = 319
    public static let maxAnnouncedSize = Int(Int32.max)
}

/// The four client requests of ADR 0054. `chat_media_fetch_cancel` has no answer unless malformed.
public enum ChatMediaOperation: String, Sendable, Equatable, CaseIterable {
    case listRequest = "chat_media_list_request"
    case fetchBegin = "chat_media_fetch_begin"
    case fetchRead = "chat_media_fetch_read"
    case fetchCancel = "chat_media_fetch_cancel"
}

public enum ChatMediaRefusalCode: String, Sendable, Equatable, CaseIterable {
    case gone
    case unsupported
    case tooLarge = "too_large"
    case busy
    case expired
    case unavailable
    case malformed

    /// True for refusals that are final for this `ref` on this conversation.
    public var isFinalForRef: Bool {
        switch self {
        case .gone, .unsupported, .tooLarge: true
        case .busy, .expired, .unavailable, .malformed: false
        }
    }
}

public enum ChatMediaOrigin: String, Sendable, Equatable, CaseIterable {
    case person
    case tool
    case agent
}

public enum ChatMediaType: String, Sendable, Equatable, CaseIterable {
    case png = "image/png"
    case jpeg = "image/jpeg"
}

/// `{harness, harnessSessionId}` for a `chat_media_fetch_begin` request.
/// Compares and hashes by exact UTF-8 bytes so distinct spellings never collide.
public struct ChatMediaBinding: Sendable, Equatable, Hashable {
    public let harness: String
    public let harnessSessionId: String

    public init(harness: String, harnessSessionId: String) {
        self.harness = harness
        self.harnessSessionId = harnessSessionId
    }

    public static func == (left: Self, right: Self) -> Bool {
        WireGuards.same(left.harness, right.harness)
            && WireGuards.same(left.harnessSessionId, right.harnessSessionId)
    }

    public func hash(into hasher: inout Hasher) {
        hasher.combine(Data(harness.utf8))
        hasher.combine(Data(harnessSessionId.utf8))
    }

    var json: WireJSON {
        .object(WireObject(members: [
            .init(key: "harness", value: .string(harness)),
            .init(key: "harnessSessionId", value: .string(harnessSessionId)),
        ]))
    }
}

/// One image as announced from history. Nothing here was checked against its bytes.
public struct ChatMediaItem: Sendable, Equatable {
    public let ref: String
    public let entryUuid: String
    public let at: String
    public let origin: ChatMediaOrigin
    public let mediaType: ChatMediaType
    public let byteLength: Int
    public let width: Int?
    public let height: Int?
    public let toolUseId: String?
    public let afterEntryUuid: String?

    public init(
        ref: String,
        entryUuid: String,
        at: String,
        origin: ChatMediaOrigin,
        mediaType: ChatMediaType,
        byteLength: Int,
        width: Int? = nil,
        height: Int? = nil,
        toolUseId: String? = nil,
        afterEntryUuid: String? = nil
    ) {
        self.ref = ref
        self.entryUuid = entryUuid
        self.at = at
        self.origin = origin
        self.mediaType = mediaType
        self.byteLength = byteLength
        self.width = width
        self.height = height
        self.toolUseId = toolUseId
        self.afterEntryUuid = afterEntryUuid
    }

    public static func == (left: Self, right: Self) -> Bool {
        WireGuards.same(left.ref, right.ref)
            && WireGuards.same(left.entryUuid, right.entryUuid)
            && WireGuards.same(left.at, right.at)
            && left.origin == right.origin
            && left.mediaType == right.mediaType
            && left.byteLength == right.byteLength
            && left.width == right.width
            && left.height == right.height
            && sameOptional(left.toolUseId, right.toolUseId)
            && sameOptional(left.afterEntryUuid, right.afterEntryUuid)
    }

    var json: WireJSON {
        var members: [WireObject.Member] = [
            .init(key: "ref", value: .string(ref)),
            .init(key: "entryUuid", value: .string(entryUuid)),
            .init(key: "at", value: .string(at)),
            .init(key: "origin", value: .string(origin.rawValue)),
            .init(key: "mediaType", value: .string(mediaType.rawValue)),
            .init(key: "byteLength", value: .number(Double(byteLength))),
        ]
        if let width { members.append(.init(key: "width", value: .number(Double(width)))) }
        if let height { members.append(.init(key: "height", value: .number(Double(height)))) }
        if let toolUseId { members.append(.init(key: "toolUseId", value: .string(toolUseId))) }
        if let afterEntryUuid { members.append(.init(key: "afterEntryUuid", value: .string(afterEntryUuid))) }
        return .object(WireObject(members: members))
    }
}

public struct ChatMediaItems: Sendable, Equatable {
    public let header: WireHeader
    public let requestId: String?
    public let items: [ChatMediaItem]
    public let final: Bool
    public let more: Bool

    public init(header: WireHeader, requestId: String?, items: [ChatMediaItem], final: Bool, more: Bool) {
        self.header = header
        self.requestId = requestId
        self.items = items
        self.final = final
        self.more = more
    }
}

public struct ChatMediaListRequest: Sendable, Equatable {
    public let header: WireHeader
    public let before: String

    public init(header: WireHeader, before: String) {
        self.header = header
        self.before = before
    }
}

public struct ChatMediaFetchBegin: Sendable, Equatable {
    public let header: WireHeader
    public let binding: ChatMediaBinding
    public let ref: String

    public init(header: WireHeader, binding: ChatMediaBinding, ref: String) {
        self.header = header
        self.binding = binding
        self.ref = ref
    }
}

public struct ChatMediaFetchAccepted: Sendable, Equatable {
    public let header: WireHeader
    public let requestId: String
    public let transferId: String
    public let mediaType: ChatMediaType
    public let byteLength: Int
    public let width: Int
    public let height: Int
    public let digest: String
    public let expiresAt: String

    public init(
        header: WireHeader,
        requestId: String,
        transferId: String,
        mediaType: ChatMediaType,
        byteLength: Int,
        width: Int,
        height: Int,
        digest: String,
        expiresAt: String
    ) {
        self.header = header
        self.requestId = requestId
        self.transferId = transferId
        self.mediaType = mediaType
        self.byteLength = byteLength
        self.width = width
        self.height = height
        self.digest = digest
        self.expiresAt = expiresAt
    }
}

public struct ChatMediaFetchRead: Sendable, Equatable {
    public let header: WireHeader
    public let transferId: String
    public let seq: Int
    public let receivedBytes: Int

    public init(header: WireHeader, transferId: String, seq: Int, receivedBytes: Int) {
        self.header = header
        self.transferId = transferId
        self.seq = seq
        self.receivedBytes = receivedBytes
    }
}

public struct ChatMediaFetchChunk: Sendable, Equatable {
    public let header: WireHeader
    public let requestId: String
    public let transferId: String
    public let seq: Int
    public let data: String

    public init(header: WireHeader, requestId: String, transferId: String, seq: Int, data: String) {
        self.header = header
        self.requestId = requestId
        self.transferId = transferId
        self.seq = seq
        self.data = data
    }

    public var bytes: Data? { WireGuards.decodeBase64URL(data) }
}

public struct ChatMediaFetchCancel: Sendable, Equatable {
    public let header: WireHeader
    public let beginId: String

    public init(header: WireHeader, beginId: String) {
        self.header = header
        self.beginId = beginId
    }
}

public struct ChatMediaRefused: Sendable, Equatable {
    public let header: WireHeader
    public let requestId: String
    public let operation: ChatMediaOperation
    public let code: ChatMediaRefusalCode

    public init(header: WireHeader, requestId: String, operation: ChatMediaOperation, code: ChatMediaRefusalCode) {
        self.header = header
        self.requestId = requestId
        self.operation = operation
        self.code = code
    }
}

/// The eight `chat_media_*` messages (ADR 0054). Structural validity only: a valid shape grants
/// no session, no transfer and no route.
public enum ChatMediaMessage: Sendable, Equatable {
    case items(ChatMediaItems)
    case listRequest(ChatMediaListRequest)
    case fetchBegin(ChatMediaFetchBegin)
    case fetchAccepted(ChatMediaFetchAccepted)
    case fetchRead(ChatMediaFetchRead)
    case fetchChunk(ChatMediaFetchChunk)
    case fetchCancel(ChatMediaFetchCancel)
    case refused(ChatMediaRefused)

    public var isRequest: Bool {
        switch self {
        case .listRequest, .fetchBegin, .fetchRead, .fetchCancel: true
        case .items, .fetchAccepted, .fetchChunk, .refused: false
        }
    }

    public var isResponse: Bool { !isRequest }

    public var header: WireHeader {
        switch self {
        case .items(let m): m.header
        case .listRequest(let m): m.header
        case .fetchBegin(let m): m.header
        case .fetchAccepted(let m): m.header
        case .fetchRead(let m): m.header
        case .fetchChunk(let m): m.header
        case .fetchCancel(let m): m.header
        case .refused(let m): m.header
        }
    }

    public var sessionId: String { header.sessionId }

    public static func isValidRef(_ value: String) -> Bool {
        let bytes = Array(value.utf8)
        guard (1...ChatMediaLimits.refBytes).contains(bytes.count) else { return false }
        return bytes.allSatisfy { byte in
            (0x41...0x5A).contains(byte)
                || (0x61...0x7A).contains(byte)
                || (0x30...0x39).contains(byte)
                || byte == 0x5F
                || byte == 0x2D
        }
    }

    public static func decode(_ data: Data) throws -> ChatMediaMessage {
        let json = try WireJSON.parse(data)
        let message = try decode(json: json)
        if case .items = message, data.count > ChatMediaLimits.itemsBytes {
            throw WireFrameError.oversize
        }
        return message
    }

    public static func decode(_ text: String) throws -> ChatMediaMessage {
        try decode(Data(text.utf8))
    }

    public static func decode(json: WireJSON) throws -> ChatMediaMessage {
        guard let type = wireType(json) else { throw WireFrameError.invalid("type") }
        func fields(_ response: Bool, _ rest: [String]) throws -> WireFields {
            try WireFields(json, keys: wireKeys(response: response, rest))
        }
        func boolField(_ fields: WireFields, _ key: String) throws -> Bool {
            guard case .bool(let flag) = try fields.raw(key) else { throw WireFrameError.invalid(key) }
            return flag
        }
        func refField(_ fields: WireFields, _ key: String) throws -> String {
            let value = try fields.string(key)
            guard isValidRef(value) else { throw WireFrameError.invalid(key) }
            return value
        }

        let transferBytes = 16...16
        let digestBytes = 32...32
        let sequenceRange = 0...ChatMediaLimits.maxSequence
        let sideRange = 1...ChatMediaLimits.imageSide
        let byteRange = 1...ChatMediaLimits.imageBytes

        switch type {
        case "chat_media_items":
            let f = try fields(true, ["items", "final", "more"])
            let requestId: String?
            switch try f.raw("requestId") {
            case .null:
                requestId = nil
            case .string(let value):
                guard WireGuards.isUUID4(value) else { throw WireFrameError.invalid("requestId") }
                requestId = value
            default:
                throw WireFrameError.invalid("requestId")
            }
            guard case .array(let rawItems) = try f.raw("items"),
                  rawItems.count <= ChatMediaLimits.itemsPerFrame
            else { throw WireFrameError.invalid("items") }
            let items = try rawItems.map(decodeItem)
            let isFinal = try boolField(f, "final")
            let hasMore = try boolField(f, "more")
            guard !(hasMore && !isFinal) else { throw WireFrameError.invalid("more") }
            return .items(
                ChatMediaItems(
                    header: try f.header(),
                    requestId: requestId,
                    items: items,
                    final: isFinal,
                    more: hasMore
                )
            )

        case "chat_media_list_request":
            let f = try fields(false, ["before"])
            return .listRequest(
                ChatMediaListRequest(header: try f.header(), before: try refField(f, "before"))
            )

        case "chat_media_fetch_begin":
            let f = try fields(false, ["binding", "ref"])
            let bound = try f.binding("binding", allowed: nil)
            return .fetchBegin(
                ChatMediaFetchBegin(
                    header: try f.header(),
                    binding: ChatMediaBinding(
                        harness: bound.harness.rawValue,
                        harnessSessionId: bound.harnessSessionId
                    ),
                    ref: try refField(f, "ref")
                )
            )

        case "chat_media_fetch_accepted":
            let f = try fields(true, ["transferId", "mediaType", "byteLength", "width", "height", "digest", "expiresAt"])
            let width = try f.integer("width", in: sideRange)
            let height = try f.integer("height", in: sideRange)
            let (pixels, overflow) = width.multipliedReportingOverflow(by: height)
            guard !overflow, pixels <= ChatMediaLimits.imagePixels else {
                throw WireFrameError.invalid("width")
            }
            return .fetchAccepted(
                ChatMediaFetchAccepted(
                    header: try f.header(),
                    requestId: try f.uuid4("requestId"),
                    transferId: try f.encoded("transferId", bytes: transferBytes),
                    mediaType: try f.oneOf("mediaType", ChatMediaType.self),
                    byteLength: try f.integer("byteLength", in: byteRange),
                    width: width,
                    height: height,
                    digest: try f.encoded("digest", bytes: digestBytes),
                    expiresAt: try f.timestamp("expiresAt")
                )
            )

        case "chat_media_fetch_read":
            let f = try fields(false, ["transferId", "seq", "receivedBytes"])
            let seq = try f.integer("seq", in: sequenceRange)
            let received = try f.integer("receivedBytes", in: 0...ChatMediaLimits.imageBytes)
            guard received == seq * ChatMediaLimits.chunkBytes else {
                throw WireFrameError.invalid("receivedBytes")
            }
            return .fetchRead(
                ChatMediaFetchRead(
                    header: try f.header(),
                    transferId: try f.encoded("transferId", bytes: transferBytes),
                    seq: seq,
                    receivedBytes: received
                )
            )

        case "chat_media_fetch_chunk":
            let f = try fields(true, ["transferId", "seq", "data"])
            return .fetchChunk(
                ChatMediaFetchChunk(
                    header: try f.header(),
                    requestId: try f.uuid4("requestId"),
                    transferId: try f.encoded("transferId", bytes: transferBytes),
                    seq: try f.integer("seq", in: sequenceRange),
                    data: try f.encoded("data", bytes: 1...ChatMediaLimits.chunkBytes)
                )
            )

        case "chat_media_fetch_cancel":
            let f = try fields(false, ["beginId"])
            return .fetchCancel(
                ChatMediaFetchCancel(header: try f.header(), beginId: try f.uuid4("beginId"))
            )

        case "chat_media_refused":
            let f = try fields(true, ["operation", "code"])
            return .refused(
                ChatMediaRefused(
                    header: try f.header(),
                    requestId: try f.uuid4("requestId"),
                    operation: try f.oneOf("operation", ChatMediaOperation.self),
                    code: try f.oneOf("code", ChatMediaRefusalCode.self)
                )
            )

        default:
            throw WireFrameError.invalid("type")
        }
    }

    private static func decodeItem(_ value: WireJSON) throws -> ChatMediaItem {
        guard let object = value.objectValue else { throw WireFrameError.invalid("items") }
        let optionalKeys = ["width", "height", "toolUseId", "afterEntryUuid"]
        let presentOptional = optionalKeys.filter { object.value(for: $0) != nil }
        let hasWidth = object.value(for: "width") != nil
        let hasHeight = object.value(for: "height") != nil
        guard hasWidth == hasHeight else { throw WireFrameError.invalid("width") }

        let requiredKeys = ["ref", "entryUuid", "at", "origin", "mediaType", "byteLength"]
        let f = try WireFields(value, keys: requiredKeys + presentOptional)
        let ref = try f.string("ref")
        guard isValidRef(ref) else { throw WireFrameError.invalid("ref") }
        let entryUuid = try f.string("entryUuid")
        guard WireGuards.isHarnessSessionId(entryUuid) else { throw WireFrameError.invalid("entryUuid") }
        let sizeRange = 1...ChatMediaLimits.maxAnnouncedSize
        let width = hasWidth ? try f.integer("width", in: sizeRange) : nil
        let height = hasHeight ? try f.integer("height", in: sizeRange) : nil
        let toolUseId: String?
        if object.value(for: "toolUseId") != nil {
            let value = try f.string("toolUseId")
            guard WireGuards.isHarnessSessionId(value) else { throw WireFrameError.invalid("toolUseId") }
            toolUseId = value
        } else {
            toolUseId = nil
        }
        let afterEntryUuid: String?
        if object.value(for: "afterEntryUuid") != nil {
            let value = try f.string("afterEntryUuid")
            guard WireGuards.isHarnessSessionId(value) else { throw WireFrameError.invalid("afterEntryUuid") }
            afterEntryUuid = value
        } else {
            afterEntryUuid = nil
        }

        return ChatMediaItem(
            ref: ref,
            entryUuid: entryUuid,
            at: try f.timestamp("at"),
            origin: try f.oneOf("origin", ChatMediaOrigin.self),
            mediaType: try f.oneOf("mediaType", ChatMediaType.self),
            byteLength: try f.integer("byteLength", in: sizeRange),
            width: width,
            height: height,
            toolUseId: toolUseId,
            afterEntryUuid: afterEntryUuid
        )
    }

    public var json: WireJSON {
        switch self {
        case .items(let m):
            let members: [WireObject.Member] = [
                .init(key: "type", value: .string("chat_media_items")),
                .init(key: "id", value: .string(m.header.id)),
                .init(key: "timestamp", value: .string(m.header.timestamp)),
                .init(key: "sessionId", value: .string(m.header.sessionId)),
                .init(key: "requestId", value: m.requestId.map(WireJSON.string) ?? .null),
                .init(key: "items", value: .array(m.items.map(\.json))),
                .init(key: "final", value: .bool(m.final)),
                .init(key: "more", value: .bool(m.more)),
            ]
            return .object(WireObject(members: members))
        case .listRequest(let m):
            return wireObject(
                type: "chat_media_list_request",
                header: m.header,
                [("before", .string(m.before))]
            )
        case .fetchBegin(let m):
            return wireObject(
                type: "chat_media_fetch_begin",
                header: m.header,
                [("binding", m.binding.json), ("ref", .string(m.ref))]
            )
        case .fetchAccepted(let m):
            return wireObject(
                type: "chat_media_fetch_accepted",
                header: m.header,
                requestId: m.requestId,
                [
                    ("transferId", .string(m.transferId)),
                    ("mediaType", .string(m.mediaType.rawValue)),
                    ("byteLength", .number(Double(m.byteLength))),
                    ("width", .number(Double(m.width))),
                    ("height", .number(Double(m.height))),
                    ("digest", .string(m.digest)),
                    ("expiresAt", .string(m.expiresAt)),
                ]
            )
        case .fetchRead(let m):
            return wireObject(
                type: "chat_media_fetch_read",
                header: m.header,
                [
                    ("transferId", .string(m.transferId)),
                    ("seq", .number(Double(m.seq))),
                    ("receivedBytes", .number(Double(m.receivedBytes))),
                ]
            )
        case .fetchChunk(let m):
            return wireObject(
                type: "chat_media_fetch_chunk",
                header: m.header,
                requestId: m.requestId,
                [
                    ("transferId", .string(m.transferId)),
                    ("seq", .number(Double(m.seq))),
                    ("data", .string(m.data)),
                ]
            )
        case .fetchCancel(let m):
            return wireObject(
                type: "chat_media_fetch_cancel",
                header: m.header,
                [("beginId", .string(m.beginId))]
            )
        case .refused(let m):
            return wireObject(
                type: "chat_media_refused",
                header: m.header,
                requestId: m.requestId,
                [
                    ("operation", .string(m.operation.rawValue)),
                    ("code", .string(m.code.rawValue)),
                ]
            )
        }
    }

    /// Encodes and re-validates through the strict decoder. Throws a payload-free error on failure.
    public func encodedFrame() throws -> String {
        let text = json.serialized()
        guard let decoded = try? Self.decode(Data(text.utf8)), decoded == self else {
            throw WireFrameError.invalid("chat_media")
        }
        return text
    }
}

private func sameOptional(_ left: String?, _ right: String?) -> Bool {
    switch (left, right) {
    case (nil, nil): true
    case let (a?, b?): WireGuards.same(a, b)
    default: false
    }
}
