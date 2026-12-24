import Foundation
import Testing
@testable import RemiKit

/// The cases of `packages/shared/tests/composer.test.ts`, from the same file.
struct ComposerCodecTests {
    private func corpus() throws -> WireObject {
        let url = FixtureConformanceTests.fixtures.deletingLastPathComponent()
            .appendingPathComponent("composer/vectors.json")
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
        #expect(vectors.count == 39)
        for vector in vectors {
            let fields = try WireFields(vector, keys: ["name", "raw", "expected"])
            let name = try fields.string("name")
            let expected = try #require(fields.raw("expected").objectValue)
            let frame = try ComposerFrame.decode(Data(fields.string("raw").utf8))
            let encoded = try #require(WireJSON.parse(
                Data(frame.encode().utf8), maxBytes: ComposerFrame.frameBytes, maxNodes: 512).objectValue)
            #expect(encoded.hasExactly(expected.members.map(\.key)), "\(name)")
            for member in expected.members {
                #expect(encoded.value(for: member.key) == member.value, "\(name) \(member.key)")
            }
            // Swift compares text by canonical equivalence, so the bytes are compared as well.
            if case .request(let request) = frame, case .string(let content)? = expected.value(for: "content") {
                #expect(request.content.utf8.elementsEqual(content.utf8), "\(name)")
            }
        }
    }

    @Test func negativeVectors() throws {
        let vectors = try list("negative")
        #expect(vectors.count == 262)
        for vector in vectors {
            let object = try #require(vector.objectValue)
            let input: Data
            if case .string(let raw)? = object.value(for: "raw") {
                input = Data(raw.utf8)
            } else if case .array(let bytes)? = object.value(for: "bytes") {
                input = try Data(bytes.map { UInt8(try WireFields.integer($0, key: "bytes", in: 0...255)) })
            } else {
                Issue.record("A negative case without input")
                continue
            }
            #expect(throws: WireFrameError.self, "\(String(describing: object.value(for: "name")))") {
                try ComposerFrame.decode(input)
            }
        }
    }

    @Test func bindingVectors() throws {
        let vectors = try list("bindings")
        #expect(vectors.count == 9)
        func binding(_ raw: String) throws -> ComposerBinding {
            guard case .request(let request) = try ComposerFrame.decode(Data(raw.utf8)) else {
                throw WireFrameError.invalid("binding")
            }
            return request.binding
        }
        for vector in vectors {
            let fields = try WireFields(vector, keys: ["name", "left", "right", "same"])
            let name = try fields.string("name")
            let (left, right) = try (binding(fields.string("left")), binding(fields.string("right")))
            let same = try fields.raw("same") == .bool(true)
            #expect((left == right) == same, "\(name)")
            #expect((right == left) == same, "\(name), the other way round")
        }
    }

    @Test func pathVectors() throws {
        let vectors = try list("paths")
        #expect(vectors.count == 15)
        for vector in vectors {
            let fields = try WireFields(vector, keys: ["name", "route", "hub", "session", "path"])
            func ack(_ key: String) throws -> HubSupportAck? {
                let value = try fields.raw(key)
                return value == .null ? nil : HubSupportAck(json: value)
            }
            let route = try #require(ComposerPath.Route(rawValue: fields.string("route")))
            let path = try ComposerPath.choose(route: route, hub: ack("hub"), session: ack("session"))
            let (name, expected) = try (fields.string("name"), fields.string("path"))
            #expect(path.rawValue == expected, "\(name)")
        }
    }

    @Test func limitsAndErrors() throws {
        let header = WireHeader(
            id: UUID().uuidString.lowercased(), timestamp: "2026-12-23T12:00:00.000Z",
            sessionId: "00112233-4455-7677-8899-aabbccddeeff")
        func request(_ content: String, _ attachments: [String]? = nil) -> ComposerFrame {
            .request(.init(
                header: header, sequence: 1, binding: .init(harness: "opencode", harnessSessionID: nil),
                content: content, attachments: attachments))
        }
        for content in [String(repeating: "\u{0001}", count: 16_384), String(repeating: "🌱", count: 4_096)] {
            let frame = try request(content).encode()
            #expect(frame.utf8.count <= ComposerFrame.frameBytes)
            guard case .request(let decoded) = try ComposerFrame.decode(Data(frame.utf8)) else {
                Issue.record("Wrong frame")
                continue
            }
            #expect(decoded.content.utf8.elementsEqual(content.utf8))
        }
        let artifact = WireGuards.encodeBase64URL(Data(repeating: 1, count: 16))
        _ = try request("", [artifact]).encode()
        for invalid in [request(""), request("secret\u{0000}"), request("x", []), request("x", [artifact, artifact])] {
            #expect(throws: WireFrameError.invalid("composer")) { try invalid.encode() }
        }
    }
}
