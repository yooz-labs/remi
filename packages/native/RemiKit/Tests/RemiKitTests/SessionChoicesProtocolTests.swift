import Foundation
import Testing
@testable import RemiKit

/// Strict wire decoding and formatting rules for `session_controls` (ADR 0056) against the real
/// shared fixtures. Unrecognized or malformed values decode as nil ("not reported"), never failing
/// the connection.
struct SessionChoicesProtocolTests {
    @Test func helloAdvertisesSessionControls() {
        #expect(RemiConnection.helloCapabilities(advertiseNativeImages: false).contains("session_controls"))
        #expect(RemiConnection.helloCapabilities(advertiseNativeImages: true).contains("session_controls"))
        #expect(RemiConnection.helloCapabilities(advertiseNativeImages: false, terminalOnly: true).isEmpty)
    }

    @Test func requestAndCreateFixturesRoundTrip() throws {
        let requestData = try FixtureConformanceTests.fixture("session_choices_request")
        let request = try JSONDecoder().decode(SessionChoicesRequestMessage.self, from: requestData)
        #expect(request.type == "session_choices_request")
        #expect(request.profileId == "work")
        #expect(request.harness == "codex")
        let encodedRequest = try JSONSerialization.jsonObject(with: JSONEncoder().encode(request)) as? NSDictionary
        let expectedRequest = try JSONSerialization.jsonObject(with: requestData) as? NSDictionary
        #expect(encodedRequest == expectedRequest)

        let createData = try FixtureConformanceTests.fixture("create_session_request_controls")
        let create = try JSONDecoder().decode(CreateSessionRequestMessage.self, from: createData)
        #expect(create.profile == "work")
        #expect(create.model == "fixture-model")
        #expect(create.effort == "xhigh")
        let encodedCreate = try JSONSerialization.jsonObject(with: JSONEncoder().encode(create)) as? NSDictionary
        let expectedCreate = try JSONSerialization.jsonObject(with: createData) as? NSDictionary
        #expect(encodedCreate == expectedCreate)
    }

    @Test(arguments: [
        ("session_choices_response", SessionChoicesStatus.listed, 1),
        ("session_choices_response_not_offered", SessionChoicesStatus.notOffered, 0),
        ("session_choices_response_signed_out", SessionChoicesStatus.signedOut, 0),
        ("session_choices_response_unavailable", SessionChoicesStatus.unavailable, 0),
    ])
    func responseFixturesDecodeStrictly(name: String, status: SessionChoicesStatus, modelCount: Int) throws {
        let data = try FixtureConformanceTests.fixture(name)
        let decoded = try #require(SessionChoicesResponseMessage.decode(from: data))
        #expect(decoded.status == status)
        #expect(decoded.models.count == modelCount)
        #expect(decoded.requestId == "fixture-request-id")
        if status == .listed {
            let model = try #require(decoded.models.first)
            #expect(model.id == "fixture-model")
            #expect(model.label == "Fixture model")
            #expect(model.efforts == ["low", "xhigh"])
            #expect(model.defaultEffort == "low")
            #expect(model.isDefault)
        }
    }

