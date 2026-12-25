import Foundation
import Testing
@testable import RemiKit

/// Runs every vector of `packages/shared/tests/fixtures/composer-clear/vectors.json` strictly (#2008).
struct ComposerClearCodecTests {
    private func corpus() throws -> WireObject {
        let url = FixtureConformanceTests.fixtures.deletingLastPathComponent()
            .appendingPathComponent("composer-clear/vectors.json")
        let value = try WireJSON.parse(Data(contentsOf: url), maxBytes: 2 * 1024 * 1024, maxNodes: 32_768)
        return try #require(value.objectValue)
    }

    private func list(_ key: String) throws -> [WireJSON] {
        guard case .array(let items)? = try corpus().value(for: key) else {
            Issue.record("Missing \(key)")
            return []
        }
        return items
    }

    @Test func positiveVectors() throws {
        let vectors = try list("positive")
        #expect(vectors.count == 10)
        for vector in vectors {
            let fields = try WireFields(vector, keys: ["name", "raw", "expected"])
            let name = try fields.string("name")
            let expected = try #require(fields.raw("expected").objectValue)
            let raw = try fields.string("raw")
            #expect(try ImageIngressPreflight.classifyInbound(raw) == .composer, "\(name) preflight")
            let frame = try ComposerClearFrame.decode(Data(raw.utf8))
            let encodedText = try frame.encode()
            let encoded = try #require(WireJSON.parse(
                Data(encodedText.utf8), maxBytes: ComposerClearFrame.frameBytes, maxNodes: 512).objectValue)
            #expect(encoded.hasExactly(expected.members.map(\.key)), "\(name)")
            for member in expected.members {
                #expect(encoded.value(for: member.key) == member.value, "\(name) \(member.key)")
            }
            #expect(try ComposerClearFrame.decode(Data(encodedText.utf8)) == frame, "\(name) round trip")
        }
    }

    @Test func negativeVectors() throws {
        let vectors = try list("negative")
        #expect(vectors.count == 11)
        for vector in vectors {
            let fields = try WireFields(vector, keys: ["name", "raw"])
            let name = try fields.string("name")
            let raw = try fields.string("raw")
            #expect(throws: WireFrameError.self, "\(name)") {
                try ComposerClearFrame.decode(Data(raw.utf8))
            }
        }
    }

    @Test func encodeRejectsInvalidValues() {
        let validHeader = WireHeader(
            id: "00112233-4455-4677-8899-aabbccddeeff",
            timestamp: "2026-12-23T12:00:00.000Z",
            sessionId: "00112233-4455-7677-8899-aabbccddeeff")
        let badSessionHeader = WireHeader(
            id: "00112233-4455-4677-8899-aabbccddeeff",
            timestamp: "2026-12-23T12:00:00.000Z",
            sessionId: "not-a-uuid")
        let validBinding = ComposerBinding(harness: "claude", harnessSessionID: nil)
        let badBinding = ComposerBinding(harness: "Bad Harness!", harnessSessionID: nil)
        let invalid: [ComposerClearFrame] = [
            .request(.init(header: validHeader, sequence: 0, binding: validBinding)),
            .request(.init(header: badSessionHeader, sequence: 1, binding: validBinding)),
            .request(.init(header: validHeader, sequence: 1, binding: badBinding)),
            .result(.init(header: validHeader, sequence: 0, requestID: validHeader.id, outcome: .cleared)),
            .result(.init(header: validHeader, sequence: 1, requestID: "not-uuid4", outcome: .uncertain)),
        ]
        for frame in invalid {
            #expect(throws: WireFrameError.invalid("composer_clear")) { try frame.encode() }
        }
    }

    @Test func capabilityRequiresSessionAndOnRelayAlsoHub() {
        let older = HubSupportAck(protocolVersion: .number(1), capabilities: [HubCapability.unifiedComposer.rawValue])
        let newer = HubSupportAck(protocolVersion: .number(1), capabilities: [
            HubCapability.unifiedComposer.rawValue, HubCapability.composerClear.rawValue,
        ])
        let clearOnly = HubSupportAck(protocolVersion: .number(1), capabilities: [HubCapability.composerClear.rawValue])
        #expect(ComposerClearFrame.isSupported(route: .direct, hub: nil, session: newer))
        #expect(!ComposerClearFrame.isSupported(route: .direct, hub: nil, session: older))
        #expect(!ComposerClearFrame.isSupported(route: .direct, hub: nil, session: clearOnly))
        #expect(!ComposerClearFrame.isSupported(route: .direct, hub: nil, session: nil))

        #expect(ComposerClearFrame.isSupported(route: .relay, hub: newer, session: newer))
        #expect(!ComposerClearFrame.isSupported(route: .relay, hub: older, session: newer))
        #expect(!ComposerClearFrame.isSupported(route: .relay, hub: newer, session: older))
        #expect(!ComposerClearFrame.isSupported(route: .relay, hub: nil, session: newer))
        #expect(!ComposerClearFrame.isSupported(route: .relay, hub: newer, session: nil))
    }

    @Test func preflightRoutesClearFramesAndRejectsOversize() throws {
        let valid = #"{"type":"composer_clear_result","id":"22112233-4455-4677-8899-aabbccddeeff","timestamp":"2026-12-23T12:00:00.000Z","sessionId":"00112233-4455-7677-8899-aabbccddeeff","seq":1,"requestId":"00112233-4455-4677-8899-aabbccddeeff","outcome":"cleared"}"#
        #expect(try ImageIngressPreflight.classifyInbound(valid) == .composer)
        let oversized = #"{"type":"composer_clear_result","pad":""# + String(repeating: "a", count: ComposerClearFrame.frameBytes) + #""}"#
        #expect(throws: WireFrameError.invalid("composer")) {
            _ = try ImageIngressPreflight.classifyInbound(oversized)
        }
    }
}
