import Foundation
import Testing
@testable import RemiKit

struct StructuredChatCodecTests {
    @Test func sharedCorpus() throws {
        let url = FixtureConformanceTests.fixtures.deletingLastPathComponent()
            .appendingPathComponent("structured-chat/vectors.json")
        let corpus = try WireJSON.parse(Data(contentsOf: url), maxBytes: 512 * 1024, maxNodes: 4_096)
        guard case .array(let positive)? = corpus.objectValue?.value(for: "positive"),
              case .array(let negative)? = corpus.objectValue?.value(for: "negative") else {
            Issue.record("Missing shared codec vectors")
            return
        }
        #expect(positive.count == 17)
        #expect(negative.count == 213)
        for vector in positive {
            let fields = try WireFields(vector, keys: ["name", "raw", "expected"])
            let name = try fields.string("name")
            let expected = try #require(fields.raw("expected").objectValue)
            let frame = try StructuredChatFrame.decode(Data(fields.string("raw").utf8))
            let bytes = try Data(frame.encode().utf8)
            let result = try #require(WireJSON.parse(bytes).objectValue)
            #expect(result.hasExactly(expected.members.map(\.key)), "\(name)")
            for member in expected.members { #expect(result.value(for: member.key) == member.value, "\(name)") }
            if case .request(let request) = frame, case .string(let content)? = expected.value(for: "content") {
                #expect(request.content.utf8.elementsEqual(content.utf8), "\(name)")
                let roundTrip = try StructuredChatFrame.decode(bytes)
                guard case .request(let decoded) = roundTrip else { Issue.record("Wrong frame type"); continue }
                #expect(decoded.content.utf8.elementsEqual(content.utf8), "\(name)")
            }
        }
        for vector in negative {
            let object = try #require(vector.objectValue)
            let input: Data
            if case .string(let raw)? = object.value(for: "raw") { input = Data(raw.utf8) }
            else if case .array(let bytes)? = object.value(for: "bytes") {
                input = try Data(bytes.map { UInt8(try WireFields.integer($0, key: "bytes", in: 0...255)) })
            } else { Issue.record("Missing negative bytes"); continue }
            #expect(throws: WireFrameError.self, "\(String(describing: object.value(for: "name")))") {
                try StructuredChatFrame.decode(input)
            }
        }
        print("Structured chat corpus: \(positive.count) positive, \(negative.count) negative")
    }

    private func request(_ content: String) -> StructuredChatFrame {
        let header = WireHeader(id: UUID().uuidString.lowercased(), timestamp: "2026-10-14T03:00:00.000Z",
                                sessionId: "00112233-4455-7677-8899-aabbccddeeff")
        return .request(.init(header: header, sequence: 1,
                              threadID: "11223344-5566-7788-99aa-bbccddeeff00", content: content))
    }

    @Test func byteLimitsAndPreflight() throws {
        for content in [String(repeating: "x", count: 16_384), String(repeating: "🌱", count: 4_096),
                        String(repeating: "界", count: 5_461) + "x", String(repeating: "\u{0001}", count: 16_384),
                        "\u{FEFF}e\u{0301}  ", "\u{0085}"] {
            let encoded = try request(content).encode()
            #expect(encoded.utf8.count <= StructuredChatFrame.frameBytes)
            guard case .request(let decoded) = try StructuredChatFrame.decode(Data(encoded.utf8)) else {
                Issue.record("Wrong frame type")
                continue
            }
            #expect(decoded.content.utf8.elementsEqual(content.utf8))
            #expect(try ImageIngressPreflight.classifyInbound(encoded) == .structuredChat)
        }
        let frame = try request("fixture").encode()
        let envelopeBOM = "\u{FEFF}" + frame
        #expect(try ImageIngressPreflight.classifyInbound(envelopeBOM) == .structuredChat)
        #expect(throws: WireFrameError.self) { try StructuredChatFrame.decode(Data(envelopeBOM.utf8)) }
        #expect(throws: WireFrameError.self) { try ImageIngressPreflight.classifyInbound("{\"type\":\"chat_submit_request") }
        let exact = frame + String(repeating: " ", count: StructuredChatFrame.frameBytes - frame.utf8.count)
        #expect(try ImageIngressPreflight.classifyInbound(exact) == .structuredChat)
        _ = try StructuredChatFrame.decode(Data(exact.utf8))
        #expect(throws: WireFrameError.self) { try ImageIngressPreflight.classifyInbound(exact + " ") }
        #expect(throws: WireFrameError.oversize) { try StructuredChatFrame.decode(Data((exact + " ").utf8)) }
        #expect(throws: WireFrameError.self) { try ImageIngressPreflight.classifyInbound("{\"type\":\"ignored\",\"ty\\u0070e\":\"chat_submit_request\"}") }
        #expect(throws: WireFrameError.self) { try ImageIngressPreflight.classifyInbound("{\"type\":\"chat_submit_request\",") }
        for invalid in ["fixture\u{0000}content", "\u{FEFF}\u{2029}\t", String(repeating: "🌱", count: 4_097)] {
            #expect(throws: WireFrameError.invalid("structured_chat")) { try request(invalid).encode() }
        }
    }
}