    @Test func malformedResponsesDecodeAsNilAndExposeRequestID() throws {
        let base = try FixtureConformanceTests.fixture("session_choices_response")
        let baseObject = try #require(try JSONSerialization.jsonObject(with: base) as? [String: Any])
        func edited(_ changes: [String: Any]) throws -> Data {
            var copy = baseObject
            for (k, v) in changes { copy[k] = v }
            return try JSONSerialization.data(withJSONObject: copy)
        }

        // Unknown status.
        let unknownStatus = try edited(["status": "future_status", "models": []])
        #expect(SessionChoicesResponseMessage.decode(from: unknownStatus) == nil)
        #expect(SessionChoicesResponseMessage.unreadableRequestID(from: unknownStatus) == "fixture-request-id")

        // Non-listed status carrying models.
        #expect(SessionChoicesResponseMessage.decode(from: try edited(["status": "unavailable"])) == nil)

        // Duplicate model ids.
        let dupModel: [[String: Any]] = [
            ["id": "m1", "label": "M1", "efforts": [], "defaultEffort": NSNull(), "isDefault": false],
            ["id": "m1", "label": "M1 copy", "efforts": [], "defaultEffort": NSNull(), "isDefault": false],
        ]
        #expect(SessionChoicesResponseMessage.decode(from: try edited(["models": dupModel])) == nil)

        // Too many models (> 64).
        let manyModels: [[String: Any]] = (0..<65).map { i in
            ["id": "m-\(i)", "label": "Model \(i)", "efforts": [], "defaultEffort": NSNull(), "isDefault": false]
        }
        #expect(SessionChoicesResponseMessage.decode(from: try edited(["models": manyModels])) == nil)

        // defaultEffort not in efforts.
        let badDefaultEffort: [[String: Any]] = [[
            "id": "m1", "label": "M1", "efforts": ["low"], "defaultEffort": "high", "isDefault": false,
        ]]
        #expect(SessionChoicesResponseMessage.decode(from: try edited(["models": badDefaultEffort])) == nil)

        // Effort starting with hyphen.
        let hyphenEffort: [[String: Any]] = [[
            "id": "m1", "label": "M1", "efforts": ["-low"], "defaultEffort": NSNull(), "isDefault": false,
        ]]
        #expect(SessionChoicesResponseMessage.decode(from: try edited(["models": hyphenEffort])) == nil)

        // Control characters or bidi in label.
        let unsafeLabel: [[String: Any]] = [[
            "id": "m1", "label": "Bad\u{202E}name", "efforts": [], "defaultEffort": NSNull(), "isDefault": false,
        ]]
        #expect(SessionChoicesResponseMessage.decode(from: try edited(["models": unsafeLabel])) == nil)

        // Invalid profile id.
        #expect(SessionChoicesResponseMessage.decode(from: try edited(["profileId": "UPPER"])) == nil)
    }

    @Test func maximumSizeCatalogDecodesAndMalformedLargeCatalogExposesRequestID() throws {
        // 64 models with 2 efforts each already exceeds WireJSON's 512-node default.
        let sixtyFourTwoEfforts: [[String: Any]] = (0..<SessionControlsWire.modelsMax).map { idx in
            [
                "id": "model-\(idx)",
                "label": "Model \(idx)",
                "efforts": ["low", "high"],
                "defaultEffort": "low",
                "isDefault": idx == 0,
            ]
        }
        let mediumData = try FixtureConformanceTests.edited("session_choices_response", [
            "models": sixtyFourTwoEfforts,
        ])
        let decodedMedium = try #require(SessionChoicesResponseMessage.decode(from: mediumData))
        #expect(decodedMedium.models.count == 64)
        #expect(decodedMedium.models.last?.efforts == ["low", "high"])

        // Maximum-size catalog: 64 models x 16 efforts each with 128-char labels (> 64 KiB, > 1,400 nodes).
        let longEfforts = (0..<SessionControlsWire.effortsMax).map { idx in
            "effort-\(idx)-\(String(repeating: "e", count: 80))"
        }
        let maxModels: [[String: Any]] = (0..<SessionControlsWire.modelsMax).map { idx in
            [
                "id": "model-\(idx)-\(String(repeating: "m", count: 80))",
                "label": "Label \(idx) \(String(repeating: "L", count: 100))",
                "efforts": longEfforts,
                "defaultEffort": longEfforts[0],
                "isDefault": idx == 0,
            ]
        }
        let maxData = try FixtureConformanceTests.edited("session_choices_response", [
            "models": maxModels,
        ])
        #expect(maxData.count > WireJSON.maxFrameBytes)
        #expect(maxData.count <= SessionControlsWire.choicesFrameMaxBytes)
        let decodedMax = try #require(SessionChoicesResponseMessage.decode(from: maxData))
        #expect(decodedMax.models.count == SessionControlsWire.modelsMax)
        #expect(decodedMax.models.allSatisfy { $0.efforts.count == SessionControlsWire.effortsMax })

        // Unreadable large catalog (> 512 nodes and > 64 KiB) still exposes requestId so it settles unavailable.
        let malformedLarge = try FixtureConformanceTests.edited("session_choices_response", [
            "status": "future_status",
            "models": maxModels,
        ])
        #expect(malformedLarge.count > WireJSON.maxFrameBytes)
        #expect(SessionChoicesResponseMessage.decode(from: malformedLarge) == nil)
        #expect(SessionChoicesResponseMessage.unreadableRequestID(from: malformedLarge) == "fixture-request-id")

        // Over 1 MiB frame is refused by both decode and unreadableRequestID.
        let oversized = Data(repeating: UInt8(ascii: " "), count: SessionControlsWire.choicesFrameMaxBytes + 1)
        #expect(SessionChoicesResponseMessage.decode(from: oversized) == nil)
        #expect(SessionChoicesResponseMessage.unreadableRequestID(from: oversized) == nil)
    }

