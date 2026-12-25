import Foundation
import Testing
@testable import RemiKit

/// The Swift models decode the same golden fixtures the TypeScript side checks (ADR 0014).
/// Real files, no stand-ins: a model is right when these pass.
struct FixtureConformanceTests {
    @Test func sessionControlsFieldsKeepLegacyEnvelopeDecodable() throws {
        let ack = try JSONDecoder().decode(HelloAckMessage.self, from: Self.fixture("hello_ack_controls"))
        #expect(ack.sessionId == "fixture-session-id")
        #expect(ack.controls == SessionControls(model: .init(id: "fixture-model", label: "Fixture model"), effort: "xhigh"))
        let list = try JSONDecoder().decode(SessionListResponse.self, from: Self.fixture("session_list_response_controls"))
        #expect(list.sessions.first?.sessionId == ack.sessionId)
        #expect(list.sessions.first?.controls == SessionControls(model: .init(id: "fixture-model"), effort: nil))
        let refusal = try JSONDecoder().decode(CreateSessionResponseMessage.self, from: Self.fixture("create_session_response_choice_unavailable"))
        #expect(!refusal.success)
        #expect(refusal.code == SessionChoicesCopy.choiceUnavailableCode)
    }

    /// packages/shared/tests/fixtures/protocol, reached from this file:
    /// packages/native/RemiKit/Tests/RemiKitTests/ -> packages/.
    static let fixtures = URL(fileURLWithPath: #filePath)
        .deletingLastPathComponent()  // RemiKitTests
        .deletingLastPathComponent()  // Tests
        .deletingLastPathComponent()  // RemiKit
        .deletingLastPathComponent()  // native
        .deletingLastPathComponent()  // packages
        .appendingPathComponent("shared/tests/fixtures/protocol")

    static func fixture(_ name: String) throws -> Data {
        try Data(contentsOf: fixtures.appendingPathComponent("\(name).json"))
    }

    @Test func everyFixtureHasAnEnvelope() throws {
        let names = try FileManager.default.contentsOfDirectory(atPath: Self.fixtures.path)
            .filter { $0.hasSuffix(".json") }
        #expect(!names.isEmpty)
        for name in names {
            let data = try Data(contentsOf: Self.fixtures.appendingPathComponent(name))
            let envelope = try JSONDecoder().decode(Envelope.self, from: data)
            #expect(!envelope.type.isEmpty, "\(name) has no type")
        }
    }

    @Test func hubStatusDecodesOnlyVersionAndOptionalAutostart() throws {
        let data = try Self.fixture("hub_status")
        let decoded = try JSONDecoder().decode(LocalHubStatus.self, from: data)
        #expect(decoded.hubVersion == "0.7.4-dev.1")
        #expect(decoded.autostart == .installed)
        var older = try #require(try JSONSerialization.jsonObject(with: data) as? [String: Any])
        older["autostart"] = nil
        let legacy = try JSONDecoder().decode(LocalHubStatus.self, from: JSONSerialization.data(withJSONObject: older))
        #expect(legacy.hubVersion == decoded.hubVersion)
        #expect(legacy.autostart == nil)
        older["autostart"] = "future"
        older["hubVersion"] = nil
        let future = try JSONDecoder().decode(LocalHubStatus.self, from: JSONSerialization.data(withJSONObject: older))
        #expect(future.hubVersion == nil)
        #expect(future.autostart == nil)
    }

    @Test func hubSettingsAndKeepAwakeDecodeMH2AVariants() throws {
        let decoder = JSONDecoder()
        let encoder = JSONEncoder()
        let ack = try decoder.decode(HelloAckMessage.self, from: Self.fixture("hello_ack_config"))
        #expect(HubSupport.check(.init(ack), needs: [HubConfigCapability.settings, HubConfigCapability.keepAwake]).isSupported)
        let legacy = try decoder.decode(LocalHubStatus.self, from: Self.fixture("hub_status"))
        let observed = try decoder.decode(LocalHubStatus.self, from: Self.fixture("hub_status_keep_awake"))
        #expect(legacy.keepAwake == nil)
        #expect(observed.keepAwake?.level1 == .holding)
        #expect(observed.keepAwake?.level1Sessions == 1)

        let read = try decoder.decode(HubConfigReadRequest.self, from: Self.fixture("config_read_request"))
        #expect(read.type == "config_read_request")
        let response = try decoder.decode(HubConfigReadResponse.self, from: Self.fixture("config_read_response"))
        #expect(response.requestId == "fixture-request-id")
        #expect(response.snapshot?.canWrite == true)
        #expect(response.snapshot?.unknownKeys == ["future_option"])
        let invalid = try decoder.decode(HubConfigReadResponse.self, from: Self.fixture("config_read_response_invalid_file"))
        #expect(invalid.snapshot?.file.error?.code == "CONFIG_SETTING_INVALID")
        #expect(invalid.snapshot?.settings.first { $0.invalidInFile == true }?.key == "awake.ttl_minutes")

        let write = try decoder.decode(HubConfigWriteRequest.self, from: Self.fixture("config_write_request"))
        #expect(write.dryRun == nil)
        #expect(write.revision == response.snapshot?.revision)
        #expect(write.changes == [.set(key: "awake.question_hold_minutes", value: .integer(45)),
                                  .set(key: "awake.level1", value: .boolean(false))])
        let reset = try decoder.decode(HubConfigWriteRequest.self, from: Self.fixture("config_write_request_reset"))
        #expect(reset.dryRun == true)
        #expect(reset.changes == [.reset(key: "awake.question_hold_minutes")])
        let resetObject = try #require(try JSONSerialization.jsonObject(with: encoder.encode(reset)) as? [String: Any])
        let operations = try #require(resetObject["changes"] as? [[String: Any]])
        #expect(operations.first?["reset"] as? Bool == true)
        #expect(operations.first?["value"] == nil)

