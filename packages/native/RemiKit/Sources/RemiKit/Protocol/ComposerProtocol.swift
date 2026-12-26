import Foundation

/// The composer contract (ADR 0053): one strict request and result for a message to any harness.
/// Swift counterpart of `packages/shared/src/composer.ts`; both run `fixtures/composer/vectors.json`.
/// A valid shape grants no authority and sends nothing.
public enum ComposerDelivery: String, Sendable, Equatable, CaseIterable {
    case started, steered
    /// Provisional: exactly one later result with the same request id and sequence settles it.
    case queued
    case ptySubmitted = "pty_submitted"
}

/// Nothing was written. The list is closed: a new code needs a new capability.
public enum ComposerRefusal: String, Sendable, Equatable, CaseIterable {
    case malformed, unavailable, starting, busy, conflict, sequence, unsupported
    case bindingChanged = "binding_changed"
    case promptUp = "prompt_up"
    case tuiBusy = "tui_busy"
    case queueFull = "queue_full"
    case queueExpired = "queue_expired"
    case attachmentUnavailable = "attachment_unavailable"
    case shellText = "shell_text"
}

/// Something may have been written. Closed, like the list above.
public enum ComposerUncertainty: String, Sendable, Equatable, CaseIterable {
    case deliveryUnknown = "delivery_unknown"
    case partialInput = "partial_input"
    case receiptExpired = "receipt_expired"
    case conflict
}

public enum ComposerOutcome: Sendable, Equatable {
    case accepted(ComposerDelivery, turnID: String?)
    case refused(ComposerRefusal)
    case uncertain(ComposerUncertainty)
}

public struct ComposerBinding: Sendable, Equatable {
    /// An open set, so that a new harness needs no change here.
    public let harness: String
    /// The harness's own id of its conversation, compared exactly. Nil only while it has none.
    public let harnessSessionID: String?

    public init(harness: String, harnessSessionID: String?) {
        self.harness = harness
        self.harnessSessionID = harnessSessionID
    }

    /// Byte for byte, as the daemon compares them. Swift's own `==` takes two spellings of one
    /// character for the same text, and those are two conversations.
    public static func == (left: Self, right: Self) -> Bool {
        guard WireGuards.same(left.harness, right.harness) else { return false }
        switch (left.harnessSessionID, right.harnessSessionID) {
        case (nil, nil): return true
        case let (one?, other?): return WireGuards.same(one, other)
        default: return false
        }
    }
}

public enum ComposerModelSelectionMode: String, Sendable {
    case relay, thread, message
}

public struct ComposerModelSelection: Sendable, Equatable {
    public let model: String
    public let effort: String?

    public init(model: String, effort: String? = nil) {
        self.model = model
        self.effort = effort
    }

    public static func == (lhs: Self, rhs: Self) -> Bool {
        guard WireGuards.same(lhs.model, rhs.model) else { return false }
        switch (lhs.effort, rhs.effort) {
        case (nil, nil): return true
        case let (one?, other?): return WireGuards.same(one, other)
        default: return false
        }
    }
}

public struct ComposerRequest: Sendable {
    public let header: WireHeader
    public let sequence: UInt32
    public let binding: ComposerBinding
    /// May be blank only with attachments.
    public let content: String
    /// Artifact ids from `image_upload_result`: 1 to 4, all different. Nil without images.
    public let attachments: [String]?
    public let modelSelection: ComposerModelSelection?

    public init(
        header: WireHeader, sequence: UInt32, binding: ComposerBinding, content: String,
        attachments: [String]? = nil, modelSelection: ComposerModelSelection? = nil
    ) {
        self.header = header
        self.sequence = sequence
        self.binding = binding
        self.content = content
        self.attachments = attachments
        self.modelSelection = modelSelection
    }
}

public struct ComposerResult: Sendable, Equatable {
    public let header: WireHeader
    public let sequence: UInt32
    public let requestID: String
    public let outcome: ComposerOutcome
    public let observedModelSelection: ComposerModelSelection?

    init(header: WireHeader, sequence: UInt32, requestID: String, outcome: ComposerOutcome,
         observedModelSelection: ComposerModelSelection? = nil) {
        self.header = header
        self.sequence = sequence
        self.requestID = requestID
        self.outcome = outcome
        self.observedModelSelection = observedModelSelection
    }
}

public enum ComposerFrame: Sendable {
    case request(ComposerRequest)
    case result(ComposerResult)

    public static let capability = HubCapability.unifiedComposer.rawValue
    public static let textBytes = StructuredChatFrame.textBytes
    public static let frameBytes = StructuredChatFrame.frameBytes
    public static let maxAttachments = 4
    static let requestType = "composer_submit_request"
    static let resultType = "composer_submit_result"
    private static let malformed = WireFrameError.invalid("composer")

