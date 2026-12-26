import Foundation

public enum StructuredChatRefusal: String, Sendable, Equatable, CaseIterable {
    case malformed, unavailable, busy, conflict, sequence, unsupported
    case bindingChanged = "binding_changed"
    case promptUp = "prompt_up"
}

public enum StructuredChatUncertainty: String, Sendable, Equatable, CaseIterable {
    case deliveryUnknown = "delivery_unknown"
    case receiptExpired = "receipt_expired"
    case conflict
}

public enum StructuredChatMethod: String, Sendable, Equatable, CaseIterable {
    case start = "turn/start"
    case steer = "turn/steer"
}

public enum StructuredChatOutcome: Sendable, Equatable {
    case accepted(method: StructuredChatMethod, turnID: String)
    case refused(StructuredChatRefusal)
    case uncertain(StructuredChatUncertainty)
}

public struct StructuredChatRequest: Sendable {
    public let header: WireHeader
    public let sequence: UInt32
    public let threadID: String
    public let content: String
}

public struct StructuredChatResult: Sendable, Equatable {
    public let header: WireHeader
    public let sequence: UInt32
    public let requestID: String
    public let outcome: StructuredChatOutcome
}

public enum StructuredChatFrame: Sendable {
    case request(StructuredChatRequest)
    case result(StructuredChatResult)

    public static let textBytes = 16_384
    public static let frameBytes = 131_072
    static let requestType = "chat_submit_request"
    static let resultType = "chat_submit_result"

    public static func validText(_ text: String) -> Bool {
        text.utf8.count <= textBytes && !text.utf8.contains(0) && hasVisibleText(text)
    }

    /// Whether anything is left after an ECMAScript trim.
    static func hasVisibleText(_ text: String) -> Bool {
        // That trim includes a BOM but excludes NEL (U+0085). Keep all original bytes.
        text.unicodeScalars.contains { scalar in
            switch scalar.value {
            case 0x09...0x0D, 0x20, 0xA0, 0x1680, 0x2000...0x200A,
                 0x2028, 0x2029, 0x202F, 0x205F, 0x3000, 0xFEFF:
                false
            default:
                true
            }
        }
    }

    public static func decode(_ data: Data) throws -> Self {
        let value = try WireJSON.parse(data, maxBytes: frameBytes, maxNodes: 512)
        switch wireType(value) {
        case requestType:
            let fields = try WireFields(value, keys: wireKeys(response: false, ["seq", "binding", "content"]))
            let binding = try WireFields(fields.raw("binding"), keys: ["harness", "harnessSessionId"])
            let content = try fields.string("content")
            guard try binding.string("harness") == LegacyComposer.structuredHarness, validText(content) else {
                throw WireFrameError.invalid("structured_chat")
            }
            return .request(.init(header: try fields.header(), sequence: try sequence(fields),
                                  threadID: try binding.uuid("harnessSessionId"), content: content))
        case resultType:
            return .result(try decodeResult(value))
        default:
            throw WireFrameError.invalid("structured_chat")
        }
    }

    private static func sequence(_ fields: WireFields) throws -> UInt32 {
        UInt32(try fields.integer("seq", in: 1...Int(UInt32.max)))
    }

    private static func decodeResult(_ value: WireJSON) throws -> StructuredChatResult {
        let keys = wireKeys(response: true, ["seq", "outcome"])
        let fields: WireFields
        let outcome: StructuredChatOutcome
        switch value.objectValue?.value(for: "outcome") {
        case .string("accepted"):
            fields = try WireFields(value, keys: keys + ["method", "turnId"])
            outcome = try .accepted(method: fields.oneOf("method", StructuredChatMethod.self),
                                    turnID: fields.uuid("turnId"))
        case .string("refused"):
            fields = try WireFields(value, keys: keys + ["code"])
            outcome = try .refused(fields.oneOf("code", StructuredChatRefusal.self))
        case .string("uncertain"):
            fields = try WireFields(value, keys: keys + ["code"])
            outcome = try .uncertain(fields.oneOf("code", StructuredChatUncertainty.self))
        default:
            throw WireFrameError.invalid("structured_chat")
        }
        return try .init(header: fields.header(), sequence: sequence(fields),
                         requestID: fields.uuid4("requestId"), outcome: outcome)
    }

    public func encode() throws -> String {
        let value: WireJSON
        switch self {
        case .request(let request):
            guard Self.validText(request.content) else { throw WireFrameError.invalid("structured_chat") }
            let binding = WireJSON.object(WireObject(members: [
                .init(key: "harness", value: .string(LegacyComposer.structuredHarness)),
                .init(key: "harnessSessionId", value: .string(request.threadID)),
            ]))
            value = wireObject(type: Self.requestType, header: request.header, [
                ("seq", .number(Double(request.sequence))), ("binding", binding), ("content", .string(request.content)),
            ])
        case .result(let result):
            let fields: [(String, WireJSON)]
            switch result.outcome {
            case .accepted(let method, let turnID):
                fields = [("outcome", .string("accepted")), ("method", .string(method.rawValue)), ("turnId", .string(turnID))]
            case .refused(let code):
                fields = [("outcome", .string("refused")), ("code", .string(code.rawValue))]
            case .uncertain(let code):
                fields = [("outcome", .string("uncertain")), ("code", .string(code.rawValue))]
            }
            value = wireObject(type: Self.resultType, header: result.header, requestId: result.requestID,
                               [("seq", .number(Double(result.sequence)))] + fields)
        }
        let frame = value.serialized()
        _ = try Self.decode(Data(frame.utf8))
        return frame
    }
}

/// Readiness from the authenticated child Hello, refreshed by that route's live census.
/// The thread is optional while the writer is available but the harness is still binding.
public struct StructuredChatAttachment: Sendable, Equatable {
    public let hello: HubSupportAck
    public let harness: String?
    public let acceptsTypedChat: Bool?
    public let chatMode: SessionChatMode?
    public let attachState: String?
    public private(set) var threadID: String?
    public private(set) var attached: Bool

    init(_ acknowledgment: HelloAckMessage) {
        hello = HubSupportAck(acknowledgment)
        harness = acknowledgment.harness
        acceptsTypedChat = acknowledgment.acceptsTypedChat
        chatMode = acknowledgment.chatMode
        attachState = acknowledgment.attachState
        threadID = acknowledgment.harnessSessionId
        attached = acknowledgment.attachState == "attached"
    }

    var supportsChat: Bool {
        attached && harness == LegacyComposer.structuredHarness && HubSupport.check(hello, needs: [.structuredChat]).isSupported
    }

    var boundThread: String? {
        guard supportsChat, let threadID, WireGuards.isUUID(threadID) else { return nil }
        return threadID
    }

    mutating func update(from session: DiscoverableSession?) {
        guard let session, session.source == "daemon", session.harness == LegacyComposer.structuredHarness, session.canAttach != false else {
            attached = false
            threadID = nil
            return
        }
        threadID = session.harnessSessionId
    }
}