    @Test func unreadableControlsOnHelloAndListDecodeAsNotReportedWithoutThrowing() throws {
        // Malformed effort on hello_ack.
        let badHello = try FixtureConformanceTests.edited("hello_ack_controls", [
            "controls": ["model": ["id": "m1"], "effort": "--bad"],
        ])
        let ack = try JSONDecoder().decode(HelloAckMessage.self, from: badHello)
        #expect(ack.sessionId == "fixture-session-id")
        #expect(ack.controls == nil)

        // Controls on a sessionless hello_ack are ignored.
        let sessionless = try FixtureConformanceTests.edited("hello_ack_controls", ["sessionId": nil])
        let hubAck = try JSONDecoder().decode(HelloAckMessage.self, from: sessionless)
        #expect(hubAck.controls == nil)

        // Malformed controls on a session row never discard the row.
        let listData = try FixtureConformanceTests.fixture("session_list_response_controls")
        var listObject = try #require(try JSONSerialization.jsonObject(with: listData) as? [String: Any])
        var sessions = try #require(listObject["sessions"] as? [[String: Any]])
        sessions[0]["controls"] = ["model": ["id": "bad\nline"]]
        listObject["sessions"] = sessions
        let list = try JSONDecoder().decode(SessionListResponse.self, from: JSONSerialization.data(withJSONObject: listObject))
        #expect(list.sessions.count == 1)
        #expect(list.sessions[0].controls == nil)
    }

    @Test func launchChoiceAndFormattingFollowWebRules() {
        let model = SessionModelChoice(
            id: "gpt-6-luna",
            label: "GPT-6 Luna",
            efforts: ["low", "medium", "high"],
            defaultEffort: "medium",
            isDefault: false
        )
        // Default sends neither model nor effort.
        #expect(SessionChoiceSelection.defaultChoice.launchChoice(in: [model]) == .defaultChoice)
        // Chosen model with default effort omits effort.
        #expect(SessionChoiceSelection(model: "gpt-6-luna", effort: nil).launchChoice(in: [model])
            == SessionChoiceSelection(model: "gpt-6-luna", effort: nil))
        #expect(SessionChoiceSelection(model: "gpt-6-luna", effort: "medium").launchChoice(in: [model])
            == SessionChoiceSelection(model: "gpt-6-luna", effort: nil))
        // Chosen model with non-default effort sends both.
        #expect(SessionChoiceSelection(model: "gpt-6-luna", effort: "high").launchChoice(in: [model])
            == SessionChoiceSelection(model: "gpt-6-luna", effort: "high"))
        // Unsupported effort is omitted.
        #expect(SessionChoiceSelection(model: "gpt-6-luna", effort: "turbo").launchChoice(in: [model])
            == SessionChoiceSelection(model: "gpt-6-luna", effort: nil))
        // Model not in list sends nothing.
        #expect(SessionChoiceSelection(model: "missing", effort: "high").launchChoice(in: [model])
            == .defaultChoice)

        // Display formatting & escaping.
        let controls = SessionControls(model: .init(id: "gpt-6-luna", label: "GPT-6 Luna"), effort: "high")
        #expect(SessionChoicesCopy.reportedControlsLabel(controls) == "GPT-6 Luna · High")
        let idOnly = SessionControls(model: .init(id: "gpt-6-sol"), effort: nil)
        #expect(SessionChoicesCopy.reportedControlsLabel(idOnly) == "gpt-6-sol")
        #expect(SessionChoicesCopy.effortLabel("xhigh") == "Xhigh")
        #expect(SessionChoicesCopy.choiceText("Bad\u{202E}name\nline") == "Bad\\u202Ename\\u000Aline")
        let long = String(repeating: "a", count: 140)
        let bounded = SessionChoicesCopy.choiceText(long)
        #expect(bounded.utf16.count == 128)
        #expect(bounded.hasSuffix("…"))
    }
}