    public static func validText(_ text: String, hasAttachments: Bool) -> Bool {
        if StructuredChatFrame.validText(text) { return true }
        return hasAttachments && text.utf8.count <= textBytes && !text.utf8.contains(0)
    }

    public static func decode(_ data: Data) throws -> Self {
        let value = try WireJSON.parse(data, maxBytes: frameBytes, maxNodes: 512)
        switch wireType(value) {
        case requestType: return .request(try decodeRequest(value))
        case resultType: return .result(try decodeResult(value))
        default: throw malformed
        }
    }

    private static func has(_ key: String, in value: WireJSON) -> Bool {
        value.objectValue?.value(for: key) != nil
    }

    private static func sequence(_ fields: WireFields) throws -> UInt32 {
        UInt32(try fields.integer("seq", in: 1...Int(UInt32.max)))
    }

    private static func opaque(_ text: String) throws -> String {
        guard WireGuards.isHarnessSessionId(text) else { throw malformed }
        return text
    }

    private static func decodeRequest(_ value: WireJSON) throws -> ComposerRequest {
        let withAttachments = has("attachments", in: value)
        let withModel = has("modelSelection", in: value)
        let fields = try WireFields(value, keys: wireKeys(
            response: false, ["seq", "binding", "content"] + (withAttachments ? ["attachments"] : [])
                + (withModel ? ["modelSelection"] : [])))
        let binding = try WireFields(fields.raw("binding"), keys: ["harness", "harnessSessionId"])
        let harness = try binding.string("harness")
        let content = try fields.string("content")
        guard WireGuards.isHarnessName(harness), validText(content, hasAttachments: withAttachments) else { throw malformed }
        let harnessSessionID: String?
        switch try binding.raw("harnessSessionId") {
        case .null: harnessSessionID = nil
        case .string(let text): harnessSessionID = try opaque(text)
        default: throw malformed
        }
        return .init(
            header: try fields.header(), sequence: try sequence(fields),
            binding: .init(harness: harness, harnessSessionID: harnessSessionID), content: content,
            attachments: withAttachments ? try decodeAttachments(fields.raw("attachments")) : nil,
            modelSelection: withModel ? try decodeModel(fields.raw("modelSelection")) : nil)
    }

    private static func decodeAttachments(_ value: WireJSON) throws -> [String] {
        guard case .array(let items) = value, (1...maxAttachments).contains(items.count) else { throw malformed }
        let ids = try items.map { item -> String in
            guard case .string(let id) = item, id.utf8.count == 22,
                  WireGuards.decodeBase64URL(id)?.count == 16
            else { throw malformed }
            return id
        }
        guard Set(ids).count == ids.count else { throw malformed }
        return ids
    }

    private static func decodeModel(_ value: WireJSON) throws -> ComposerModelSelection {
        let withEffort = has("effort", in: value)
        let fields = try WireFields(value, keys: withEffort ? ["model", "effort"] : ["model"])
        let model = try fields.string("model")
        let effort = withEffort ? try fields.string("effort") : nil
        guard SessionControlsWire.isText(model), effort.map(SessionControlsWire.isEffort) != false else {
            throw malformed
        }
        return ComposerModelSelection(model: model, effort: effort)
    }

    private static func modelObject(_ selection: ComposerModelSelection) -> WireJSON {
        .object(WireObject(members: [.init(key: "model", value: .string(selection.model))]
            + (selection.effort.map { [.init(key: "effort", value: .string($0))] } ?? [])))
    }

    private static func decodeResult(_ value: WireJSON) throws -> ComposerResult {
        let keys = wireKeys(response: true, ["seq", "outcome"])
        let fields: WireFields
        let outcome: ComposerOutcome
        var observed: ComposerModelSelection?
        switch value.objectValue?.value(for: "outcome") {
        case .string("accepted"):
            let withTurn = has("turnId", in: value)
            let withModel = has("observedModelSelection", in: value)
            fields = try WireFields(value, keys: keys + ["delivery"] + (withTurn ? ["turnId"] : [])
                + (withModel ? ["observedModelSelection"] : []))
            let delivery = try fields.oneOf("delivery", ComposerDelivery.self)
            if withModel {
                guard delivery == .started else { throw malformed }
                observed = try decodeModel(fields.raw("observedModelSelection"))
            }
            outcome = try .accepted(
                delivery,
                turnID: withTurn ? opaque(fields.string("turnId")) : nil)
        case .string("refused"):
            fields = try WireFields(value, keys: keys + ["code"])
            outcome = try .refused(fields.oneOf("code", ComposerRefusal.self))
        case .string("uncertain"):
            fields = try WireFields(value, keys: keys + ["code"])
            outcome = try .uncertain(fields.oneOf("code", ComposerUncertainty.self))
        default:
            throw malformed
        }
        return try .init(
            header: fields.header(), sequence: sequence(fields), requestID: fields.uuid4("requestId"),
            outcome: outcome, observedModelSelection: observed)
    }

