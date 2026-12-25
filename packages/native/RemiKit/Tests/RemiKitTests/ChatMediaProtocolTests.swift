import Foundation
import Testing
@testable import RemiKit

/// ADR 0054 strict codec tests against `packages/shared/tests/fixtures/chat-media/vectors.json`.
struct ChatMediaProtocolTests {
    @Test func everyPositiveVectorDecodesAndReencodes() throws {
        let vectors = try WireVectors.load("chat-media")
        #expect(vectors.positive.count >= 30)
        var seenTypes: Set<String> = []
        for vector in vectors.positive {
            let message = try ChatMediaMessage.decode(vector.raw)
            let typeName = try #require(wireType(message.json))
            seenTypes.insert(typeName)
            #expect(WireVectors.sorted(message.json) == WireVectors.sorted(vector.expected), "\(vector.name)")
            let reencoded = try message.encodedFrame()
            #expect(try ChatMediaMessage.decode(reencoded) == message, "\(vector.name)")
            #expect(WireVectors.sorted(try WireJSON.parse(reencoded)) == WireVectors.sorted(vector.expected), "\(vector.name)")
        }
        #expect(seenTypes == [
            "chat_media_items",
            "chat_media_list_request",
            "chat_media_fetch_begin",
            "chat_media_fetch_accepted",
            "chat_media_fetch_read",
            "chat_media_fetch_chunk",
            "chat_media_fetch_cancel",
            "chat_media_refused",
        ])
    }

    @Test func everyNegativeVectorIsRefused() throws {
        let vectors = try WireVectors.load("chat-media")
        #expect(vectors.negative.count >= 200)
        for vector in vectors.negative {
            #expect(throws: WireFrameError.self, "\(vector.name)") {
                _ = try ChatMediaMessage.decode(vector.input)
            }
        }
    }

    @Test func featureDefaultsOnForWSSAndErrorHoldsNoSecret() throws {
        let secure = RemiConnectionConfiguration(url: try #require(URL(string: "wss://127.0.0.1:19910/ws")),
                                                 clientVersion: "test", clientId: "dev")
        let plain = RemiConnectionConfiguration(url: try #require(URL(string: "ws://127.0.0.1:19910/ws")),
                                                clientVersion: "test", clientId: "dev")
        #expect(secure.advertiseChatMedia)
        #expect(!plain.advertiseChatMedia)
        let bad = ChatMediaMessage.listRequest(
            ChatMediaListRequest(
                header: WireHeader(
                    id: "00112233-4455-4677-8899-aabbccddeeff",
                    timestamp: "2026-12-24T12:00:00.000Z",
                    sessionId: "00112233-4455-7677-8899-aabbccddeeff"
                ),
                before: "/secret/path"
            )
        )
        do {
            _ = try bad.encodedFrame()
            Issue.record("Expected invalid ref to throw")
        } catch let error as WireFrameError {
            #expect(error == .invalid("chat_media"))
            #expect(!String(describing: error).contains("secret"))
        }
    }

    @Test func bindingEqualityIsByteExact() {
        let composed = ChatMediaBinding(harness: "claude", harnessSessionId: "item-\u{00E9}")
        let decomposed = ChatMediaBinding(harness: "claude", harnessSessionId: "item-e\u{0301}")
        #expect(composed != decomposed)
        #expect(composed == ChatMediaBinding(harness: "claude", harnessSessionId: "item-\u{00E9}"))
    }
}
