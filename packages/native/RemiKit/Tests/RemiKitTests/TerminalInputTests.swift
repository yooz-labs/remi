import Foundation
import SwiftUI
import Testing
@testable import RemiKit
@testable import RemiUI

struct TerminalInputTests {
    // MARK: RemiTerminalKeyEncoder

    @Test func encodeTextNormalizesLineEndingsStripsDisallowedAndChunksSafely() {
        #expect(RemiTerminalKeyEncoder.encodeText("").isEmpty)
        #expect(RemiTerminalKeyEncoder.encodeText("a\r\nb\nc\rd") == [Data("a\rb\rc\rd".utf8)])
        #expect(RemiTerminalKeyEncoder.encodeText("\r\r\n") == [Data("\r\r".utf8)])

        // NUL and C1 controls (U+0080...U+009F) are dropped; C0 (0x01...0x1F) and DEL (0x7F) are kept.
        let mixed = "A\u{0000}B\u{0080}C\u{009B}D\u{009F}E\u{0003}\u{001B}\u{007F}"
        #expect(RemiTerminalKeyEncoder.encodeText(mixed) == [Data("ABCDE\u{0003}\u{001B}\u{007F}".utf8)])

        // Multibyte UTF-8 (3-byte CJK + 4-byte emoji) chunks at <= 256 bytes without splitting any scalar.
        let repeated = String(repeating: "界", count: 90) + String(repeating: "\u{1F680}", count: 10)
        let chunks = RemiTerminalKeyEncoder.encodeText(repeated)
        #expect(chunks.count == 2)
        for chunk in chunks {
            #expect((1...TerminalViewLimits.inputBytes).contains(chunk.count))
            #expect(SessionTerminalInput.encodeInputData(chunk) != nil)
        }
        let rejoined = chunks.compactMap { String(validating: [UInt8]($0), as: UTF8.self) }.joined()
        #expect(rejoined == repeated)
    }

    @Test func encodeKeyPressNeverHijacksCommandShortcuts() {
        for key in [KeyEquivalent("c"), KeyEquivalent("l"), KeyEquivalent("n"), .upArrow, .downArrow, .return] {
            #expect(RemiTerminalKeyEncoder.encodeKeyPress(key: key, characters: "c", modifiers: [.command]) == nil)
            #expect(RemiTerminalKeyEncoder.encodeKeyPress(key: key, characters: "", modifiers: [.command, .option]) == nil)
            #expect(RemiTerminalKeyEncoder.encodeKeyPress(key: key, characters: "", modifiers: [.command, .control]) == nil)
        }
    }

    @Test func encodeKeyPressMapsControlChordsShiftTabAndNavigation() {
        // macOS Control chords inspect key.character even when characters holds a control byte or differs.
        #expect(RemiTerminalKeyEncoder.encodeKeyPress(key: KeyEquivalent("c"), characters: "\u{03}", modifiers: [.control]) == Data([0x03]))
        #expect(RemiTerminalKeyEncoder.encodeKeyPress(key: KeyEquivalent("C"), characters: "", modifiers: [.control]) == Data([0x03]))
        #expect(RemiTerminalKeyEncoder.encodeKeyPress(key: KeyEquivalent("a"), characters: "a", modifiers: [.control]) == Data([0x01]))
        #expect(RemiTerminalKeyEncoder.encodeKeyPress(key: KeyEquivalent("z"), characters: "", modifiers: [.control]) == Data([0x1A]))
        #expect(RemiTerminalKeyEncoder.encodeKeyPress(key: KeyEquivalent("["), characters: "", modifiers: [.control]) == Data([0x1B]))
        #expect(RemiTerminalKeyEncoder.encodeKeyPress(key: KeyEquivalent("\\"), characters: "", modifiers: [.control]) == Data([0x1C]))
        #expect(RemiTerminalKeyEncoder.encodeKeyPress(key: KeyEquivalent("]"), characters: "", modifiers: [.control]) == Data([0x1D]))

        // Shift+Tab via modifier or AppKit NSBackTabCharacter (\u{19}).
        #expect(RemiTerminalKeyEncoder.encodeKeyPress(key: .tab, characters: "\t", modifiers: [.shift]) == Data("\u{1B}[Z".utf8))
        #expect(RemiTerminalKeyEncoder.encodeKeyPress(key: KeyEquivalent("\u{19}"), characters: "\u{19}", modifiers: []) == Data("\u{1B}[Z".utf8))

        // Core editing and navigation keys.
        #expect(RemiTerminalKeyEncoder.encodeKeyPress(key: .return, characters: "\r", modifiers: []) == Data([0x0D]))
        #expect(RemiTerminalKeyEncoder.encodeKeyPress(key: .escape, characters: "\u{1B}", modifiers: []) == Data([0x1B]))
        #expect(RemiTerminalKeyEncoder.encodeKeyPress(key: .tab, characters: "\t", modifiers: []) == Data([0x09]))
        #expect(RemiTerminalKeyEncoder.encodeKeyPress(key: .delete, characters: "\u{7F}", modifiers: []) == Data([0x7F]))
        #expect(RemiTerminalKeyEncoder.encodeKeyPress(key: .upArrow, characters: "", modifiers: []) == Data("\u{1B}[A".utf8))
        #expect(RemiTerminalKeyEncoder.encodeKeyPress(key: .downArrow, characters: "", modifiers: []) == Data("\u{1B}[B".utf8))
        #expect(RemiTerminalKeyEncoder.encodeKeyPress(key: .leftArrow, characters: "", modifiers: []) == Data("\u{1B}[D".utf8))
        #expect(RemiTerminalKeyEncoder.encodeKeyPress(key: .rightArrow, characters: "", modifiers: []) == Data("\u{1B}[C".utf8))
        #expect(RemiTerminalKeyEncoder.encodeKeyPress(key: .home, characters: "", modifiers: []) == Data("\u{1B}[H".utf8))
        #expect(RemiTerminalKeyEncoder.encodeKeyPress(key: .end, characters: "", modifiers: []) == Data("\u{1B}[F".utf8))
        #expect(RemiTerminalKeyEncoder.encodeKeyPress(key: .pageUp, characters: "", modifiers: []) == Data("\u{1B}[5~".utf8))
        #expect(RemiTerminalKeyEncoder.encodeKeyPress(key: .pageDown, characters: "", modifiers: []) == Data("\u{1B}[6~".utf8))

        // Printable text and ignored private-use function keys.
        #expect(RemiTerminalKeyEncoder.encodeKeyPress(key: KeyEquivalent("a"), characters: "a", modifiers: []) == Data("a".utf8))
        #expect(RemiTerminalKeyEncoder.encodeKeyPress(key: KeyEquivalent("é"), characters: "é", modifiers: []) == Data("é".utf8))
        #expect(RemiTerminalKeyEncoder.encodeKeyPress(key: KeyEquivalent("\u{F704}"), characters: "\u{F704}", modifiers: []) == nil)
    }

