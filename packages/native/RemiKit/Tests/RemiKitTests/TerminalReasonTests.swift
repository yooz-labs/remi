import Foundation
import Testing
@testable import RemiKit

struct TerminalReasonTests {
    @Test(arguments: TerminalReason.allCases)
    func everyReasonHasATitleOneSentenceAndOneAction(_ reason: TerminalReason) {
        let title = reason.title(machine: "Studio"), sentence = reason.sentence(machine: "Studio")
        #expect(!title.isEmpty && !title.hasSuffix(".") && title.count <= 45, "\(title)")
        #expect(sentence.hasSuffix(".") && sentence.count <= 110, "\(sentence)")
        for text in [title, sentence, reason.action.title] {
            #expect(!text.contains("—") && !text.contains("_") && !text.contains("[") && !text.lowercased().contains("wss"),
                    "No config key and no jargon: \(text)")
        }
        // The setting itself is the one thing to copy.
        #expect((reason.action == .copySetting) == (reason == .viewingOff))
        #expect(TerminalReason.setting == "[daemon.panes]\nterminal_view = true")
    }

    @Test func whatNobodyCanNameSaysNoMoreAndOpensChat() {
        #expect(TerminalReason.unavailable.title(machine: "Studio") == "Terminal is not available for this session")
        #expect(TerminalReason.unavailable.action.title == "Open Chat")
        #expect(TerminalReason.busy.title(machine: "Studio") == "Terminal is busy")
    }

    @Test func hostActionsFollowTheReason() {
        #expect(TerminalReason.allPlacesTaken.title(machine: "Studio") == "Too many terminals")
        #expect(TerminalReason.allPlacesTaken.sentence(machine: "Studio").contains("start a new session"))
        #expect(TerminalReason.storageUnavailable.title(machine: "Studio") == "Terminal storage is unavailable")
        #expect(TerminalReason.storageUnavailable.sentence(machine: "Studio") == "Check the terminal status on Studio.")
        #expect(TerminalReason.notCaptured.sentence(machine: "Studio").hasPrefix("Start a new session"))
        #expect(TerminalReason.unsupportedScreen.sentence(machine: "Studio").hasPrefix("Open the terminal on Studio"))
        #expect(TerminalReason.unsupportedScreen.action == .openChat)
        #expect(TerminalReason.suspended.title(machine: "Studio") == "Terminal is paused")
        #expect(TerminalReason.suspended.sentence(machine: "Studio")
            == "Capture paused during heavy output or a window size limit and returns on the next full reset.")
        #expect(TerminalReason.suspended.action == .tryAgain)
        #expect(TerminalReason.suspended.action.title == "Try again")
        #expect(TerminalReason.useTailscale.title(machine: "Studio") == "Switch to Tailscale for Terminal")
        #expect(TerminalReason.useTailscale.sentence(machine: "Studio")
            == "This direct connection is unencrypted, and Studio has a Tailscale address configured.")
        #expect(TerminalReason.useTailscale.action == .useTailscale)
        #expect(TerminalReason.useTailscale.action.title == "Switch to Tailscale")
    }

    @Test func theSessionsOwnReasonsAreAClosedList() throws {
        func reason(_ value: String?) throws -> TerminalUnavailable? {
            var ack: [String: Any] = ["type": "hello_ack", "id": "i", "timestamp": "t", "serverVersion": "1"]
            ack["terminalUnavailable"] = value
            return try JSONDecoder().decode(HelloAckMessage.self, from: JSONSerialization.data(withJSONObject: ack)).terminalUnavailable
        }
        #expect(try reason("off") == .off && reason("not_captured") == .notCaptured)
        #expect(try reason("no_terminal") == .noTerminal && reason("no_place") == .noPlace)
        #expect(try reason("storage_unavailable") == .storageUnavailable)
        #expect(try reason("unsupported_screen") == .unsupportedScreen)
        #expect(try reason("suspended") == .suspended)
        #expect(try reason(nil) == nil && reason("a_newer_reason") == nil && reason("Off") == nil)
        #expect(Set(TerminalUnavailable.allCases.map { TerminalReason($0) }).count == TerminalUnavailable.allCases.count)
    }
}