    /// The frame's text. A value that its own decoder would refuse throws, without its content.
    public func encode() throws -> String {
        let value: WireJSON
        switch self {
        case .request(let request):
            let binding = WireJSON.object(WireObject(members: [
                .init(key: "harness", value: .string(request.binding.harness)),
                .init(key: "harnessSessionId", value: request.binding.harnessSessionID.map(WireJSON.string) ?? .null),
            ]))
            let attachments = request.attachments.map { ids in
                [("attachments", WireJSON.array(ids.map(WireJSON.string)))]
            }
            value = wireObject(
                type: Self.requestType, header: request.header,
                [("seq", .number(Double(request.sequence))), ("binding", binding),
                 ("content", .string(request.content))] + (attachments ?? [])
                    + (request.modelSelection.map { [("modelSelection", Self.modelObject($0))] } ?? []))
        case .result(let result):
            let fields: [(String, WireJSON)]
            switch result.outcome {
            case .accepted(let delivery, let turnID):
                fields = [("outcome", .string("accepted")), ("delivery", .string(delivery.rawValue))]
                    + (turnID.map { [("turnId", .string($0))] } ?? [])
            case .refused(let code):
                fields = [("outcome", .string("refused")), ("code", .string(code.rawValue))]
            case .uncertain(let code):
                fields = [("outcome", .string("uncertain")), ("code", .string(code.rawValue))]
            }
            value = wireObject(
                type: Self.resultType, header: result.header, requestId: result.requestID,
                [("seq", .number(Double(result.sequence)))] + fields
                    + (result.observedModelSelection.map { [("observedModelSelection", Self.modelObject($0))] } ?? []))
        }
        let frame = value.serialized()
        do { _ = try Self.decode(Data(frame.utf8)) } catch { throw Self.malformed }
        return frame
    }
}

/// What a session takes through the composer (`ComposerSupport` in `packages/shared/src/composer.ts`).
/// The `hello_ack` of the session's own daemon says it for that connection, and only that one counts:
/// a session row says it about the session alone, so the app does not read it there.
public struct ComposerSupport: Codable, Sendable, Equatable {
    public let input: Bool
    public let attachments: Bool

    public init(input: Bool, attachments: Bool) {
        self.input = input
        self.attachments = attachments
    }
}

/// Which way the app sends to a session: the new contract, the older one, or not known yet.
public enum ComposerPath: String, Sendable, Equatable {
    case unified, legacy, wait

    public enum Route: String, Sendable, Equatable {
        case direct, relay
    }

    /// The path rule (ADR 0053). On the relay both ends must list the capability: an older hub closes
    /// the whole channel when it is sent a message type that it does not know.
    ///
    /// `hub` is the hub's own `hello_ack` on the relay channel, which a direct connection has none of.
    /// `session` is the `hello_ack` that names the session. Nil means that it has not arrived.
    public static func choose(route: Route, hub: HubSupportAck?, session: HubSupportAck?) -> Self {
        guard let session else { return .wait }
        if route == .relay {
            guard let hub else { return .wait }
            guard speaksComposer(hub) else { return .legacy }
        }
        return speaksComposer(session) ? .unified : .legacy
    }

    private static func speaksComposer(_ ack: HubSupportAck) -> Bool {
        HubSupport.check(ack, needs: [HubCapability.unifiedComposer]).isSupported
    }
}

/// Nothing was cleared. The list is closed: a new code needs a new capability (#2008).
public enum ComposerClearRefusal: String, Sendable, Equatable, CaseIterable {
    case busy
    case promptUp = "prompt_up"
    case tooSoon = "too_soon"
    case notNeeded = "not_needed"
    case unsupported
    case unavailable
}

public enum ComposerClearOutcome: Sendable, Equatable {
    case cleared
    case refused(ComposerClearRefusal)
    case uncertain
}

public struct ComposerClearRequest: Sendable, Equatable {
    public let header: WireHeader
    public let sequence: UInt32
    public let binding: ComposerBinding

    public init(header: WireHeader, sequence: UInt32, binding: ComposerBinding) {
        self.header = header
        self.sequence = sequence
        self.binding = binding
    }
}

public struct ComposerClearResult: Sendable, Equatable {
    public let header: WireHeader
    public let sequence: UInt32
    public let requestID: String
    public let outcome: ComposerClearOutcome