    @Test func specialKeyBarAndPreferenceDefaults() {
        #expect(RemiTerminalInputPreference.key == "remi.terminal.interactive-input")
        #expect(RemiTerminalInputPreference.defaultValue == false)
        #expect(RemiTerminalKeyEncoder.SpecialKey.barKeys == [.escape, .tab, .ctrlC, .up, .down, .left, .right, .enter])
        for key in RemiTerminalKeyEncoder.SpecialKey.allCases {
            #expect(SessionTerminalInput.encodeInputData(key.bytes) != nil, "\(key)")
        }
    }

    // MARK: TerminalViewController.schedulePromptRefresh

    @Test func schedulePromptRefreshAcceleratesIdleOpenReadWithoutOverlappingPending() throws {
        var c = try TerminalViewControllerTests.opened()
        // After snapshot at t=0, nextReadAt is 1.0.
        #expect(c.nextReadAt == 1.0)
        c.schedulePromptRefresh(now: 0.1, delay: 0.15)
        #expect(abs(c.nextReadAt - 0.25) < 0.0001)
        // Does not push back an already-earlier schedule.
        c.schedulePromptRefresh(now: 0.2, delay: 0.35)
        #expect(abs(c.nextReadAt - 0.25) < 0.0001)
        // Once a read is in flight (`pending != nil`), schedulePromptRefresh is a no-op.
        let read = c.handle(.tick, now: 0.25, date: TerminalViewControllerTests.beforeLease)
        #expect(read.count == 1)
        let before = c.nextReadAt
        c.schedulePromptRefresh(now: 0.26, delay: 0.05)
        #expect(c.nextReadAt == before)
    }

    // MARK: RemiConnection carrier security fence

    @Test func plainLanBlocksOutgoingTerminalInputFrame() async throws {
        let connection = RemiConnection(
            configuration: .init(
                url: try #require(URL(string: "ws://192.168.1.5:18765/ws")),
                clientVersion: "test", clientId: "lan-input"
            ),
            identity: ClientIdentity(), stateHandler: { _ in }, eventHandler: { _ in }
        )
        let id = "00000000-0000-4000-8000-000000000101"
        let header = WireHeader(id: id, timestamp: "2026-12-31T00:00:00.000Z", sessionId: id)
        let frame = try TerminalViewMessage.input(
            SessionTerminalInput(header: header, viewId: "AAECAwQFBgcICQoLDA0ODw", data: "YQ")
        ).encodedFrame()

        await #expect(throws: PaneTransportBlocked(reason: PaneTransportPolicy.insecureDirectReason)) {
            try await connection.sendEncodedFrame(frame)
        }
    }

    @Test func unadmittedLoopbackBlocksOutgoingTerminalInputFrame() async throws {
        let connection = RemiConnection(
            configuration: .init(
                url: try #require(URL(string: "ws://127.0.0.1:18765/ws")),
                clientVersion: "test", clientId: "loopback-unadmitted"
            ),
            identity: ClientIdentity(), stateHandler: { _ in }, eventHandler: { _ in }
        )
        let id = "00000000-0000-4000-8000-000000000101"
        let header = WireHeader(id: id, timestamp: "2026-12-31T00:00:00.000Z", sessionId: id)
        let frame = try TerminalViewMessage.input(
            SessionTerminalInput(header: header, viewId: "AAECAwQFBgcICQoLDA0ODw", data: "YQ")
        ).encodedFrame()

        await #expect(throws: PaneTransportBlocked(reason: "Terminal views require a signed, admitted connection.")) {
            try await connection.sendEncodedFrame(frame)
        }
    }
}