        let saved = try decoder.decode(HubConfigWriteResponse.self, from: Self.fixture("config_write_response"))
        #expect(saved.ok && saved.dryRun == false)
        #expect(saved.changes?.last?.value == .boolean(false))
        let conflict = try decoder.decode(HubConfigWriteResponse.self, from: Self.fixture("config_write_response_error"))
        #expect(!conflict.ok && conflict.errors.first?.code == "CONFIG_CONFLICT")
    }

    @Test func questionDecodes() throws {
        let message = try JSONDecoder().decode(QuestionMessage.self, from: Self.fixture("question"))
        #expect(message.type == "question")
        #expect(message.sessionId == "fixture-session-id")
        #expect(message.question.text == "Allow Bash: ls?")
        #expect(message.question.options.first?.isYes == true)
    }

    @Test(arguments: [
        "question_claude_permission",
        "question_claude_ask_user_question",
        "question_claude_plan_approval",
        "question_claude_terminal_prompt",
        "question_claude_terminal_only",
        "question_codex_command",
        "question_codex_terminal_only",
    ])
    func frozenDecisionFixturesDecode(_ name: String) throws {
        let message = try JSONDecoder().decode(QuestionMessage.self, from: Self.fixture(name))
        #expect(message.question.answerPath != nil)
    }

    @Test func userInputResultFixtureDecodes() throws {
        let message = try JSONDecoder().decode(UserInputResultMessage.self, from: Self.fixture("user_input_result"))
        #expect(message.type == "user_input_result")
        #expect(message.sessionId == "fixture-session-id")
        #expect(message.messageId == "fixture-message-id")
        #expect(message.outcome == UserInputResultMessage.accepted)
    }

    @Test func helloAsksForChatAcceptanceInTheFixtureShape() throws {
        let hello = HelloMessage(id: "i", timestamp: "t", clientVersion: "v", clientId: "c",
                                 clientCapabilities: [HubCapability.chatAcceptance.rawValue])
        let sent = try #require(try JSONSerialization.jsonObject(with: JSONEncoder().encode(hello)) as? [String: Any])
        let golden = try #require(try JSONSerialization.jsonObject(with: Self.fixture("hello_client_capabilities")) as? [String: Any])
        #expect(sent["clientCapabilities"] as? [String] == golden["clientCapabilities"] as? [String])
        #expect(sent["clientCapabilities"] as? [String] == ["chat_acceptance"])
        // A hello that asks for nothing omits the field, as every older client's does.
        let plain = try #require(try JSONSerialization.jsonObject(
            with: JSONEncoder().encode(HelloMessage(id: "i", timestamp: "t", clientVersion: "v", clientId: "c"))) as? [String: Any])
        #expect(plain["clientCapabilities"] == nil)
    }

    @Test func resolvedByFixtureDecodes() throws {
        let message = try JSONDecoder().decode(
            QuestionResolvedMessage.self,
            from: Self.fixture("question_resolved_terminal")
        )
        #expect(message.resolvedBy == .terminal)
    }

    @Test func unknownDecisionEnumsDecodeAsUnknown() throws {
        let questionData = Data(#"""
        {
          "type":"question","id":"message","timestamp":"2026-10-08T12:00:00Z",
          "sessionId":"session","question":{
            "id":"question","text":"Future request","options":[],
            "allowsFreeText":false,"isAnswered":false,
            "kind":"future_kind","answerPath":"future_path"
          }
        }
        """#.utf8)
        let resolutionData = Data(#"""
        {
          "type":"question_resolved","id":"resolution","timestamp":"2026-10-08T12:00:01Z",
          "sessionId":"session","questionId":"question","reason":"cancelled",
          "resolvedBy":"future_source"
        }
        """#.utf8)

        let question = try JSONDecoder().decode(QuestionMessage.self, from: questionData)
        let resolution = try JSONDecoder().decode(QuestionResolvedMessage.self, from: resolutionData)
        #expect(question.question.kind == "future_kind")
        #expect(question.question.answerPath == nil)
        #expect(question.question.hasUnknownAnswerPath)
        #expect(resolution.resolvedBy == nil)
    }

    @Test func omittedAnswerPathRemainsLegacyRatherThanUnknown() throws {
        let message = try JSONDecoder().decode(QuestionMessage.self, from: Self.fixture("question"))
        #expect(message.question.answerPath == nil)
        #expect(!message.question.hasUnknownAnswerPath)
    }

    @Test func sessionListDecodes() throws {
        let list = try JSONDecoder().decode(
            SessionListResponse.self, from: Self.fixture("session_list_response"))
        #expect(list.sessions.first?.sessionId == "fixture-session-id")
        #expect(list.sessions.first?.lastActivity == "2026-01-01T00:00:00.000Z")
        #expect(list.daemonPorts == [19924, 19925])
    }

    @Test func relayChatAcceptanceDecodesAsAnOptionalSessionField() throws {
        let list = try JSONDecoder().decode(
            SessionListResponse.self, from: Self.fixture("session_list_response_chat_acceptance"))
        #expect(list.sessions.map(\.chatAcceptance) == [true, nil, false])
        let legacy = try JSONDecoder().decode(
            SessionListResponse.self, from: Self.fixture("session_list_response"))
        #expect(legacy.sessions.first?.chatAcceptance == nil)
    }

    @Test func machineFixturesDecodeWithStableIdentity() throws {
        let hello = try JSONDecoder().decode(
            HelloAckMessage.self, from: Self.fixture("hello_ack_machine"))
        #expect(hello.machine?.id == "00112233445566778899aabbccddeeff")
        #expect(hello.machine?.name == "Remi Workstation")

        let list = try JSONDecoder().decode(
            SessionListResponse.self, from: Self.fixture("session_list_response_machine"))
        #expect(list.machine?.id == hello.machine?.id)
        #expect(list.sessions.first?.machineId == hello.machine?.id)
    }

    @Test func legacyHelloOmitsMachineWithoutBreakingDecode() throws {
        let message = try JSONDecoder().decode(
            HelloAckMessage.self, from: Self.fixture("hello_ack_legacy"))
        #expect(message.machine == nil)
    }

    @Test(arguments: [
        "hello_ack", "hello_ack_legacy", "hello_ack_machine", "auth_challenge", "auth_result", "ping",
        "question_resolved", "question_snapshot", "transcript_content",
        "transcript_load_complete", "session_views", "create_session_response",
        "resume_session_response", "resume_session_response_child",
        "kill_session_response", "error", "session_update", "session_list_response_machine"
    ])
    func inboundLiveMessageDecodes(_ name: String) throws {
        let data = try Self.fixture(name)
        switch name {
        case "hello_ack", "hello_ack_legacy":
            _ = try JSONDecoder().decode(HelloAckMessage.self, from: data)
        case "hello_ack_machine":
            _ = try JSONDecoder().decode(HelloAckMessage.self, from: data)
        case "session_list_response_machine":
            _ = try JSONDecoder().decode(SessionListResponse.self, from: data)
        case "auth_challenge":
            _ = try JSONDecoder().decode(AuthChallengeMessage.self, from: data)
        case "auth_result":
            _ = try JSONDecoder().decode(AuthResultMessage.self, from: data)
        case "ping":
            let message = try JSONDecoder().decode(PingMessage.self, from: data)
            #expect(message.id == "8fbe8fe0-81fd-480f-ba8b-813d63c9254e")
        case "question_resolved":
            _ = try JSONDecoder().decode(QuestionResolvedMessage.self, from: data)
        case "question_snapshot":
            _ = try JSONDecoder().decode(QuestionSnapshotMessage.self, from: data)
        case "transcript_content":
            let message = try JSONDecoder().decode(TranscriptContentMessage.self, from: data)
            #expect(message.usage?.inputTokens == 10)
            #expect(message.contentBlocks?.first?.text == "Fixture transcript text")
        case "transcript_load_complete":
            _ = try JSONDecoder().decode(TranscriptLoadCompleteMessage.self, from: data)
        case "session_views":
            let message = try JSONDecoder().decode(SessionViewsMessage.self, from: data)
            #expect(message.sessionId == "fixture-session-id")
            #expect(message.subagents.first?.agentId == "fixture-agent-id")
        case "create_session_response":
            _ = try JSONDecoder().decode(CreateSessionResponseMessage.self, from: data)
        case "resume_session_response", "resume_session_response_child":
            let message = try JSONDecoder().decode(ResumeSessionResponseMessage.self, from: data)
            #expect(message.sessionId == "fixture-session-id")
            #expect(message.port == (name == "resume_session_response_child" ? 19924 : nil))
        case "kill_session_response":
            _ = try JSONDecoder().decode(KillSessionResponseMessage.self, from: data)
        case "error":
            _ = try JSONDecoder().decode(ErrorMessage.self, from: data)
        case "session_update":
            _ = try JSONDecoder().decode(SessionUpdateMessage.self, from: data)
        default:
            Issue.record("Unhandled fixture \(name)")
        }
    }

    @Test(arguments: [
        "hello", "auth_response", "auth_response_pairing", "answer", "transcript_load_request", "session_list_request",
        "create_session_request", "create_session_request_plain", "resume_session_request",
        "kill_session_request", "user_input", "pong"
    ])
    func outboundLiveMessageRoundTrips(_ name: String) throws {
        let data = try Self.fixture(name)
        let encoder = JSONEncoder()
        let decoder = JSONDecoder()

        switch name {
        case "hello":
            let decoded = try decoder.decode(HelloMessage.self, from: data)
            _ = try decoder.decode(HelloMessage.self, from: encoder.encode(decoded))
        case "auth_response", "auth_response_pairing":
            let decoded = try decoder.decode(AuthResponseMessage.self, from: data)
            _ = try decoder.decode(AuthResponseMessage.self, from: encoder.encode(decoded))
        case "answer":
            let decoded = try decoder.decode(AnswerMessage.self, from: data)
            _ = try decoder.decode(AnswerMessage.self, from: encoder.encode(decoded))
        case "transcript_load_request":
            let decoded = try decoder.decode(TranscriptLoadRequestMessage.self, from: data)
            _ = try decoder.decode(TranscriptLoadRequestMessage.self, from: encoder.encode(decoded))
        case "session_list_request":
            let decoded = try decoder.decode(SessionListRequestMessage.self, from: data)
            _ = try decoder.decode(SessionListRequestMessage.self, from: encoder.encode(decoded))
        case "create_session_request", "create_session_request_plain":
            let decoded = try decoder.decode(CreateSessionRequestMessage.self, from: data)
            _ = try decoder.decode(CreateSessionRequestMessage.self, from: encoder.encode(decoded))
        case "resume_session_request":
            let decoded = try decoder.decode(ResumeSessionRequestMessage.self, from: data)
            #expect(decoded.sessionId == "fixture-session-id")
            _ = try decoder.decode(ResumeSessionRequestMessage.self, from: encoder.encode(decoded))
        case "kill_session_request":
            let decoded = try decoder.decode(KillSessionRequestMessage.self, from: data)
            _ = try decoder.decode(KillSessionRequestMessage.self, from: encoder.encode(decoded))
        case "user_input":
            let decoded = try decoder.decode(UserInputMessage.self, from: data)
            _ = try decoder.decode(UserInputMessage.self, from: encoder.encode(decoded))
        case "pong":
            let fixture = try decoder.decode(PongMessage.self, from: data)
            #expect(fixture.pingId == "fixture-ping-id")
            let reply = PongMessage(
                id: "reply-id",
                timestamp: "2026-10-09T00:00:00Z",
                pingId: "source-ping"
            )
            let object = try #require(
                JSONSerialization.jsonObject(with: encoder.encode(reply)) as? [String: String]
            )
            #expect(object == [
                "type": "pong",
                "id": "reply-id",
                "timestamp": "2026-10-09T00:00:00Z",
                "pingId": "source-ping",
            ])
        default:
            Issue.record("Unhandled fixture \(name)")
        }
    }

    /// A session found from a Claude transcript on disk has no `name` (`name?` on the wire,
    /// `DiscoverableSession` in packages/shared/src/types.ts), and a hub lists such sessions
    /// whenever the request asks for external ones. The shape is what
    /// `TranscriptDiscovery` builds (packages/daemon/src/transcript/transcript-discovery.ts);
    /// the golden fixture has only a named session, so it cannot catch this.
    @Test func sessionFoundFromATranscriptDecodesWithoutAName() throws {
        let json = Data(
            """
            {
              "type": "session_list_response",
              "id": "fixture-id",
              "timestamp": "2026-10-07T00:00:00.000Z",
              "requestId": "fixture-request-id",
              "sessions": [
                {
                  "sessionId": "11111111-1111-4111-8111-111111111111",
                  "projectPath": "/Users/fixture/project",
                  "status": "completed",
                  "lastActivity": "2026-10-06T00:00:00.000Z",
                  "messageCount": 12,
                  "source": "transcript",
                  "canAttach": false,
                  "canResume": true,
                  "claudeSessionId": "11111111-1111-4111-8111-111111111111",
                  "transcriptPath": "/Users/fixture/.claude/projects/p/11111111-1111-4111-8111-111111111111.jsonl"
                }
              ]
            }
            """.utf8)
        let list = try JSONDecoder().decode(SessionListResponse.self, from: json)
        #expect(list.sessions.first?.name == nil)
        #expect(list.sessions.first?.source == "transcript")
    }

    // MARK: Account profiles (#1788)

    /// A fixture as a JSON object, for comparing fields regardless of key order.
    static func object(_ data: Data) throws -> NSDictionary {
        try #require(JSONSerialization.jsonObject(with: data) as? NSDictionary)
    }

    /// A fixture with some fields replaced or removed (nil), in memory.
    static func edited(_ name: String, _ changes: [String: Any?]) throws -> Data {
        let base = try #require(JSONSerialization.jsonObject(with: fixture(name)) as? [String: Any])
        var object = base
        for (key, value) in changes {
            if let value { object[key] = value } else { object.removeValue(forKey: key) }
        }
        return try JSONSerialization.data(withJSONObject: object)
    }

    @Test func profileLookupRequestFixtureRoundTrips() throws {
        let data = try Self.fixture("session_profiles_request")
        let request = try JSONDecoder().decode(SessionProfilesRequestMessage.self, from: data)
        #expect(request.directory == "/Users/fixture/project")
        #expect(try Self.object(JSONEncoder().encode(request)) == Self.object(data))
        #expect(request.type == "session_profiles_request")

        // An omitted directory (the home directory) stays omitted, both ways.
        let home = try Self.edited("session_profiles_request", ["directory": nil])
        let decoded = try JSONDecoder().decode(SessionProfilesRequestMessage.self, from: home)
        #expect(decoded.directory == nil)
        let encoded = try Self.object(JSONEncoder().encode(decoded))
        #expect(encoded["directory"] == nil)
        #expect(encoded == (try Self.object(home)))
        let fresh = try Self.object(JSONEncoder().encode(
            SessionProfilesRequestMessage(id: "id", timestamp: "2026-11-27T01:57:39.316Z")))
        #expect(fresh["directory"] == nil)
        #expect(fresh["type"] as? String == "session_profiles_request")
    }

    @Test(arguments: [
        "session_profiles_response",
        "session_profiles_response_no_default",
        "session_profiles_response_refused",
    ])
    func profileLookupResponseFixturesRoundTrip(_ name: String) throws {
        let data = try Self.fixture(name)
        let response = try JSONDecoder().decode(SessionProfilesResponseMessage.self, from: data)
        #expect(try Self.object(JSONEncoder().encode(response)) == Self.object(data))
        switch name {
        case "session_profiles_response":
            #expect(response.defaultProfile?.source == .builtIn)
            #expect(response.offeredDefault(for: "claude")?.id == "default")
            #expect(response.eligibleProfiles(for: "codex").map(\.id) == ["default"])
            #expect(response.eligibleProfiles(for: "agy").map(\.id) == ["default"])
            #expect(response.offeredDefault(for: "agy")?.id == "default")
            #expect(response.refusal == nil)
            #expect(!response.offersNondefaultProfile)
        case "session_profiles_response_no_default":
            #expect(response.defaultProfile == nil)
            #expect(response.offeredDefault(for: "claude") == nil)
            #expect(response.eligibleProfiles(for: "claude").count == 1)
        default:
            #expect(response.refusal == .profilesInvalid)
            #expect(response.refusal?.text == "This machine's profile settings have an error. Run remi profile ls on the machine.")
            #expect(response.eligibleProfiles(for: "claude").isEmpty)
            #expect(response.offeredDefault(for: "claude") == nil)
        }
    }

    @Test func profileLookupDecodesFutureValuesWithoutEnablingThem() throws {
        // The other defined refusal code.
        let directory = try JSONDecoder().decode(SessionProfilesResponseMessage.self,
            from: Self.edited("session_profiles_response_refused", ["refused": "directory_invalid"]))
        #expect(directory.refusal == .directoryInvalid)
        #expect(directory.refusal?.text == "That folder is not a valid directory on this machine.")

        // A future refusal still refuses, even beside a selectable profile, with the generic text.
        let offered: [[String: Any]] = [["id": "work", "label": "Work", "harnesses": ["claude"]]]
        let future = try JSONDecoder().decode(SessionProfilesResponseMessage.self,
            from: Self.edited("session_profiles_response",
                ["refused": "future_refusal", "profiles": offered, "default": ["id": "work", "source": "folder"]]))
        #expect(future.refusal == .unknown("future_refusal"))
        #expect(future.refusal?.text == "The machine refused this request.")
        #expect(future.eligibleProfiles(for: "claude").isEmpty)
        #expect(future.offeredDefault(for: "claude") == nil)
        #expect(!future.offersNondefaultProfile)
        let encodedFuture = try Self.object(JSONEncoder().encode(future))
        #expect(encodedFuture["refused"] as? String == "future_refusal")

        // A present refusal of another type refuses too.
        let odd = try JSONDecoder().decode(SessionProfilesResponseMessage.self,
            from: Self.edited("session_profiles_response", ["refused": 7]))
        #expect(odd.refusal == .unknown(nil))
        #expect(odd.eligibleProfiles(for: "claude").isEmpty)

        // A future source keeps the default, distinct from an absent one, and names no reason.
        let source = try JSONDecoder().decode(SessionProfilesResponseMessage.self,
            from: Self.edited("session_profiles_response", ["default": ["id": "default", "source": "future_source"]]))
        #expect(source.defaultProfile != nil)
        #expect(source.defaultProfile?.source == nil)
        #expect(source.defaultProfile?.sourceName == "future_source")
        #expect(source.offeredDefault(for: "claude")?.id == "default")
        #expect(try Self.object(JSONEncoder().encode(source))["default"] as? NSDictionary
            == ["id": "default", "source": "future_source"] as NSDictionary)

        // A future harness never makes a profile eligible for Claude Code or Codex.
        let harness = try JSONDecoder().decode(SessionProfilesResponseMessage.self,
            from: Self.edited("session_profiles_response",
                ["profiles": [["id": "lab", "label": "Lab", "harnesses": ["future_harness"]]],
                 "default": ["id": "lab", "source": "folder"]]))
        #expect(harness.eligibleProfiles(for: "claude").isEmpty)
        #expect(harness.eligibleProfiles(for: "codex").isEmpty)
        #expect(harness.offeredDefault(for: "claude") == nil)
        #expect(harness.profiles.first?.harnesses == ["future_harness"])
    }

    @Test(arguments: [
        "create_session_request_profile",
        "create_session_request_plain",
        "create_session_request_workspace",
    ])
    func profileCreateRequestFixturesRoundTrip(_ name: String) throws {
        let data = try Self.fixture(name)
        let request = try JSONDecoder().decode(CreateSessionRequestMessage.self, from: data)
        let encoded = try Self.object(JSONEncoder().encode(request))
        #expect(encoded == (try Self.object(data)))
        // The model's constant discriminator.
        #expect(request.type == "create_session_request")
        #expect(encoded["type"] as? String == "create_session_request")
        #expect((encoded["profile"] != nil) == (name == "create_session_request_profile"))
        if name == "create_session_request_profile" { #expect(request.profile == "work") }
    }

    @Test func legacyCreateEncodingOmitsProfile() throws {
        let legacy = CreateSessionRequestMessage(
            id: "id", timestamp: "2026-11-27T01:57:39.317Z", directory: "/Users/fixture/project",
            harness: "claude", args: ["--model", "opus"],
            workspace: WorkspaceRequest(repository: "/Users/fixture/project",
                worktree: WorktreeRequest(branch: "feature/fixture", base: "main")))
        let encoded = try Self.object(JSONEncoder().encode(legacy))
        #expect(encoded["profile"] == nil)
        #expect(encoded["args"] as? [String] == ["--model", "opus"])
        #expect((encoded["workspace"] as? NSDictionary)?["repository"] as? String == "/Users/fixture/project")

        let agy = CreateSessionRequestMessage(
            id: "agy-id", timestamp: "2026-12-10T00:00:00.000Z", directory: "/Users/fixture/project",
            harness: "agy", args: ["--model", "gemini-2.5-pro", "--mode", "plan"])
        let agyData = try JSONEncoder().encode(agy)
        let agyObject = try Self.object(agyData)
        #expect(agyObject["harness"] as? String == "agy")
        let agyRoundTrip = try JSONDecoder().decode(CreateSessionRequestMessage.self, from: agyData)
        #expect(agyRoundTrip == agy)
    }

    @Test func sessionProfileFixturesDecode() throws {
        let list = try JSONDecoder().decode(SessionListResponse.self, from: Self.fixture("session_list_response_profile"))
        #expect(list.sessions.map { $0.profile?.id } == ["work", "work", "old", "work"])
        #expect(list.sessions.map { $0.profile?.label } == ["Work", "Work", "Old", "Work"])
        #expect(list.sessions.map { $0.profile?.state } == [.current, .changed, .removed, .current])

        // The Codable session entry and its profile ref round-trip.
        let entry = list.sessions[1]
        let again = try JSONDecoder().decode(DiscoverableSession.self, from: JSONEncoder().encode(entry))
        #expect(again == entry)
        let ref = try #require(entry.profile)
        #expect(try JSONDecoder().decode(SessionProfileRef.self, from: JSONEncoder().encode(ref)) == ref)

        let hello = try JSONDecoder().decode(HelloAckMessage.self, from: Self.fixture("hello_ack_profile"))
        #expect(hello.profile == SessionProfileRef(id: "work", label: "Work", state: .current))
        // The profile on an ack grants nothing: this fixture lists no capability.
        #expect(!HubSupport.check(HubSupportAck(hello), needs: [.sessionProfiles]).isSupported)
        let capable = try JSONDecoder().decode(HelloAckMessage.self,
            from: Self.edited("hello_ack_profile", ["capabilities": ["session_profiles"]]))
        #expect(HubSupport.check(HubSupportAck(capable), needs: [.sessionProfiles]) == .supported)
        let legacyHello = try JSONDecoder().decode(HelloAckMessage.self, from: Self.fixture("hello_ack_legacy"))
        #expect(legacyHello.profile == nil)
        let legacyMessage = try #require(HubSupport.check(HubSupportAck(legacyHello), needs: [.sessionProfiles]).message)
        #expect(legacyMessage.contains("cannot list profiles and start a session in a chosen profile."))
        #expect(legacyMessage.hasSuffix("Update remi on that machine and restart it."))
        let legacyList = try JSONDecoder().decode(SessionListResponse.self, from: Self.fixture("session_list_response"))
        #expect(legacyList.sessions.allSatisfy { $0.profile == nil })

        let created = try JSONDecoder().decode(CreateSessionResponseMessage.self,
            from: Self.fixture("create_session_response_profile"))
        #expect(created.profile == SessionProfileRef(id: "work", label: "Work", state: .current))
        #expect(created.sessionId == "fixture-session-id")

        // An unknown state is unknown, never the best case; the label survives.
        let future = try JSONDecoder().decode(SessionProfileRef.self,
            from: Data(#"{"id":"work","label":"Work","state":"future_state"}"#.utf8))
        #expect(future.state == nil)
        #expect(future.label == "Work")

        // Hello, list and create replies stay inbound-only envelopes.
        #expect(!(HelloAckMessage.self is any Encodable.Type))
        #expect(!(SessionListResponse.self is any Encodable.Type))
        #expect(!(CreateSessionResponseMessage.self is any Encodable.Type))
    }
}