    public init(header: WireHeader, sequence: UInt32, requestID: String, outcome: ComposerClearOutcome) {
        self.header = header
        self.sequence = sequence
        self.requestID = requestID
        self.outcome = outcome
    }
}

/// Strict codec for `composer_clear_request` and `composer_clear_result` (#2008).
/// Runs the shared corpus `packages/shared/tests/fixtures/composer-clear/vectors.json`.
public enum ComposerClearFrame: Sendable, Equatable {
    case request(ComposerClearRequest)
    case result(ComposerClearResult)

    public static let capability = HubCapability.composerClear.rawValue
    public static let frameBytes = ComposerFrame.frameBytes
    static let requestType = "composer_clear_request"
    static let resultType = "composer_clear_result"
    private static let malformed = WireFrameError.invalid("composer_clear")

    public static func isSupported(route: ComposerPath.Route, hub: HubSupportAck?, session: HubSupportAck?) -> Bool {
        guard ComposerPath.choose(route: route, hub: hub, session: session) == .unified, let session else { return false }
        if route == .relay {
            guard let hub, HubSupport.check(hub, needs: [HubCapability.composerClear]).isSupported else { return false }
        }
        return HubSupport.check(session, needs: [HubCapability.composerClear]).isSupported
    }

    public static func decode(_ data: Data) throws -> Self {
        let value = try WireJSON.parse(data, maxBytes: frameBytes, maxNodes: 512)
        switch wireType(value) {
        case requestType: return .request(try decodeRequest(value))
        case resultType: return .result(try decodeResult(value))
        default: throw malformed
        }
    }

    private static func sequence(_ fields: WireFields) throws -> UInt32 {
        UInt32(try fields.integer("seq", in: 1...Int(UInt32.max)))
    }

    private static func decodeRequest(_ value: WireJSON) throws -> ComposerClearRequest {
        let fields = try WireFields(value, keys: wireKeys(response: false, ["seq", "binding"]))
        let binding = try WireFields(fields.raw("binding"), keys: ["harness", "harnessSessionId"])
        let harness = try binding.string("harness")
        guard WireGuards.isHarnessName(harness) else { throw malformed }
        let harnessSessionID: String?
        switch try binding.raw("harnessSessionId") {
        case .null: harnessSessionID = nil
        case .string(let text):
            guard WireGuards.isHarnessSessionId(text) else { throw malformed }
            harnessSessionID = text
        default: throw malformed
        }
        return .init(
            header: try fields.header(), sequence: try sequence(fields),
            binding: .init(harness: harness, harnessSessionID: harnessSessionID))
    }

    private static func decodeResult(_ value: WireJSON) throws -> ComposerClearResult {
        let keys = wireKeys(response: true, ["seq", "outcome"])
        let fields: WireFields
        let outcome: ComposerClearOutcome
        switch value.objectValue?.value(for: "outcome") {
        case .string("cleared"):
            fields = try WireFields(value, keys: keys)
            outcome = .cleared
        case .string("uncertain"):
            fields = try WireFields(value, keys: keys)
            outcome = .uncertain
        case .string("refused"):
            fields = try WireFields(value, keys: keys + ["code"])
            outcome = try .refused(fields.oneOf("code", ComposerClearRefusal.self))
        default:
            throw malformed
        }
        return try .init(
            header: fields.header(), sequence: sequence(fields), requestID: fields.uuid4("requestId"),
            outcome: outcome)
    }

    /// The frame's text. A value that its own decoder would refuse throws.
    public func encode() throws -> String {
        let value: WireJSON
        switch self {
        case .request(let request):
            let binding = WireJSON.object(WireObject(members: [
                .init(key: "harness", value: .string(request.binding.harness)),
                .init(key: "harnessSessionId", value: request.binding.harnessSessionID.map(WireJSON.string) ?? .null),
            ]))
            value = wireObject(
                type: Self.requestType, header: request.header,
                [("seq", .number(Double(request.sequence))), ("binding", binding)])
        case .result(let result):
            let fields: [(String, WireJSON)]
            switch result.outcome {
            case .cleared:
                fields = [("outcome", .string("cleared"))]
            case .uncertain:
                fields = [("outcome", .string("uncertain"))]
            case .refused(let code):
                fields = [("outcome", .string("refused")), ("code", .string(code.rawValue))]
            }
            value = wireObject(
                type: Self.resultType, header: result.header, requestId: result.requestID,
                [("seq", .number(Double(result.sequence)))] + fields)
        }
        let frame = value.serialized()
        do { _ = try Self.decode(Data(frame.utf8)) } catch { throw Self.malformed }
        return frame
    }
}
